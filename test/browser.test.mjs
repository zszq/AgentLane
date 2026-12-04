import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash, webcrypto } from 'node:crypto';
import { Relay } from '../native/relay.mjs';
import * as Delivery from '../extension/delivery.js';
import { discoveryFixture } from './fixtures/discovery.mjs';

const read = name => readFileSync(new URL(`../extension/${name}`, import.meta.url), 'utf8');
const source = name => `https://chatgpt.com/c/${name}`;
const id = number => `12345678-1234-4234-9234-${String(number).padStart(12, '0')}`;
const tool = (number, path, method = 'fs/readFile') => `AGENTLANE_TOOL ${id(number)}\n${JSON.stringify({ tool: method, arguments: { path } })}\nEND_AGENTLANE_TOOL`;
const tick = () => new Promise(setImmediate);
const terminal = new Set(['completed', 'failed', 'cancelled']);
const idle = { protocolVersion: 2, projectRevision: 'rev-fixture-1', status: 'idle', connected: true, approvals: [], maxMode: 'read-only', tools: ['fs/readDirectory', 'fs/readFile', 'command/exec'] };

function fixture(t, initial = {}) {
  let connectListener, pageListener, nativeListener, nativeDisconnected, activeTab, nativeState = structuredClone(initial.nativeState || { ...idle, connected: false });
  let rejectNextSubmit = false, handlingPageMessage = false;
  const requests = [], injections = [], bootstraps = [], connections = [], timers = new Set(), tabs = new Map(), wakes = [];
  const receipts = new Map(), blocked = new Map(), snapshots = [], posted = [];
  const panelPaths = new Map(), panelContexts = new Map(), openedPanels = [];
  const store = structuredClone(initial.store || {});
  const sendNative = message => queueMicrotask(() => nativeListener(message));
  const relay = initial.createRelay?.(sendNative);
  let relayHandshaken = false;
  const relayActions = relay && {
    hello: message => {
      if (message.protocolVersion !== 2) {
        const err = new Error('本地宿主需要协议 v2'); err.code = 'PROTOCOL_MISMATCH'; throw err;
      }
      relay.reloadDiskConfig();
      relayHandshaken = true;
      return relay.snapshot();
    },
    connect: () => { if (!relayHandshaken) throw new Error('handshake required'); return relay.connect(); },
    submit: message => { if (!relayHandshaken) throw new Error('handshake required'); return relay.submit(message, { requireRevision: true }); },
    approve: message => { if (!relayHandshaken) throw new Error('handshake required'); return relay.respond(message, { requireRevision: true, requireRequestId: true }); },
    clearSession: () => relay.clearSession(),
    setProject: message => { if (!relayHandshaken) throw new Error('handshake required'); return relay.setProject(message.path, { expectedRevision: message.projectRevision, requireRevision: true }); },
    cancel: () => relay.cancel(),
    reset: message => relay.reset({ acknowledge: message.acknowledge === true }),
  };
  const runtime = {
    id: 'extension',
    getURL: file => `chrome-extension://extension/${file}`,
    onConnect: { addListener: listener => { connectListener = listener; } },
    onMessage: { addListener: listener => { pageListener = listener; } },
    getContexts: async ({ contextTypes, documentIds, documentUrls }) => [...panelContexts].filter(([id, url]) =>
      contextTypes?.includes('SIDE_PANEL') && (!documentIds || documentIds.includes(id)) && documentUrls?.includes(url))
      .map(([documentId, documentUrl]) => ({ contextType: 'SIDE_PANEL', documentId, documentUrl, windowId: -1, tabId: -1 })),
    connectNative(name) {
      connections.push(name);
      relayHandshaken = false;
      return {
        disconnect() {},
        onMessage: { addListener: listener => { nativeListener = listener; } },
        onDisconnect: { addListener: listener => { nativeDisconnected = listener; } },
        postMessage(message) {
          requests.push({ ...message, before: structuredClone(relay?.snapshot() || nativeState) });
          if (relay) {
            Promise.resolve().then(() => relayActions[message.action](message)).then(
              result => sendNative({ id: message.id, ok: true, result: structuredClone(result) }),
              error => sendNative({ id: message.id, ok: false, error: error.message, ...(error.code ? { errorCode: error.code } : {}) }),
            );
            return;
          }
          let error = '', errorCode;
          switch (message.action) {
            case 'hello':
              if (initial.legacyHost) {
                const { protocolVersion: _pv, projectRevision: _pr, ...legacy } = nativeState;
                sendNative({ id: message.id, ok: true, result: structuredClone(legacy) });
                return;
              }
              break;
            case 'connect':
              nativeState.connected = true;
              break;
            case 'submit':
              if (initial.rejectSubmitWith) {
                const spec = initial.rejectSubmitWith;
                initial.rejectSubmitWith = null;
                error = spec.error; errorCode = spec.errorCode;
                break;
              }
              if (rejectNextSubmit) { rejectNextSubmit = false; error = 'simulated native failure'; break; }
              if (nativeState.status !== 'idle' && !terminal.has(nativeState.status)) { error = 'previous request still active'; break; }
              if (nativeState.source && nativeState.source !== message.source) { error = 'source mismatch: reset required'; break; }
              nativeState = { ...idle, status: 'running', source: message.source, requestId: message.requestId, jobProjectRevision: message.projectRevision };
              break;
            case 'reset':
              if (nativeState.status !== 'idle' && !terminal.has(nativeState.status) && nativeState.status !== 'unknown') { error = 'cannot reset during execution'; break; }
              nativeState = structuredClone(idle);
              break;
            case 'approve':
              if (nativeState.approvals.every(approval => approval.id !== message.approvalId)) error = 'unknown approval';
              else nativeState = { ...nativeState, status: message.decision === 'decline' ? 'cancelled' : 'running', approvals: [], error: 'user declined' };
              break;
            case 'cancel':
              if (nativeState.status !== 'idle' && !terminal.has(nativeState.status) && nativeState.status !== 'unknown') nativeState = { ...nativeState, status: initial.cancelStillRunning ? 'cancelling' : 'cancelled', approvals: [], error: 'user cancelled' };
              break;
          }
          sendNative({ id: message.id, ok: !error, error, ...(errorCode ? { errorCode } : {}), result: structuredClone(nativeState) });
        },
      };
    },
  };
  const events = { addListener() {} };
  const chrome = {
    runtime,
    storage: { local: {
      get: async () => structuredClone(store),
      set: async data => {
        if (initial.onStorageSet) await initial.onStorageSet(structuredClone(data));
        Object.assign(store, structuredClone(data));
        snapshots.push({ store: structuredClone(store), count: requests.length });
      },
    } },
    tabs: {
      query: async ({ windowId } = {}) => activeTab == null || (windowId !== undefined && windowId !== 1)
        ? [] : [{ id: activeTab, url: tabs.get(activeTab)?.url, windowId: 1 }],
      get: async id => {
        const tab = tabs.get(id);
        if (!tab) throw new Error('tab not found');
        return { id, url: tab.url, active: id === activeTab };
      },
      sendMessage: async (tabId, message, options) => {
        wakes.push({ tabId, message: structuredClone(message), options: options ? structuredClone(options) : undefined, snapshotCount: snapshots.length });
        return {};
      }, onRemoved: events, onUpdated: events, onActivated: events,
    },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    sidePanel: {
      setPanelBehavior: async () => {},
      setOptions: async ({ tabId, path }) => { panelPaths.set(tabId, path); },
      open: async ({ tabId }) => {
        if (!handlingPageMessage) throw new Error('sidePanel.open requires a user gesture');
        openedPanels.push({ tabId, path: panelPaths.get(tabId) });
      },
    },
    scripting: { executeScript: async options => {
      if (options.files) { bootstraps.push(options); return []; }
      const documentId = options.target.documentIds?.[0];
      const tab = tabs.get(options.target.tabId);
      const payload = options.args[0];
      injections.push({ ...options, args: structuredClone(options.args) });
      if (tab?.documentId !== documentId || context.AgentLaneProtocol.sourceUrl(tab.url, payload.action === 'direct-send') !== payload.source) throw new Error('document no longer current');
      if (payload.action === 'submit' && tab.interrupt) {
        tab.anchor = { id: tab.interrupt };
        tab.interrupt = undefined;
      }
      let result;
      if (payload.action === 'direct-send') { posted.push(payload); result = { status: 'sent' }; }
      else if (payload.action === 'validate-turn') result = payload.anchorId === tab.anchor?.id
        ? { status: 'ready' } : { status: 'blocked', reason: 'stale-turn' };
      else if (receipts.get(documentId)?.has(payload.id)) result = { status: 'delivered' };
      else if (payload.action === 'inspect') result = { status: 'absent' };
      else if (payload.anchorId !== tab.anchor?.id) result = { status: 'blocked', reason: 'anchor' };
      else if (payload.action === 'probe') result = blocked.has(documentId) ? { status: 'blocked', reason: blocked.get(documentId) } : { status: 'ready' };
      else if (payload.action === 'refresh-composer') result = { status: 'reloading' };
      else if (payload.action === 'submit') {
        if (initial.onSubmit) {
          result = await initial.onSubmit(payload, { tab, posted });
        } else {
          posted.push(payload);
          result = { status: 'pending' };
        }
      }
      return [{ documentId, result }];
    } },
  };
  const context = {
    chrome, URL, crypto: webcrypto, structuredClone, Delivery, submitFeedback() {}, submitGeminiFeedback() {},
    setTimeout(fn, ms) { const timer = setTimeout(fn, ms); timers.add(timer); return timer; },
    clearTimeout(timer) { clearTimeout(timer); timers.delete(timer); },
  };
  vm.runInNewContext(read('sites.js'), context);
  vm.runInNewContext(read('protocol.js'), context);
  vm.runInNewContext(read('background.js').replace(/^import .*;\r?$/gm, ''), context);
  t.after(() => { for (const timer of timers) clearTimeout(timer); });

  const fromPage = (message, sender) => new Promise(resolve => {
    handlingPageMessage = true;
    try { if (!pageListener(message, sender, resolve)) resolve(undefined); }
    finally { handlingPageMessage = false; }
  });
  function page(name, tabId = 7, documentId = `${name}-${tabId}`, provider = 'chatgpt') {
    const url = provider === 'gemini'
      ? (name === 'home' ? 'https://gemini.google.com/app' : `https://gemini.google.com/app/${name}`)
      : (name === 'home' ? 'https://chatgpt.com/' : source(name));
    const tab = { url, documentId, anchor: null };
    const sender = { id: 'extension', frameId: 0, documentId, tab: { id: tabId, url }, url };
    tabs.set(tabId, tab);
    activeTab ??= tabId;
    return {
      url, sender,
      focus() { activeTab = tabId; },
      user(name) { tab.anchor = { id: name }; return tab.anchor; },
      packet(packetId) {
        if (!receipts.has(documentId)) receipts.set(documentId, new Set());
        receipts.get(documentId).add(packetId);
        tab.anchor = { id: `dom-${packetId}`, packetId };
        return tab.anchor;
      },
      close() { tabs.delete(tabId); },
      block(reason = 'unsupported') { blocked.set(documentId, reason); },
      unblock() { blocked.delete(documentId); },
      interruptSend(id) { tab.interrupt = id; },
      sync(extra = {}, customSender = sender) { return fromPage({ action: 'sync', anchor: tab.anchor, ...extra }, customSender); },
      task(text, extra = {}) { return fromPage({ action: 'task', anchor: tab.anchor, text, ...extra }, sender); },
      finished() { return fromPage({ action: 'finished', anchor: tab.anchor }, sender); },
    };
  }
  function panel(sender = { id: 'extension', url: runtime.getURL('panel.html') }) {
    let listener;
    const pending = new Map();
    connectListener({
      name: 'agentlane-panel', sender, onMessage: { addListener(fn) { listener = fn; } }, onDisconnect: events,
      postMessage(message) { pending.get(message.id)?.(message); pending.delete(message.id); },
    });
    if (!listener) return null;
    return message => new Promise(resolve => { const id = webcrypto.randomUUID(); pending.set(id, resolve); listener({ ...message, id }); });
  }
  function tabPanel(page, sidePanel = true) {
    const tabId = page.sender.tab.id;
    const sender = { id: 'extension', url: runtime.getURL(`panel.html?tabId=${tabId}`) };
    const documentId = webcrypto.randomUUID();
    if (sidePanel) panelContexts.set(documentId, sender.url);
    else sender.documentId = documentId;
    return panel(sender);
  }
  function approvalFrame(page, overrides = {}) {
    let listener;
    const pending = new Map();
    const sender = {
      id: 'extension',
      url: runtime.getURL('approval.html'),
      frameId: 42,
      tab: { id: page.sender.tab.id, url: page.url },
      ...overrides,
    };
    connectListener({
      name: 'agentlane-approval', sender, onMessage: { addListener(fn) { listener = fn; } }, onDisconnect: events,
      postMessage(message) { pending.get(message.id)?.(message); pending.delete(message.id); },
    });
    if (!listener) return null;
    return message => new Promise(resolve => { const id = webcrypto.randomUUID(); pending.set(id, resolve); listener({ ...message, id }); });
  }
  return {
    store, requests, injections, bootstraps, connections, snapshots, posted, wakes, panel, page, fromPage, tabPanel, approvalFrame, openedPanels,
    submissions: () => requests.filter(message => message.action === 'submit'),
    sends: () => injections.filter(options => options.args[0].action === 'submit'),
    lane: page => store.bridge?.lanes[page.url],
    state(changes) {
      nativeState = { ...nativeState, ...changes };
      sendNative({ type: 'state', state: structuredClone(nativeState) });
    },
    emit(state) { sendNative({ type: 'state', state: structuredClone(state) }); },
    nativeSnapshot: () => structuredClone(nativeState),
    breakNative() { nativeDisconnected(); },
    failNextSubmit() { rejectNextSubmit = true; },
  };
}

async function connect(f) {
  const panel = f.panel();
  const reply = await panel({ action: 'connect', agent: 'codex' });
  assert.equal(reply.ok, true, reply.error);
  return panel;
}

async function activate(f, page, userId) {
  const introduced = f.lane(page)?.introduced;
  const anchor = page.user(userId);
  const sync = await page.sync({ start: true });
  assert.equal(sync.taskActive, true, sync.error || sync.notice);
  if (introduced) return;
  const intro = `intro-${sync.connectionId}`;
  const send = f.sends().find(options => options.args[0].id === intro);
  assert.ok(send, 'initiation was sent');
  assert.equal(send.args[0].anchorId, anchor.id);
  assert.equal(send.args[0].source, page.url);
  page.packet(intro);
  await page.sync();
  return intro;
}

async function submit(f, page, text, extra = {}) {
  const previous = f.submissions().length;
  const reply = await page.task(text, extra);
  assert.equal(reply.accepted, true, reply.error);
  await tick();
  const submits = f.submissions();
  assert.equal(submits.length, previous + 1, 'exactly one execution submitted');
  assert.equal(submits.at(-1).source, page.url);
  return submits.at(-1);
}

async function complete(f, page, request, result, changes = {}) {
  f.state({ source: page.url, requestId: request.requestId, status: 'completed', result, ...changes });
  await tick();
  await page.sync();
  const sends = f.sends().filter(options => options.args[0].id === request.requestId);
  assert.equal(sends.length, 1, 'exactly one result submitted');
  const [send] = sends;
  assert.equal(send.world, 'MAIN');
  assert.deepEqual(Array.from(send.target.documentIds), [page.sender.documentId]);
  assert.equal(send.target.tabId, page.sender.tab.id);
  assert.equal(send.args[0].source, page.url);
  assert.ok(send.args[0].text.includes(result));
  return send.args[0];
}

async function receipt(page, request) {
  page.packet(request.requestId);
  return page.sync();
}

const originalText = 'enabled=false\nkeep=local-context\n';
const proposedText = 'enabled=true\nkeep=local-context\n';
const sha256 = text => createHash('sha256').update(text).digest('hex');
const writeTool = (number, expectedSha256) => `AGENTLANE_TOOL ${id(number)}\n${JSON.stringify({
  tool: 'fs/writeFile', arguments: { path: 'edit.txt', text: proposedText, expectedSha256 },
})}\nEND_AGENTLANE_TOOL`;

function writeFixture(t, extra = {}) {
  const temp = realpathSync(tmpdir());
  const scratch = realpathSync(mkdtempSync(path.join(temp, 'agentlane-browser-write-')));
  assert.equal(path.dirname(scratch), temp);
  assert.ok(path.basename(scratch).startsWith('agentlane-browser-write-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const project = path.join(scratch, 'project');
  const target = path.join(project, 'edit.txt');
  const statePath = path.join(scratch, 'tool-state.json');
  mkdirSync(project);
  writeFileSync(target, originalText);
  const client = new EventEmitter();
  const writes = [];
  client.start = async () => ({ userAgent: 'controlled fixture' });
  client.request = async (method, params) => {
    assert.equal(params.path, target);
    if (method === 'fs/readFile') return { dataBase64: readFileSync(target).toString('base64') };
    assert.equal(method, 'fs/writeFile');
    assert.deepEqual(Object.keys(params).sort(), ['dataBase64', 'path']);
    writes.push(params.dataBase64);
    writeFileSync(target, Buffer.from(params.dataBase64, 'base64'));
    return {};
  };
  const config = { maxMode: 'workspace-write', writeTarget: 'edit.txt', projectRevision: webcrypto.randomUUID(), projects: [{ id: 'pilot', name: 'Pilot', path: project }] };
  let relay;
  const f = fixture(t, {
    ...extra,
    createRelay: emit => {
      relay = new Relay({ config: structuredClone(config), client, statePath, emit });
      return relay;
    },
  });
  return { ...f, relay, target, writes, config, client, statePath };
}

async function postedResult(f, page, request) {
  await f.relay.job;
  await tick();
  await page.sync();
  const packets = f.posted.filter(packet => packet.id === request.requestId);
  assert.equal(packets.length, 1);
  assert.equal(packets[0].source, page.url);
  return packets[0];
}

const discoveryCodex = process.env.AGENTLANE_DISCOVERY_CODEX_PATH;
test('one connection discovers installed capabilities and returns a real MCP receipt to its originating chat', { skip: !discoveryCodex, timeout: 60000 }, async t => {
  const local = discoveryFixture(t, discoveryCodex);
  let relay;
  const harness = fixture(t, { createRelay: emit => (relay = new Relay({ ...local, emit })) });
  const f = { ...harness, relay };
  const a = f.page('catalog-source'), b = f.page('new-chat', 8);
  await connect(f);
  const intro = await activate(f, a, 'catalog-request');
  assert.match(f.posted.find(packet => packet.id === intro).text, /capabilities\/list/);
  const call = async (page, number, name, args, expectedStatus = 'completed') => {
    const block = ['AGENTLANE_TOOL ' + id(number), JSON.stringify({ tool: name, arguments: args }), 'END_AGENTLANE_TOOL'].join('\n');
    const request = await submit(f, page, block);
    const packet = await postedResult(f, page, request);
    const state = f.relay.snapshot();
    assert.equal(state.status, expectedStatus, state.error || packet.text);
    assert.equal(f.posted.filter(p => p.id === request.requestId && p.source !== page.url).length, 0);
    await receipt(page, request);
    return state.result ? JSON.parse(state.result) : packet.text;
  };
  const catalog = await call(a, 101, 'capabilities/list', {});
  assert.equal(catalog.skills.find(s => s.name === 'fixture-skill')?.status, 'available');
  assert.deepEqual(catalog.plugins.find(p => p.id === 'fixture-plugin@fixture-market')?.skills, ['fixture-plugin:bundled-check']);
  assert.equal(catalog.mcp.find(m => m.server === 'approved' && m.tool === 'read_marker')?.status, 'available');
  assert.doesNotMatch(JSON.stringify(catalog), /private-skill|unapproved|marketplacePath|agentlane-discovery-/);
  assert.equal(await a.finished().then(x => x.accepted), true);

  await activate(f, b, 'use-installed-capability');
  const nextCatalog = await call(b, 107, 'capabilities/list', {});
  assert.deepEqual(nextCatalog, catalog);
  const skill = await call(b, 102, 'skills/read', { name: 'fixture-skill' });
  assert.match(skill.instructions, /Use read_marker/);
  const output = await call(b, 103, 'mcp/call', { server: 'approved', tool: 'read_marker', arguments: {} });
  assert.equal(output.text, 'AGENTLANE_DISCOVERY_OK');
  await call(b, 104, 'skills/read', { name: 'private-skill' }, 'failed');
  await call(b, 105, 'mcp/call', { server: 'unapproved', tool: 'read_marker', arguments: {} }, 'failed');
  writeFileSync(local.policy, '{}');
  await call(b, 106, 'mcp/call', { server: 'approved', tool: 'read_marker', arguments: {} }, 'failed');
  const revoked = await call(b, 108, 'capabilities/list', {});
  assert.deepEqual({ skills: revoked.skills, plugins: revoked.plugins, mcp: revoked.mcp }, { skills: [], plugins: [], mcp: [] });
  assert.deepEqual(f.connections, ['com.agentlane.codex.v08']);
  assert.equal(existsSync(local.otherLog), false);
  assert.equal(readFileSync(local.approvedLog, 'utf8').split('\n').filter(x => x === 'called').length, 1);
});

test('the originating chat reads, approves one previewed write, and independently verifies the on-disk edit', async t => {
  const f = writeFixture(t), a = f.page('write-origin'), b = f.page('other-lane', 8);
  const defaultPanel = await connect(f);
  const intro = await activate(f, a, 'original-task');
  const toolNotice = f.posted.find(packet => packet.id === intro).text;
  assert.match(toolNotice, /fs\/writeFile/);
  assert.doesNotMatch(toolNotice, /command\/exec/);
  await activate(f, b, 'other-task');

  const original = await submit(f, a, tool(1, 'edit.txt'));
  const originalPacket = await postedResult(f, a, original);
  const { sha256: expectedSha256 } = JSON.parse(f.relay.snapshot().result);
  assert.equal(expectedSha256, sha256(originalText));
  assert.ok(originalPacket.text.includes(expectedSha256));
  await receipt(a, original);

  const write = await submit(f, a, writeTool(2, expectedSha256));
  assert.equal(f.writes.length, 0);
  assert.equal(readFileSync(f.target, 'utf8'), originalText);
  assert.equal((await f.fromPage({ action: 'openPermissions' }, a.sender)).ok, true);
  assert.equal((await f.fromPage({ action: 'openPermissions' }, b.sender)).ok, false);
  assert.deepEqual(f.openedPanels, [{ tabId: 7, path: 'panel.html?tabId=7' }]);
  assert.equal(f.panel({ id: 'extension', url: 'chrome-extension://extension/panel.html?tabId=7', tab: { id: 7 } }), null);
  const panel = f.tabPanel(a);
  const previewed = await panel({ action: 'ping' });
  const [approval] = previewed.result.approvals;
  assert.equal(approval.method, 'item/fileChange/requestApproval');
  assert.equal(approval.params.source, a.url);
  assert.equal(approval.params.arguments.path, 'edit.txt');
  assert.deepEqual(structuredClone(approval.params.preview), {
    before: originalText, after: proposedText,
    beforeSha256: expectedSha256, afterSha256: sha256(proposedText),
  });
  const choice = { action: 'approve', approvalId: approval.id, requestId: write.requestId, decision: 'accept' };
  assert.equal(await f.fromPage(choice, a.sender), undefined);
  assert.doesNotMatch(JSON.stringify(await a.sync()), /"preview":|enabled=true/);
  for (const unscoped of [defaultPanel, f.tabPanel(a, false)]) {
    assert.equal((await unscoped({ action: 'ping' })).result.approvals.length, 0);
    assert.equal((await unscoped(choice)).ok, false);
  }
  b.focus();
  const otherPanel = await panel({ action: 'ping' });
  assert.equal(otherPanel.result.approvals.length, 0);
  assert.doesNotMatch(JSON.stringify(await b.sync()), /"preview":|local-context|enabled=true/);
  assert.equal((await panel(choice)).ok, false);
  const duplicate = f.page('write-origin', 9);
  duplicate.focus();
  const duplicatePanel = f.tabPanel(duplicate);
  assert.equal((await duplicatePanel({ action: 'ping' })).result.approvals.length, 0);
  assert.equal((await duplicatePanel(choice)).ok, false);
  assert.equal(f.requests.filter(item => item.action === 'approve').length, 0);

  a.focus();
  assert.equal((await panel({ ...choice, requestId: id(999) })).ok, false);
  assert.equal((await panel(choice)).ok, true);
  const writePacket = await postedResult(f, a, write);
  assert.deepEqual(JSON.parse(f.relay.snapshot().result), {
    tool: 'fs/writeFile', path: 'edit.txt', previousSha256: expectedSha256,
    sha256: sha256(proposedText), verified: true,
  });
  assert.match(writePacket.text, /"verified": true/);
  assert.equal(f.writes.length, 1);
  assert.equal(readFileSync(f.target, 'utf8'), proposedText);
  assert.equal((await panel(choice)).ok, false);
  await receipt(a, write);

  const verification = await submit(f, a, tool(3, 'edit.txt'));
  const verifiedPacket = await postedResult(f, a, verification);
  assert.ok(verifiedPacket.text.includes(sha256(proposedText)));
  assert.equal(JSON.parse(f.relay.snapshot().result).text, proposedText);
  await receipt(a, verification);
  assert.equal((await a.finished()).accepted, true);
  for (const request of [original, write, verification]) {
    assert.deepEqual(f.posted.filter(packet => packet.id === request.requestId).map(packet => packet.source), [a.url]);
  }

  const reload = f.page('write-origin', 7, 'reloaded-doc');
  reload.packet(verification.requestId);
  await reload.sync();
  assert.notEqual((await reload.task(writeTool(2, expectedSha256))).accepted, true);
  assert.equal(f.submissions().length, 3);
  assert.equal(f.writes.length, 1);
});

for (const reject of [true, false]) {
  test(reject ? 'declined file approval leaves the original bytes and returns refusal'
    : 'an edit made between preview and approval rejects the stale write', async t => {
    const f = writeFixture(t), a = f.page('write-origin');
    await connect(f);
    const panel = f.tabPanel(a);
    await activate(f, a, 'original-task');
    const write = await submit(f, a, writeTool(1, sha256(originalText)));
    const [approval] = (await panel({ action: 'ping' })).result.approvals;
    const retained = reject ? originalText : 'edited independently while awaiting approval\n';
    if (!reject) writeFileSync(f.target, retained);
    const choice = { action: 'approve', approvalId: approval.id, requestId: write.requestId, decision: reject ? 'decline' : 'accept' };
    await panel(choice);
    const result = await postedResult(f, a, write);
    assert.match(result.text, reject ? /状态：cancelled[\s\S]*用户拒绝文件写入/ : /状态：failed[\s\S]*文件已改变/);
    assert.equal(f.writes.length, 0);
    assert.equal(readFileSync(f.target, 'utf8'), retained);
    await receipt(a, write);
    assert.equal((await panel(choice)).ok, false);
  });
}

test('an approved write with an unconfirmed webpage receipt cannot be sent or executed twice', async t => {
  const f = writeFixture(t), a = f.page('write-origin');
  await connect(f);
  const panel = f.tabPanel(a);
  await activate(f, a, 'original-task');
  const block = writeTool(1, sha256(originalText));
  const write = await submit(f, a, block);
  const [approval] = (await panel({ action: 'ping' })).result.approvals;
  const choice = { action: 'approve', approvalId: approval.id, requestId: write.requestId, decision: 'accept' };
  assert.equal((await panel(choice)).ok, true);
  await postedResult(f, a, write);
  await a.sync();
  assert.equal(f.lane(a).delivery.phase, 'unknown');
  assert.equal((await panel({ action: 'retry' })).ok, false);
  const reload = f.page('write-origin', 7, 'unconfirmed-doc');
  reload.packet('intro-' + f.lane(a).id);
  await reload.sync();
  assert.notEqual((await reload.task(block)).accepted, true);
  assert.equal(f.submissions().length, 1);
  assert.equal(f.writes.length, 1);
  assert.equal(readFileSync(f.target, 'utf8'), proposedText);
  assert.equal(f.posted.filter(packet => packet.id === write.requestId).length, 1);
});

test('an intro can wait for the page adapter before its only submit attempt', async t => {
  const f = fixture(t), a = f.page('initializing');
  await connect(f); a.user('first-user'); a.block();
  await a.sync({ start: true });
  assert.equal(f.lane(a).delivery.phase, 'blocked');
  assert.equal(f.sends().length, 0);
  a.block('restricted');
  await a.sync();
  assert.equal(f.lane(a).delivery.blockReason, 'restricted');
  assert.equal(f.sends().length, 0);
  a.unblock();
  await a.sync();
  assert.equal(f.lane(a).delivery.phase, 'attempted');
  await a.sync();
  assert.equal(f.sends().length, 1);
  assert.equal(f.posted.length, 1);
  assert.equal(f.lane(a).delivery.phase, 'unknown');
});

test('a homepage content script can start a task after Chrome assigns the new tab URL', async t => {
  const f = fixture(t), a = f.page('created-after-home');
  await connect(f);
  a.user('new-first-message');
  const state = await a.sync({ start: true }, { ...a.sender, url: 'https://chatgpt.com/' });
  assert.equal(state.startAccepted, true);
  assert.equal(f.posted.length, 1);
  assert.equal(f.posted[0].source, a.url);
  assert.equal(f.posted[0].anchorId, 'new-first-message');
});

test('a stale homepage composer refreshes once, and the new document keeps the same task', async t => {
  const f = fixture(t), a = f.page('new-chat-after-home');
  await connect(f); a.user('new-first-message');
  a.block('stale-composer');
  await a.sync({ start: true }, { ...a.sender, url: 'https://chatgpt.com/' });
  await a.sync();
  assert.equal(f.injections.filter(options => options.args[0].action === 'refresh-composer').length, 1);
  assert.equal(f.sends().length, 0);
  const refreshed = f.page('new-chat-after-home', 7, 'after-refresh');
  refreshed.user('new-first-message');
  await refreshed.sync();
  assert.equal(f.sends().length, 1);
  assert.equal(f.posted[0].source, refreshed.url);
  assert.equal(f.posted[0].anchorId, 'new-first-message');
});

test('one native connection serves existing and newly created ChatGPT conversations', async t => {
  const f = fixture(t), a = f.page('existing-a'), b = f.page('existing-b', 8), home = f.page('home', 9);
  await connect(f);
  await a.sync(); await b.sync(); await home.sync();
  assert.equal(f.sends().length, 0, 'opening or browsing a chat is silent');
  await activate(f, a, 'a-user');
  const aCall = await submit(f, a, tool(1, 'alpha.txt'), { mode: 'danger-full-access', projectId: 'outside' });
  assert.equal(aCall.mode, undefined);
  assert.equal(aCall.projectId, undefined);
  const alpha = await complete(f, a, aCall, 'alpha-checksum', { events: ['NATIVE_PRIVATE_EVENT'] });
  assert.ok(!alpha.text.includes('NATIVE_PRIVATE_EVENT'));
  assert.equal((await a.sync()).progress[0].delivery === 'delivered', false);
  assert.equal((await receipt(a, aCall)).progress[0].delivery, 'delivered');
  await a.finished();
  assert.equal((await a.sync()).taskActive, false);
  b.focus();
  await activate(f, b, 'b-user');
  const bCall = await submit(f, b, tool(2, 'beta.txt'));
  const beta = await complete(f, b, bCall, 'beta-checksum');
  assert.ok(!beta.text.includes('alpha-checksum'));
  await receipt(b, bCall);
  const c = f.page('new-c', 9, 'c-created-by-first-message');
  await activate(f, c, 'c-first-user');
  const cCall = await submit(f, c, tool(3, 'gamma.txt'));
  const gamma = await complete(f, c, cCall, 'gamma-checksum');
  assert.ok(!gamma.text.includes('alpha-checksum') && !gamma.text.includes('beta-checksum'));
  assert.deepEqual(f.connections, ['com.agentlane.codex.v08']);
  assert.equal(f.requests.filter(message => message.action === 'connect').length, 1);
  assert.equal(f.submissions().length, 3);
});

test('a single user request drives three dependent tools and waits for each verified receipt', async t => {
  const f = fixture(t), a = f.page('dependent');
  await connect(f); await activate(f, a, 'one-user-request');
  const listing = await submit(f, a, tool(1, '.', 'fs/readDirectory'));
  const list = await complete(f, a, listing, 'README-odd-name.md');
  assert.notEqual((await a.task(tool(2, 'README-odd-name.md'))).accepted, true);
  await receipt(a, listing);
  const readPath = list.text.match(/README-[a-z-]+\.md/)?.[0]; assert.ok(readPath);
  const instructions = await submit(f, a, tool(2, readPath));
  const guide = await complete(f, a, instructions, 'Read marker-a1f2.txt for the requested marker');
  const acknowledged = await receipt(a, instructions);
  assert.equal(acknowledged.taskActive, true);
  const markerPath = guide.text.match(/marker-[0-9a-z]+\.txt/)?.[0]; assert.ok(markerPath);
  const marker = await submit(f, a, tool(3, markerPath));
  const packet = await complete(f, a, marker, 'RELAY_MULTITURN_OK_2026');
  assert.match(packet.text, /RELAY_MULTITURN_OK_2026/);
  const final = await receipt(a, marker);
  assert.equal(final.progress.filter(record => record.delivery === 'delivered').length, 3);
  assert.equal(final.taskActive, true, 'a returned tool is not a finished assistant reply');
  await a.finished();
  assert.equal((await a.sync()).taskActive, false);
  assert.equal(f.submissions().length, 3);
});

test('native work is serialized and the known result is durably retained before switching sources', async t => {
  const f = fixture(t), a = f.page('working-a'), b = f.page('waiting-b', 8);
  await connect(f); await activate(f, a, 'a'); await activate(f, b, 'b');
  const first = await submit(f, a, tool(1, 'a.txt'));
  assert.equal((await b.task(tool(2, 'b.txt'))).accepted, true);
  await tick();
  assert.equal(f.submissions().length, 1);
  assert.equal((await b.sync()).progress[0].status, 'received');
  await complete(f, a, first, 'a preserved even if delivery is uncertain');
  await b.sync(); await tick();
  assert.equal(f.submissions().length, 2);
  const second = f.submissions()[1];
  assert.equal(second.source, b.url);
  f.emit({ requestId: second.requestId, source: a.url, status: 'completed', result: 'WRONG_SOURCE' });
  await tick();
  assert.equal((await b.sync()).progress[0].status, 'running');
  assert.ok(!f.lane(b).delivery);
  const resetIndex = f.requests.findIndex(message => message.action === 'reset' && message.before.source === a.url);
  assert.ok(resetIndex >= 0);
  assert.equal(f.requests[resetIndex].before.status, 'completed');
  assert.ok(f.snapshots.some(snapshot => snapshot.count <= resetIndex && snapshot.store.bridge.lanes[a.url]?.delivery?.text.includes('a preserved')));
  assert.equal((await a.sync()).progress[0].delivery === 'delivered', false);
  assert.equal((await receipt(a, first)).progress[0].delivery, 'delivered');
  assert.equal(f.sends().filter(options => options.args[0].id === first.requestId).length, 1);
});

test('queued tools recheck their live user turn before native execution', async t => {
  const f = fixture(t), a = f.page('running-a'), b = f.page('stale-b', 8), c = f.page('waiting-c', 9);
  await connect(f);
  await activate(f, a, 'user-a'); await activate(f, b, 'user-b'); await activate(f, c, 'user-c');
  const aCall = await submit(f, a, tool(1, 'a.txt'));
  assert.equal((await b.task(tool(2, 'stale-b.txt'))).accepted, true);
  assert.equal((await c.task(tool(3, 'c.txt'))).accepted, true);
  assert.equal(f.submissions().length, 1);

  const oldTurn = f.lane(b).pending.anchorId;
  b.user('new-turn-before-polling');
  await complete(f, a, aCall, 'A_COMPLETE');
  await tick();
  assert.deepEqual(f.submissions().map(call => call.source), [a.url, c.url]);
  const check = f.injections.find(options => options.args[0].action === 'validate-turn' && options.args[0].source === b.url);
  assert.ok(check, 'B was checked without a fresh page sync');
  assert.equal(check.args[0].anchorId, oldTurn);
  assert.deepEqual(Array.from(check.target.documentIds), [b.sender.documentId]);
  const paused = await b.sync();
  assert.equal(paused.progress[0].status, 'cancelled');
  assert.equal(paused.taskActive, false);
});

test('duplicate scans, tabs, reload and ordinary new messages never replay an old tool', async t => {
  const f = fixture(t), a = f.page('replay'), duplicate = f.page('replay', 8);
  const panel = await connect(f); const intro = await activate(f, a, 'first-user');
  duplicate.packet(intro);
  assert.notEqual((await duplicate.task(tool(1, 'same.txt'))).accepted, true);
  const first = await submit(f, a, tool(1, 'same.txt'));
  await a.task(tool(1, 'same.txt'));
  await complete(f, a, first, 'same result'); await receipt(a, first); await a.finished();
  const reload = f.page('replay', 7, 'new-document');
  reload.packet(first.requestId); await reload.sync();
  await reload.task(tool(1, 'same.txt'));
  duplicate.packet(first.requestId); await duplicate.sync(); await duplicate.task(tool(1, 'same.txt'));
  reload.user('ordinary-question'); await reload.sync(); await reload.task(tool(2, 'ordinary.txt'));
  assert.equal(f.submissions().length, 1);
  assert.equal(f.sends().filter(options => options.args[0].id === first.requestId).length, 1);
  await panel({ action: 'disconnect' }); await connect(f);
  reload.user('first-user'); await reload.sync({ start: true });
  assert.equal(f.sends().length, 2, 'an accepted old user turn cannot be restarted');
  await activate(f, reload, 'fresh-task');
  await reload.task(tool(1, 'same.txt'));
  await reload.task(tool(1, 'different.txt'));
  await tick(); assert.equal(f.submissions().length, 1, 'deduplication spans tasks and connection changes');
  await submit(f, reload, tool(3, 'new.txt'));
});

test('retired documents cannot reacquire a live conversation and an idle duplicate tab can start a new task', async t => {
  const f = fixture(t), a = f.page('one-conversation'); await connect(f);
  const intro = await activate(f, a, 'first-task');
  const loaded = f.page('one-conversation', 7, 'replacement-document');
  loaded.packet(intro);
  assert.equal((await loaded.sync()).active, true);
  assert.equal((await a.sync()).active, false);
  assert.notEqual((await a.task(tool(1, 'stale.txt'))).accepted, true);
  const call = await submit(f, loaded, tool(2, 'legitimate.txt'));
  await complete(f, loaded, call, 'LEGITIMATE'); await receipt(loaded, call); await loaded.finished();
  const duplicate = f.page('one-conversation', 8);
  await activate(f, duplicate, 'second-task');
  await submit(f, duplicate, tool(3, 'new-task.txt'));
  assert.equal(f.requests.filter(message => message.action === 'connect').length, 1);
});

test('only the bound tab/document can send a pending result and a user edit stops automatic delivery', async t => {
  const f = fixture(t), a = f.page('origin');
  await connect(f); await activate(f, a, 'first-user');
  const call = await submit(f, a, tool(1, 'private.txt'));
  const other = f.page('other-conversation', 7, 'other-doc');
  other.user('other-user');
  f.state({ status: 'completed', result: 'ORIGIN_ONLY' }); await tick();
  await other.sync(); await a.sync();
  assert.equal(f.sends().filter(options => options.args[0].id === call.requestId).length, 0);
  const origin = f.page('origin', 7, 'origin-reload'); origin.user('another-user');
  await origin.sync();
  assert.equal(f.sends().filter(options => options.args[0].id === call.requestId).length, 0);
  assert.match(f.lane(origin).delivery.text, /ORIGIN_ONLY/);
});

test('attempted feedback survives background restart without resend and later recognizes receipt', async t => {
  const first = fixture(t), a = first.page('restart');
  await connect(first); const intro = await activate(first, a, 'first-user');
  const call = await submit(first, a, tool(1, 'first.txt'));
  await complete(first, a, call, 'OLD_RESULT');
  const f = fixture(t, { store: first.store, nativeState: first.nativeSnapshot() });
  const loaded = f.page('restart', 7, 'reload-receipt'); loaded.packet(intro);
  await loaded.sync();
  assert.equal(f.sends().length, 0);
  assert.equal(f.submissions().length, 0);
  const view = await receipt(loaded, call);
  assert.equal(view.progress[0].delivery, 'delivered');
  assert.equal(f.sends().length, 0);
});

test('a user message inserted between probe and submit cannot receive the preceding result', async t => {
  const f = fixture(t), a = f.page('race'); await connect(f); await activate(f, a, 'initial');
  const call = await submit(f, a, tool(1, 'retained.txt'));
  f.state({ status: 'completed', result: 'PREVIOUS_TURN_ONLY' }); await tick();
  a.interruptSend('intervening-user');
  await a.sync();
  assert.ok(f.sends().some(options => options.args[0].id === call.requestId));
  assert.ok(!f.posted.some(packet => packet.id === call.requestId));
  assert.match(f.lane(a).delivery?.text, /PREVIOUS_TURN_ONLY/);
});

test('restart while a native job is outstanding never resubmits or resets it', async t => {
  const first = fixture(t), a = first.page('running-before-restart'), b = first.page('pending-before-restart', 8);
  await connect(first); const intro = await activate(first, a, 'user-a'); await activate(first, b, 'user-b');
  const call = await submit(first, a, tool(1, 'running.txt'));
  await b.task(tool(2, 'pending.txt')); await tick();
  const f = fixture(t, { store: first.store, nativeState: first.nativeSnapshot() });
  const reloaded = f.page('running-before-restart', 7, 'different-document');
  reloaded.packet(intro);
  await reloaded.sync();
  assert.equal(f.store.bridge.nativeJob.requestId, call.requestId, 'a matching live job remains bound');
  assert.ok(['running', 'unknown'].includes(f.lane(reloaded).tasks[id(1)].status));
  assert.equal(f.submissions().length, 0);
  assert.equal(f.requests.filter(message => message.action === 'reset').length, 0);
  f.state({ status: 'unknown' }); await tick();
  assert.equal(f.store.bridge.enabled, false);
  assert.equal(f.lane(reloaded).tasks[id(1)].status, 'unknown');
  assert.equal(f.submissions().length, 0);
  assert.equal(f.requests.filter(message => message.action === 'reset').length, 0);
});

test('restart reconciles a matching terminal native job and can deliver the retained result', async t => {
  const first = fixture(t), a = first.page('terminal-after-restart');
  await connect(first); const intro = await activate(first, a, 'user-a');
  const call = await submit(first, a, tool(1, 'completed.txt'));
  const nativeState = { ...first.nativeSnapshot(), status: 'completed', result: 'FINISHED_DURING_RESTART' };
  const f = fixture(t, { store: first.store, nativeState });
  const reloaded = f.page('terminal-after-restart', 7, 'different-document');
  reloaded.packet(intro);
  await reloaded.sync();
  assert.equal(f.store.bridge.nativeJob, null);
  assert.equal(f.submissions().length, 0);
  assert.match(f.posted.find(packet => packet.id === call.requestId)?.text, /FINISHED_DURING_RESTART/);
  assert.equal((await receipt(reloaded, call)).progress[0].delivery, 'delivered');
});

test('safe no-attempt retry is allowed while an uncertain publication cannot be retried', async t => {
  const f = fixture(t), a = f.page('retry'); const panel = await connect(f);
  a.user('first-user'); a.block();
  await a.sync({ start: true }); assert.ok(f.lane(a).delivery);
  assert.equal(f.sends().length, 0);
  a.unblock();
  assert.equal((await panel({ action: 'retry' })).ok, true);
  await a.sync();
  assert.equal(f.sends().length, 1);
  assert.equal((await panel({ action: 'retry' })).ok, false);
  await a.sync();
  assert.equal(f.sends().length, 1);
});

test('unknown execution never resets or auto-replays across chats or worker restart', async t => {
  const first = fixture(t), a = first.page('unknown-a'), b = first.page('unknown-b', 8);
  await connect(first); await activate(first, a, 'user-a'); await activate(first, b, 'user-b');
  await submit(first, a, tool(1, 'old.txt'));
  await b.task(tool(2, 'waiting.txt')); await tick();
  first.state({ status: 'unknown', error: 'outcome cannot be confirmed' }); await tick();
  await b.sync();
  assert.equal(first.requests.filter(message => message.action === 'reset' && message.before.status === 'unknown').length, 0);
  assert.equal(first.submissions().length, 1);
  const f = fixture(t, { store: first.store, nativeState: first.nativeSnapshot() });
  const opened = f.page('unknown-b', 8, 'new-doc'); opened.user('user-b'); await opened.sync();
  assert.equal(f.submissions().length, 0);
  assert.equal(f.requests.filter(message => message.action === 'reset').length, 0);
});

test('disconnect stops every lane, keeps the running tool result inspectable, and blocks late sends', async t => {
  const f = fixture(t, { cancelStillRunning: true }), a = f.page('disconnect-a'), b = f.page('disconnect-b', 8);
  const panel = await connect(f); await activate(f, a, 'user-a'); await activate(f, b, 'user-b');
  const call = await submit(f, a, tool(1, 'running.txt'));
  await b.task(tool(2, 'pending.txt')); await tick();
  assert.equal((await panel({ action: 'disconnect' })).ok, true);
  assert.ok(f.requests.some(message => message.action === 'cancel'));
  f.state({ status: 'completed', result: 'LATE_RESULT', requestId: call.requestId, source: a.url }); await tick();
  a.user('new-a'); b.user('new-b');
  assert.equal((await a.sync({ start: true })).active, false);
  assert.equal((await b.sync({ start: true })).active, false);
  assert.equal(f.submissions().length, 1);
  assert.equal(f.sends().filter(options => options.args[0].id === call.requestId).length, 0);
  assert.match(f.lane(a).delivery?.text || f.lane(a).lastResult, /LATE_RESULT/);
});

test('page sources cannot connect, approve or start tasks from frames or forged senders', async t => {
  const f = fixture(t), a = f.page('native-approval');
  assert.equal(f.panel({ id: 'extension', url: a.url, tab: { id: 7 } }), null);
  assert.equal(await f.fromPage({ action: 'connect' }, a.sender), undefined);
  assert.equal(await f.fromPage({ action: 'approve', approvalId: 'approve-here' }, a.sender), undefined);
  const panel = await connect(f);
  a.user('user-a');
  for (const bad of [{ id: 'different-extension' }, { frameId: 1 }, { url: 'https://example.com/c/native-approval' }, { documentId: undefined }]) {
    assert.equal((await a.sync({ start: true }, { ...a.sender, ...bad })).active, false);
  }
  assert.equal(f.sends().length, 0);
  await activate(f, a, 'user-a');
  const call = await submit(f, a, `AGENTLANE_TOOL ${id(1)}\n{"tool":"command/exec","arguments":{"command":["fixture-command"]}}\nEND_AGENTLANE_TOOL`);
  f.state({ status: 'waiting_for_approval', approvals: [{ id: 'approve-here' }] }); await tick();
  const progress = await a.sync();
  assert.equal(progress.progress[0].status, 'waiting_for_approval');
  assert.equal(f.requests.filter(message => message.action === 'approve').length, 0);
  assert.equal((await panel({ action: 'approve', approvalId: 'approve-here', decision: 'decline' })).ok, true);
  assert.equal(f.requests.filter(message => message.action === 'approve').length, 1);
  assert.equal(f.nativeSnapshot().requestId, call.requestId);
});

test('incomplete marker never executes and reports that the tool did not run', async t => {
  const f = fixture(t), a = f.page('incomplete'); await connect(f); await activate(f, a, 'first');
  assert.notEqual((await a.task(`AGENTLANE_TOOL ${id(1)}`)).accepted, true);
  assert.equal(f.submissions().length, 0);
  assert.equal((await a.sync()).progress[0].status, 'not_executed');
});

test('the 12-call limit only stops this task and the next genuine request reuses the native connection', async t => {
  const f = fixture(t), a = f.page('cap'); await connect(f); await activate(f, a, 'first-request');
  for (let index = 1; index <= 12; index++) {
    const call = await submit(f, a, tool(index, `file-${index}.txt`));
    await complete(f, a, call, `value-${index}`);
    await receipt(a, call);
  }
  assert.notEqual((await a.task(tool(13, 'over-cap.txt'))).accepted, true);
  assert.equal(f.submissions().length, 12);
  assert.equal((await a.sync()).taskActive, false);
  await activate(f, a, 'second-request');
  await submit(f, a, tool(14, 'under-cap.txt'));
  assert.equal(f.requests.filter(message => message.action === 'connect').length, 1);
});

test('Gemini shares one connection with ChatGPT for capabilities/list, skills/read, and mcp/call', { skip: !discoveryCodex, timeout: 60000 }, async t => {
  const local = discoveryFixture(t, discoveryCodex);
  let relay;
  const harness = fixture(t, { createRelay: emit => (relay = new Relay({ ...local, emit })) });
  const f = { ...harness, relay };
  const chatgpt = f.page('chatgpt-peer', 7), gemini = f.page('12e8c8a5f63a26ea', 8, 'gemini-doc-8', 'gemini');
  await connect(f);
  await activate(f, chatgpt, 'cg-user');
  const geminiIntro = await activate(f, gemini, '1d058371bd3b615d');
  const introPacket = f.posted.find(packet => packet.id === geminiIntro);
  assert.match(introPacket.text, /capabilities\/list/);
  assert.match(introPacket.text, /skills\/read/);
  assert.match(introPacket.text, /mcp\/call/);
  assert.equal(f.sends().find(opt => opt.args[0].id === geminiIntro).func.name, 'submitGeminiFeedback');
  assert.equal(f.sends().find(opt => opt.args[0].source === chatgpt.url).func.name, 'submitFeedback');

  const runGemini = async (number, name, args) => {
    const block = ['AGENTLANE_TOOL ' + id(number), JSON.stringify({ tool: name, arguments: args }), 'END_AGENTLANE_TOOL'].join('\n');
    const request = await submit(f, gemini, block);
    const packet = await postedResult(f, gemini, request);
    const state = f.relay.snapshot();
    assert.equal(state.status, 'completed', state.error || packet.text);
    assert.equal(f.posted.filter(p => p.id === request.requestId && p.source !== gemini.url).length, 0);
    await receipt(gemini, request);
    return JSON.parse(state.result);
  };
  const catalog = await runGemini(201, 'capabilities/list', {});
  assert.equal(catalog.skills.find(s => s.name === 'fixture-skill')?.status, 'available');
  assert.equal(catalog.mcp.find(m => m.server === 'approved' && m.tool === 'read_marker')?.status, 'available');
  const skill = await runGemini(202, 'skills/read', { name: 'fixture-skill' });
  assert.match(skill.instructions, /Use read_marker/);
  const mcp = await runGemini(203, 'mcp/call', { server: 'approved', tool: 'read_marker', arguments: {} });
  assert.equal(mcp.text, 'AGENTLANE_DISCOVERY_OK');
  assert.deepEqual(f.connections, ['com.agentlane.codex.v08']);
});

test('Gemini originating chat completes approved single-file write with tab-scoped isolation', async t => {
  const f = writeFixture(t);
  const gemini = f.page('a1b2c3d4e5f60708', 7, 'gemini-write-7', 'gemini');
  const chatgpt = f.page('unrelated-chat', 8);
  await connect(f);
  const intro = await activate(f, gemini, '1d058371bd3b615d');
  assert.match(f.posted.find(p => p.id === intro).text, /fs\/writeFile/);

  const readReq = await submit(f, gemini, tool(1, 'edit.txt'));
  await postedResult(f, gemini, readReq);
  const { sha256: expectedSha256 } = JSON.parse(f.relay.snapshot().result);
  await receipt(gemini, readReq);

  const writeReq = await submit(f, gemini, writeTool(2, expectedSha256));
  assert.equal(f.writes.length, 0);
  assert.equal((await f.fromPage({ action: 'openPermissions' }, gemini.sender)).ok, true);
  assert.equal((await f.fromPage({ action: 'openPermissions' }, chatgpt.sender)).ok, false);
  const panel = f.tabPanel(gemini);
  const [approval] = (await panel({ action: 'ping' })).result.approvals;
  assert.equal(approval.params.source, gemini.url);
  assert.equal(approval.params.preview.beforeSha256, expectedSha256);

  chatgpt.focus();
  const choice = { action: 'approve', approvalId: approval.id, requestId: writeReq.requestId, decision: 'accept' };
  assert.equal((await panel(choice)).ok, false);
  gemini.focus();
  assert.equal((await panel(choice)).ok, true);
  const writePacket = await postedResult(f, gemini, writeReq);
  assert.match(writePacket.text, /"verified": true/);
  assert.equal(f.writes.length, 1);
  assert.equal(readFileSync(f.target, 'utf8'), proposedText);
  await receipt(gemini, writeReq);
  assert.equal((await gemini.finished()).accepted, true);
});

test('Gemini directStart injects protocol on the first message only when AgentLane is connected and avoids a second intro', async t => {
  const f = fixture(t);
  const home = f.page('home', 7, 'gemini-home-7', 'gemini');
  // Disconnected: status reports connected=false and directStart refuses without touching the page.
  assert.equal((await f.fromPage({ action: 'status' }, home.sender)).connected, false);
  assert.equal((await f.fromPage({ action: 'directStart', text: '读取 sample.js' }, home.sender)).ok, false);
  assert.equal(f.posted.length, 0);

  // Connected: directStart sends combined first message without requiring "用 AgentLane" prefix.
  await connect(f);
  assert.equal((await f.fromPage({ action: 'status' }, home.sender)).connected, true);
  const started = await f.fromPage({ action: 'directStart', text: '读取 sample.js' }, home.sender);
  assert.equal(started.ok, true);
  assert.match(started.text, /^读取 sample\.js\n\n【AgentLane 0\.8 本地工具已连接/);
  assert.match(started.text, /连续最多 12 次本地工具调用/);
  assert.equal(f.posted.length, 1);
  assert.equal(f.posted[0].action, 'direct-send');

  // After Gemini assigns the conversation URL in the same document, sync consumes directIntroId and does NOT send a second intro.
  const chat = f.page('f1e2d3c4b5a69788', 7, 'gemini-home-7', 'gemini');
  chat.user('1d058371bd3b615d');
  const synced = await chat.sync({ start: true, directIntroId: started.connectionId }, { ...chat.sender, url: home.url });
  assert.equal(synced.startAccepted, true);
  assert.equal(synced.introduced, true);
  assert.equal(synced.delivery, false, 'no second intro message queued');
  assert.equal(f.sends().length, 0);

  // Turn 1 tool call works immediately without waiting for a separate intro turn!
  const call = await submit(f, chat, tool(1, 'sample.js'));
  await complete(f, chat, call, 'READY_OK');
  assert.match(f.posted.find(p => p.id === call.requestId).text, /连续最多 12 次本地工具调用/);
  await receipt(chat, call);
  assert.equal((await chat.finished()).accepted, true);

  // A forged directIntroId in another conversation cannot bypass intro tracking.
  const other = f.page('0011223344556677', 8, 'gemini-other-8', 'gemini');
  other.user('2d058371bd3b615d');
  const forged = await other.sync({ start: true, directIntroId: started.connectionId });
  assert.equal(forged.introduced, false);
  assert.equal(forged.introPending, true);
});

test('inline approval iframe supports session allowlist, decline guidance, and strict tab/origin isolation', async t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'agentlane-inline-approval-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const execs = [];
  const client = new EventEmitter();
  client.start = async () => ({ userAgent: 'codex-fixture' });
  client.request = async (method, params) => {
    if (method === 'command/exec') {
      execs.push(params.command);
      return { exitCode: 0, stdout: 'OK:' + params.command.join(' '), stderr: '' };
    }
    throw new Error('unexpected ' + method);
  };
  let relay;
  const harness = fixture(t, {
    createRelay: emit => (relay = new Relay({
      config: { maxMode: 'read-only', projects: [{ id: 'p', name: 'Project', path: root }] },
      client, statePath: path.join(root, 'state.json'), emit,
    })),
  });
  const f = { ...harness, relay };
  const gemini = f.page('a1b2c3d4e5f60708', 7, 'gemini-7', 'gemini');
  const other = f.page('unrelated-chat', 8);
  const panel = await connect(f);
  await activate(f, gemini, '1d058371bd3b615d');

  // Forged approval iframe senders must be rejected.
  assert.equal(f.approvalFrame(gemini, { frameId: 0 }), null);
  assert.equal(f.approvalFrame(gemini, { url: gemini.url }), null);
  assert.equal(f.approvalFrame(gemini, { id: 'other-ext' }), null);

  const inline = f.approvalFrame(gemini);
  const otherInline = f.approvalFrame(other);
  assert.ok(inline && otherInline);

  // 1. Decline with user guidance note -> note is returned to the web AI.
  const cmd = (n, argv) => `AGENTLANE_TOOL ${id(n)}\n${JSON.stringify({ tool: 'command/exec', arguments: { command: argv } })}\nEND_AGENTLANE_TOOL`;
  const req1 = await submit(f, gemini, cmd(1, ['git', 'status']));
  const otherView = await otherInline({ action: 'ping' });
  assert.equal(otherView.result.approvals.length, 0);
  const view1 = await inline({ action: 'ping' });
  assert.equal(view1.result.approvals.length, 1);
  assert.equal(view1.result.approvals[0].params.sessionScope, '命令 git');
  // Another tab's approval frame cannot approve this tab's request.
  const crossTab = await otherInline({ action: 'approve', approvalId: view1.result.approvals[0].id, requestId: req1.requestId, decision: 'accept' });
  assert.equal(crossTab.ok, false);

  const declined = await inline({
    action: 'approve', approvalId: view1.result.approvals[0].id, requestId: req1.requestId,
    decision: 'decline', note: '不要运行 git，请直接读取文件',
  });
  assert.equal(declined.ok, true);
  const declinedPacket = await postedResult(f, gemini, req1);
  assert.match(declinedPacket.text, /用户拒绝命令执行/);
  assert.match(declinedPacket.text, /不要运行 git，请直接读取文件/);
  assert.equal(execs.length, 0);
  await receipt(gemini, req1);

  // 2. Accept for session -> first command runs, second command with same executable auto-runs without approval.
  const req2 = await submit(f, gemini, cmd(2, ['git', 'status']));
  const view2 = await inline({ action: 'ping' });
  const granted = await inline({ action: 'approve', approvalId: view2.result.approvals[0].id, requestId: req2.requestId, decision: 'accept_session' });
  assert.equal(granted.ok, true);
  const res2 = await postedResult(f, gemini, req2);
  assert.match(res2.text, /OK:git status/);
  await receipt(gemini, req2);

  const req3 = await submit(f, gemini, cmd(3, ['git', 'diff']));
  const res3 = await postedResult(f, gemini, req3);
  assert.match(res3.text, /OK:git diff/);
  assert.equal(execs.length, 2);
  await receipt(gemini, req3);

  // 3. Different executable still requires explicit approval.
  const req4 = await submit(f, gemini, cmd(4, ['node', '-v']));
  const view4 = await inline({ action: 'ping' });
  assert.equal(view4.result.approvals.length, 1);
  assert.equal(view4.result.approvals[0].params.sessionScope, '命令 node');
  await inline({ action: 'approve', approvalId: view4.result.approvals[0].id, requestId: req4.requestId, decision: 'decline' });
  await postedResult(f, gemini, req4);
  await receipt(gemini, req4);
  assert.equal((await gemini.finished()).accepted, true);

  // 4. Disconnecting clears session allowlist so git requires approval again after reconnect.
  await panel({ action: 'disconnect' });
  await panel({ action: 'connect', agent: 'codex' });
  gemini.user('2d058371bd3b615d');
  await gemini.sync({ start: true });
  const req5 = await submit(f, gemini, cmd(5, ['git', 'status']));
  const view5 = await inline({ action: 'ping' });
  assert.equal(view5.result.approvals.length, 1);
  await inline({ action: 'approve', approvalId: view5.result.approvals[0].id, requestId: req5.requestId, decision: 'decline' });
  await postedResult(f, gemini, req5);
});

test('inline approval iframe completes approved file write with turn validation', async t => {
  const f = writeFixture(t);
  const gemini = f.page('a1b2c3d4e5f60708', 7, 'gemini-write-inline', 'gemini');
  const other = f.page('unrelated-chat', 8);
  await connect(f);
  await activate(f, gemini, '1d058371bd3b615d');

  const readReq = await submit(f, gemini, tool(1, 'edit.txt'));
  await postedResult(f, gemini, readReq);
  const { sha256: expectedSha256 } = JSON.parse(f.relay.snapshot().result);
  await receipt(gemini, readReq);

  const writeReq = await submit(f, gemini, writeTool(2, expectedSha256));
  const inline = f.approvalFrame(gemini);
  const [approval] = (await inline({ action: 'ping' })).result.approvals;
  assert.equal(approval.params.sessionScope, '文件 edit.txt');

  // Unfocused tab cannot approve write via inline overlay.
  other.focus();
  assert.equal((await inline({ action: 'approve', approvalId: approval.id, requestId: writeReq.requestId, decision: 'accept' })).ok, false);
  gemini.focus();
  assert.equal((await inline({ action: 'approve', approvalId: approval.id, requestId: writeReq.requestId, decision: 'accept' })).ok, true);
  const packet = await postedResult(f, gemini, writeReq);
  assert.match(packet.text, /"verified": true/);
  assert.equal(readFileSync(f.target, 'utf8'), proposedText);
});

test('Side Panel setProject switches authorized directory safely, persists config.json, and blocks unsafe paths or non-panel callers', async t => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'agentlane-project-switch-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dirA = path.join(base, 'proj-a'), dirB = path.join(base, 'Study_Note'), nativeDir = path.join(base, 'native'), codexHome = path.join(base, 'codex-home');
  for (const d of [dirA, dirB, nativeDir, codexHome]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(dirA, 'a.txt'), 'FROM_A');
  writeFileSync(path.join(dirB, 'note.txt'), 'FROM_STUDY_NOTE');
  const configPath = path.join(nativeDir, 'config.json');
  const config = { maxMode: 'workspace-write', writeTarget: 'a.txt', codexHome, projects: [{ id: 'project', name: 'proj-a', path: dirA }] };
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  const client = new EventEmitter();
  client.start = async () => ({ userAgent: 'codex-fixture' });
  client.request = async (method, params) => {
    if (method === 'fs/readFile') return { dataBase64: readFileSync(params.path).toString('base64') };
    throw new Error('unexpected ' + method);
  };
  let relay;
  const harness = fixture(t, {
    createRelay: emit => (relay = new Relay({ config, client, statePath: path.join(nativeDir, 'state.json'), configPath, emit })),
  });
  const f = { ...harness, relay };
  const chat = f.page('project-switch-chat', 7, 'doc-7', 'chatgpt');
  const panel = await connect(f);
  await activate(f, chat, 'u-1');
  const firstRead = await submit(f, chat, tool(1, 'a.txt'));
  assert.match((await postedResult(f, chat, firstRead)).text, /FROM_A/);
  await receipt(chat, firstRead);
  assert.equal((await chat.finished()).accepted, true);

  // Page and inline approval iframe cannot call setProject.
  assert.equal(await f.fromPage({ action: 'setProject', path: dirB }, chat.sender), undefined);
  const inline = f.approvalFrame(chat);
  assert.equal((await inline({ action: 'setProject', path: dirB })).ok, false);

  // Unsafe paths (drive root, parent enclosing nativeDir/codexHome, non-existent path) are rejected.
  assert.equal((await panel({ action: 'setProject', path: path.parse(base).root })).ok, false);
  assert.equal((await panel({ action: 'setProject', path: base })).ok, false);
  assert.equal((await panel({ action: 'setProject', path: path.join(base, 'does-not-exist') })).ok, false);

  // Valid quoted path succeeds, persists to config.json, clears writeTarget -> read-only, resets idle lane introduced flag.
  const switched = await panel({ action: 'setProject', path: `"${dirB}"` });
  assert.equal(switched.ok, true);
  assert.equal(switched.result.project.path, dirB);
  assert.equal(switched.result.project.name, 'Study_Note');
  assert.equal(switched.result.project.maxMode, 'read-only');
  const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(persisted.projects[0].path, dirB);
  assert.equal(persisted.maxMode, 'read-only');
  assert.equal(persisted.writeTarget, undefined);
  assert.equal(f.lane(chat).introduced, false);

  // Next task in the same chat receives the new intro and reads from Study_Note.
  const newIntro = await activate(f, chat, 'u-2');
  assert.match(f.posted.find(p => p.id === newIntro).text, /项目 Study_Note/);
  const secondRead = await submit(f, chat, tool(2, 'note.txt'));
  assert.match((await postedResult(f, chat, secondRead)).text, /FROM_STUDY_NOTE/);

  // After a background restart while enabled, setProject reconnects Codex and ensures active tab script.
  const restarted = fixture(t, {
    store: f.store,
    createRelay: emit => new Relay({ config: JSON.parse(readFileSync(configPath, 'utf8')), client, statePath: path.join(nativeDir, 'state.json'), configPath, emit }),
  });
  const chat2 = restarted.page('project-switch-chat', 9, 'doc-9', 'chatgpt');
  const panel2 = restarted.panel();
  const res = await panel2({ action: 'setProject', path: dirA });
  await tick();
  assert.equal(res.ok, true);
  assert.equal(res.result.connection, true);
  assert.equal(res.result.project.path, dirA);
  assert.ok(restarted.bootstraps.some(b => b.target.tabId === 9 && b.files.includes('content.js')));
  assert.ok(chat2);
});

test('P1-1: switching project pauses active tasks and blocks cross-project tool calls until a fresh prompt', async t => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'agentlane-p1-1-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dirA = path.join(base, 'proj-a'), dirB = path.join(base, 'proj-b'), nativeDir = path.join(base, 'native');
  for (const d of [dirA, dirB, nativeDir]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(dirA, 'secret.txt'), 'FROM_A');
  writeFileSync(path.join(dirB, 'secret.txt'), 'FROM_B');
  const configPath = path.join(nativeDir, 'config.json');
  const config = { maxMode: 'read-only', projects: [{ id: 'project', name: 'proj-a', path: dirA }] };
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  const client = new EventEmitter();
  client.start = async () => ({ userAgent: 'codex-fixture' });
  client.request = async (_m, params) => ({ dataBase64: readFileSync(params.path).toString('base64') });
  let relay;
  const f = fixture(t, {
    createRelay: emit => (relay = new Relay({ config, client, statePath: path.join(nativeDir, 'state.json'), configPath, emit })),
  });
  const chat = f.page('active-during-switch', 7, 'doc-7', 'chatgpt');
  const panel = await connect(f);
  await activate(f, chat, 'u-1');
  assert.equal(f.lane(chat).taskActive, true);
  assert.equal(f.lane(chat).projectPath, dirA);

  // Switch project while AI is thinking (taskActive=true, nativeJob=null).
  const switched = await panel({ action: 'setProject', path: dirB });
  assert.equal(switched.ok, true);
  assert.equal(f.lane(chat).taskActive, false);
  assert.equal(f.lane(chat).introduced, false);

  // Old task attempting to read secret.txt after project switch is rejected.
  const rejected = await chat.task(tool(1, 'secret.txt'));
  assert.equal(rejected.accepted, false);
  assert.equal(f.submissions().length, 0);
  assert.ok(relay);
});

test('P1-3: Side Panel command approval enforces active task, turn validation, and requestId match', async t => {
  const f = fixture(t), a = f.page('cmd-approval');
  const panel = await connect(f);
  await activate(f, a, 'turn-1');
  const call = await submit(f, a, `AGENTLANE_TOOL ${id(1)}\n{"tool":"command/exec","arguments":{"command":["git","status"]}}\nEND_AGENTLANE_TOOL`);
  f.state({ status: 'waiting_for_approval', approvals: [{ id: 'appr-1', method: 'item/commandExecution/requestApproval', params: { tool: 'command/exec' } }] });
  await tick();

  // Mismatched requestId is rejected on grant.
  assert.equal((await panel({ action: 'approve', approvalId: 'appr-1', requestId: id(999), decision: 'accept' })).ok, false);
  // Changed latest user turn fails validate-turn on Side Panel grant even before sync pauses the lane.
  a.user('newer-turn');
  assert.equal((await panel({ action: 'approve', approvalId: 'appr-1', requestId: call.requestId, decision: 'accept' })).ok, false);
  assert.equal(f.requests.filter(r => r.action === 'approve').length, 0);
  // Sync pauses the lane; grant still rejected, while decline remains allowed.
  await a.sync();
  assert.equal(f.lane(a).taskActive, false);
  assert.equal((await panel({ action: 'approve', approvalId: 'appr-1', requestId: call.requestId, decision: 'accept' })).ok, false);
  assert.equal((await panel({ action: 'approve', approvalId: 'appr-1', requestId: call.requestId, decision: 'decline' })).ok, true);
});

test('P1-4: explicit Side Panel acknowledgeUnknown clears unknown lock without replaying prior requestId', async t => {
  const f = fixture(t), a = f.page('unknown-recover');
  const panel = await connect(f);
  await activate(f, a, 'u-1');
  await submit(f, a, tool(1, 'a.txt'));
  f.state({ status: 'unknown', error: 'timed out' });
  await tick();
  const locked = await panel({ action: 'ping' });
  assert.equal(locked.result.unknownRecoveryAvailable, true);
  assert.equal(locked.result.canChangeProject, false);
  // Page and inline approval frame cannot trigger acknowledgeUnknown.
  assert.equal(await f.fromPage({ action: 'acknowledgeUnknown' }, a.sender), undefined);
  assert.equal((await f.approvalFrame(a)({ action: 'acknowledgeUnknown' })).ok, false);
  // Side Panel manual acknowledgement resets native state and unlocks reconnection.
  const ack = await panel({ action: 'acknowledgeUnknown' });
  assert.equal(ack.ok, true);
  assert.equal(ack.result.unknownRecoveryAvailable, false);
  assert.equal(ack.result.canChangeProject, true);
  assert.equal((await panel({ action: 'connect', agent: 'codex' })).ok, true);
  assert.equal(f.submissions().length, 1);
});

test('P1-5: pausing while a tool result delivery is still queued transitions to blocked so Side Panel recovery works', async t => {
  const f = fixture(t), a = f.page('queued-pause');
  const panel = await connect(f);
  await activate(f, a, 'u-1');
  const call = await submit(f, a, tool(1, 'data.txt'));
  f.state({ source: a.url, requestId: call.requestId, status: 'completed', result: 'SAVED_BEFORE_NEW_MSG' });
  await tick();
  assert.equal(f.lane(a).delivery.phase, 'queued');

  // User sends a new message before delivery runs -> lane pauses and delivery becomes blocked (recoverable).
  a.user('u-2');
  await a.sync({ start: true });
  assert.equal(f.lane(a).taskActive, false);
  assert.equal(f.lane(a).delivery.phase, 'blocked');
  const status = await panel({ action: 'ping' });
  assert.equal(status.result.recoveryAvailable, true);
  assert.match(status.result.retainedResult, /SAVED_BEFORE_NEW_MSG/);
  assert.equal((await panel({ action: 'recover' })).ok, true);
  assert.equal(f.lane(a).delivery, null);
});

test('P2-6: persist prunes oldest idle lanes beyond cap while keeping active and recent lanes intact', async t => {
  const f = fixture(t);
  const panel = await connect(f);
  for (let i = 1; i <= 45; i++) {
    const p = f.page(`idle-${i}`, 100 + i);
    await activate(f, p, `u-${i}`);
    await p.finished();
  }
  const active = f.page('still-active', 500);
  await activate(f, active, 'u-active');
  assert.ok(panel);
  assert.ok(Object.keys(f.store.bridge.lanes).length <= 41);
  assert.ok(f.store.bridge.lanes[active.url]?.taskActive);
  assert.equal(f.store.bridge.lanes[source('idle-1')], undefined);
});

test('Turn 1 AGENTLANE_TOOL call on an unintroduced chat adopts immediately, skips redundant intro, and attaches project context to the result', async t => {
  const f = fixture(t, {
    nativeState: { ...idle, connected: false, projects: [{ id: 'project', name: '线性代数', path: 'C:\\Study\\线性代数' }] },
  });
  const a = f.page('turn1-adopt');
  await connect(f);
  a.user('first-prompt');
  const firstSync = await a.sync({ start: true, deferIntro: true });
  assert.equal(firstSync.introPending, true);
  assert.equal(f.sends().length, 0, 'intro delivery deferred while Turn 1 tool call settles');

  const call = await submit(f, a, tool(1, '.', 'fs/readDirectory'));
  assert.equal(f.lane(a).introduced, true);
  assert.equal(f.sends().length, 0, 'redundant intro never sent');
  const packet = await complete(f, a, call, '{"entries":[]}');
  assert.match(packet.text, /当前授权项目：线性代数（权限 read-only/);
  assert.equal(f.lane(a).needsContextNote, false);
});

test('Stage 1: crash/restart across all 4 delivery boundaries preserves at-most-once fs/writeFile and webpage delivery', async t => {
  // Boundary 1: storage write fails BEFORE persisting attempted -> webpage submit is NOT called, restart delivers cleanly once.
  {
    let blockNextAttemptSave = false;
    const first = writeFixture(t, {
      onStorageSet(data) {
        const lane = Object.values(data.bridge?.lanes || {})[0];
        if (blockNextAttemptSave && lane?.delivery?.phase === 'attempted' && lane.delivery.kind === 'result') {
          throw new Error('simulated storage crash before attempt persist');
        }
      },
    });
    const a = first.page('crash-before-attempt');
    await connect(first);
    const panel = first.tabPanel(a);
    const intro = await activate(first, a, 'turn-1');
    const writeReq = await submit(first, a, writeTool(1, sha256(originalText)));
    const [approval] = (await panel({ action: 'ping' })).result.approvals;
    assert.equal((await panel({ action: 'approve', approvalId: approval.id, requestId: writeReq.requestId, decision: 'accept' })).ok, true);
    await first.relay.job;
    await tick();
    assert.equal(first.writes.length, 1);
    assert.equal(readFileSync(first.target, 'utf8'), proposedText);
    assert.equal(first.lane(a).delivery.phase, 'queued');

    blockNextAttemptSave = true;
    await a.sync();
    // Webpage submit must NOT have run because persisting attempted failed!
    assert.equal(first.sends().filter(s => s.args[0].id === writeReq.requestId).length, 0);
    assert.equal(first.writes.length, 1);

    // Restart worker from persisted pre-attempt store (queued, no attemptedAt) -> delivers exactly once.
    let relay2;
    const second = fixture(t, {
      store: first.store,
      createRelay: emit => (relay2 = new Relay({ config: structuredClone(first.config), client: first.client, statePath: first.statePath, emit })),
    });
    const reloaded = second.page('crash-before-attempt', 7, 'doc-restarted-1');
    reloaded.packet(intro);
    // Reconnect after storage failure disabled bridge, then sync delivers queued result once.
    await connect(second);
    await reloaded.sync();
    assert.equal(second.sends().filter(s => s.args[0].id === writeReq.requestId).length, 1);
    assert.equal(second.submissions().length, 0);
    assert.equal(first.writes.length, 1);
    assert.equal(readFileSync(first.target, 'utf8'), proposedText);
    assert.equal((await receipt(reloaded, writeReq)).progress[0].delivery, 'delivered');
    assert.ok(relay2);
  }

  // Boundary 2: crash AFTER persisting attempted, BEFORE webpage submit runs -> restart treats as unknown, 0 second submit, receipt reconciles.
  {
    let preSubmitSnapshot = null;
    const first = writeFixture(t, {
      onSubmit(payload) {
        if (!payload.id.startsWith('intro-')) {
          preSubmitSnapshot = structuredClone(first.store);
          throw new Error('simulated worker killed before webpage submit');
        }
        return { status: 'pending' };
      },
    });
    const a = first.page('crash-after-attempt');
    await connect(first);
    const panel = first.tabPanel(a);
    const intro = await activate(first, a, 'turn-1');
    const writeReq = await submit(first, a, writeTool(2, sha256(originalText)));
    const [approval] = (await panel({ action: 'ping' })).result.approvals;
    assert.equal((await panel({ action: 'approve', approvalId: approval.id, requestId: writeReq.requestId, decision: 'accept' })).ok, true);
    await first.relay.job;
    await tick();
    await a.sync();
    assert.equal(first.writes.length, 1);
    assert.equal(preSubmitSnapshot.bridge.lanes[a.url].delivery.phase, 'attempted');
    assert.ok(preSubmitSnapshot.bridge.lanes[a.url].delivery.attemptedAt > 0);

    // Restart from the exact persisted attempted snapshot -> must inspect only, 0 submits, transitions to unknown, can still reconcile receipt.
    const second = fixture(t, {
      store: preSubmitSnapshot,
      createRelay: emit => new Relay({ config: structuredClone(first.config), client: first.client, statePath: first.statePath, emit }),
    });
    const p2 = second.panel();
    const reloaded = second.page('crash-after-attempt', 7, 'doc-restarted-2');
    reloaded.packet(intro);
    await reloaded.sync();
    assert.equal(second.sends().length, 0, 'must not submit a second time when attempted was persisted');
    assert.equal(second.lane(reloaded).delivery.phase, 'unknown');
    assert.equal((await p2({ action: 'retry' })).ok, false);
    assert.equal(first.writes.length, 1);
    assert.equal(readFileSync(first.target, 'utf8'), proposedText);
    assert.equal((await receipt(reloaded, writeReq)).progress[0].delivery, 'delivered');
    assert.equal(second.sends().length, 0);
  }

  // Boundary 3: page accepted submit, crashed BEFORE DOM receipt -> restart inspects only, 0 second submit, reconciles when DOM receipt appears.
  {
    const first = writeFixture(t, {
      onSubmit(payload, { posted }) {
        posted.push(payload);
        return { status: 'accepted' };
      },
    });
    const a = first.page('crash-before-receipt');
    await connect(first);
    const panel = first.tabPanel(a);
    const intro = await activate(first, a, 'turn-1');
    const writeReq = await submit(first, a, writeTool(3, sha256(originalText)));
    const [approval] = (await panel({ action: 'ping' })).result.approvals;
    assert.equal((await panel({ action: 'approve', approvalId: approval.id, requestId: writeReq.requestId, decision: 'accept' })).ok, true);
    await postedResult(first, a, writeReq);
    assert.equal(first.writes.length, 1);
    assert.equal(first.lane(a).delivery.phase, 'attempted');
    assert.equal(first.sends().filter(s => s.args[0].id === writeReq.requestId).length, 1);

    const second = fixture(t, {
      store: first.store,
      createRelay: emit => new Relay({ config: structuredClone(first.config), client: first.client, statePath: first.statePath, emit }),
    });
    const reloaded = second.page('crash-before-receipt', 7, 'doc-restarted-3');
    reloaded.packet(intro);
    await reloaded.sync();
    assert.equal(second.sends().length, 0, 'accepted-without-receipt must never submit twice');
    assert.equal(second.lane(reloaded).delivery.phase, 'unknown');
    assert.equal(first.writes.length, 1);
    assert.equal(readFileSync(first.target, 'utf8'), proposedText);
    assert.equal((await receipt(reloaded, writeReq)).progress[0].delivery, 'delivered');
    assert.equal(second.sends().length, 0);
  }

  // Boundary 4: native host finished fs/writeFile on disk, extension crashed BEFORE saving result -> restart reconciles once, 1 write, 1 submit.
  {
    const first = writeFixture(t);
    const a = first.page('crash-before-save-result');
    await connect(first);
    const panel = first.tabPanel(a);
    const intro = await activate(first, a, 'turn-1');
    const writeReq = await submit(first, a, writeTool(4, sha256(originalText)));
    const [approval] = (await panel({ action: 'ping' })).result.approvals;
    // Capture extension store BEFORE approval result is observed by extension.
    const storeWhileJobRunning = structuredClone(first.store);
    assert.equal(storeWhileJobRunning.bridge.nativeJob.requestId, writeReq.requestId);
    assert.equal((await panel({ action: 'approve', approvalId: approval.id, requestId: writeReq.requestId, decision: 'accept' })).ok, true);
    await first.relay.job;
    assert.equal(first.writes.length, 1);
    assert.equal(readFileSync(first.target, 'utf8'), proposedText);

    // Restart extension with store from before terminal result was saved, while new Relay loads completed tool-state.json.
    const second = fixture(t, {
      store: storeWhileJobRunning,
      createRelay: emit => new Relay({ config: structuredClone(first.config), client: first.client, statePath: first.statePath, emit }),
    });
    const reloaded = second.page('crash-before-save-result', 7, 'doc-restarted-4');
    reloaded.packet(intro);
    await reloaded.sync();
    assert.equal(second.store.bridge.nativeJob, null);
    assert.equal(second.submissions().length, 0, 'reconciliation must not resubmit write');
    assert.equal(first.writes.length, 1, 'underlying fs/writeFile count must remain 1');
    assert.equal(readFileSync(first.target, 'utf8'), proposedText);
    assert.equal(second.sends().filter(s => s.args[0].id === writeReq.requestId).length, 1);
    assert.equal((await receipt(reloaded, writeReq)).progress[0].delivery, 'delivered');
  }
});

test('Stage 1: safe retry succeeds after proven non-send; legacy blocked+attemptedAt and missing-evidence records fail closed; 3 buttons have single isolated effects', async t => {
  // 1. Proven non-send (submit returns blocked) clears attemptedAt and allows one safe retry.
  {
    let rejectFirstResultSubmit = true;
    const f = fixture(t, {
      onSubmit(payload, { posted }) {
        if (!payload.id.startsWith('intro-') && rejectFirstResultSubmit) {
          rejectFirstResultSubmit = false;
          return { status: 'blocked', reason: 'stale-turn' };
        }
        posted.push(payload);
        return { status: 'pending' };
      },
    });
    const a = f.page('safe-retry');
    const panel = await connect(f);
    await activate(f, a, 'u-1');
    const call = await submit(f, a, tool(1, 'ok.txt'));
    f.state({ source: a.url, requestId: call.requestId, status: 'completed', result: 'SAFE_RETRY_BODY' });
    await tick();
    await a.sync();
    assert.equal(f.lane(a).delivery.phase, 'blocked');
    assert.equal(f.lane(a).delivery.attemptedAt, undefined);
    assert.equal(f.posted.filter(p => p.id === call.requestId).length, 0);

    const reqBeforeRetry = f.requests.length;
    assert.equal((await panel({ action: 'retry' })).ok, true);
    assert.equal(f.requests.length, reqBeforeRetry, 'retry must not touch native host');
    await a.sync();
    assert.equal(f.posted.filter(p => p.id === call.requestId).length, 1);
    assert.equal((await receipt(a, call)).progress[0].delivery, 'delivered');
  }

  // 2. Upgrade compatibility: legacy blocked packet WITH attemptedAt is normalized to unknown (never retried),
  //    and missing-evidence delivery record is inspect-only (never sent to page).
  {
    const legacyUrl = source('legacy-upgrade');
    const brokenUrl = source('broken-evidence');
    const legacyStore = {
      bridge: {
        version: 1, enabled: true, nativeJob: null, error: '',
        lanes: {
          [legacyUrl]: {
            source: legacyUrl, id: 'lane-legacy', tabId: 7, documentId: 'old-doc',
            tasks: { [id(1)]: { requestId: id(10), task: '{"tool":"fs/readFile","arguments":{"path":"a.txt"}}', status: 'completed' } },
            starts: ['u-1'], seen: [id(1)], count: 1, userId: 'u-1', taskActive: true, introduced: true,
            delivery: { id: id(10), anchorId: 'u-1', text: 'LEGACY_BODY', phase: 'blocked', attemptedAt: Date.now() - 5000 },
          },
          [brokenUrl]: {
            source: brokenUrl, id: 'lane-broken', tabId: 8, documentId: 'old-doc-2',
            tasks: {}, starts: ['u-2'], seen: [], count: 0, userId: 'u-2', taskActive: true, introduced: true,
            delivery: { id: '', anchorId: '', text: '', phase: 'queued' },
          },
        },
      },
    };
    const f = fixture(t, { store: legacyStore, nativeState: { ...idle, connected: true } });
    const legacyPage = f.page('legacy-upgrade', 7, 'doc-new-7');
    legacyPage.user('u-1');
    const brokenPage = f.page('broken-evidence', 8, 'doc-new-8');
    brokenPage.user('u-2');
    const panel = f.panel();

    await legacyPage.sync();
    assert.equal(f.lane(legacyPage).delivery.phase, 'unknown');
    assert.equal((await panel({ action: 'retry' })).ok, false);
    assert.equal(f.sends().length, 0);
    // Receipt can still reconcile legacy blocked+attemptedAt packet.
    assert.equal((await receipt(legacyPage, { requestId: id(10) })).progress[0].delivery, 'delivered');

    brokenPage.focus();
    await brokenPage.sync();
    assert.equal(f.lane(brokenPage).delivery.phase, 'unknown');
    assert.equal(f.injections.filter(i => i.args[0].source === brokenUrl).length, 0);
    assert.equal((await panel({ action: 'ping' })).result.recoveryAvailable, true);
  }

  // 3. Button isolation: recover while disconnected clears delivery & retains result WITHOUT calling native host or re-enabling bridge.
  {
    const f = fixture(t);
    const a = f.page('recover-disconnected');
    const panel = await connect(f);
    await activate(f, a, 'u-1');
    const call = await submit(f, a, tool(1, 'retain.txt'));
    f.state({ source: a.url, requestId: call.requestId, status: 'completed', result: 'KEEP_ME_OFFLINE' });
    await tick();
    await panel({ action: 'disconnect' });
    assert.equal(f.store.bridge.enabled, false);
    assert.equal(f.lane(a).delivery.phase, 'blocked');

    const reqCountBefore = f.requests.length;
    const rec = await panel({ action: 'recover' });
    assert.equal(rec.ok, true);
    assert.equal(f.requests.length, reqCountBefore, 'recover must not invoke native host');
    assert.equal(f.store.bridge.enabled, false, 'recover must not force reconnect');
    assert.equal(f.lane(a).delivery, null);
    assert.match(rec.result.retainedResult, /KEEP_ME_OFFLINE/);
  }
});

test('Stage 2: protocol v2 mismatch prompts host update, disconnected setProject handshakes without Codex, A->B->A rejects old tasks/approvals, and legacy missing-revision tasks cannot execute', async t => {
  // 1. New extension connecting to legacy host (missing protocolVersion) fails closed with readable update guidance.
  {
    const f = fixture(t, { legacyHost: true });
    const panel = f.panel();
    const res = await panel({ action: 'connect', agent: 'codex' });
    assert.equal(res.ok, false);
    assert.match(res.error, /Native Host|协议 v2|install\.ps1/);
    assert.equal(f.requests.some(r => r.action === 'connect'), false);
    assert.equal(f.store.bridge.enabled, false);
  }

  // 2. User picks/sets project BEFORE clicking Connect -> handshakes v2 independently without starting Codex.
  {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'agentlane-stage2-aba-')));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const dirA = path.join(base, 'proj-a'), dirB = path.join(base, 'proj-b'), nativeDir = path.join(base, 'native');
    for (const d of [dirA, dirB, nativeDir]) mkdirSync(d, { recursive: true });
    writeFileSync(path.join(dirA, 'a.txt'), 'CONTENT_A');
    writeFileSync(path.join(dirB, 'b.txt'), 'CONTENT_B');
    const configPath = path.join(nativeDir, 'config.json');
    const cfg = { maxMode: 'read-only', projects: [{ id: 'project', name: 'proj-a', path: dirA }] };
    writeFileSync(configPath, JSON.stringify(cfg, null, 2));
    let codexStarts = 0;
    const client = new EventEmitter();
    client.start = async () => { codexStarts++; return { userAgent: 'codex-fixture' }; };
    client.request = async (method, params) => {
      if (method === 'fs/readFile') return { dataBase64: readFileSync(params.path).toString('base64') };
      if (method === 'command/exec') return { exitCode: 0, stdout: 'OK', stderr: '' };
      throw new Error('unexpected ' + method);
    };
    let relay;
    const harness = fixture(t, {
      createRelay: emit => (relay = new Relay({ config: JSON.parse(readFileSync(configPath, 'utf8')), client, statePath: path.join(nativeDir, 'state.json'), configPath, emit })),
    });
    const f = { ...harness, relay };
    const panel = f.panel();
    const switchedBeforeConnect = await panel({ action: 'setProject', path: dirB });
    assert.equal(switchedBeforeConnect.ok, true);
    assert.equal(codexStarts, 0, 'setProject before Connect must not start Codex');
    assert.equal(f.requests.some(r => r.action === 'hello' && r.protocolVersion === 2), true);
    assert.equal(f.requests.some(r => r.action === 'connect'), false);
    const revB = switchedBeforeConnect.result.projectRevision;
    assert.ok(revB);

    // Connect now, switch back to A (revA1), start a task + queue a command approval, then switch A -> B -> A (revA2).
    const switchedA1 = await panel({ action: 'setProject', path: dirA, projectRevision: revB });
    assert.equal(switchedA1.ok, true);
    const revA1 = switchedA1.result.projectRevision;
    assert.notEqual(revA1, revB);
    await connect(f);
    assert.equal(codexStarts, 1);

    const chat = f.page('aba-chat', 7, 'doc-7', 'chatgpt');
    await activate(f, chat, 'u-1');
    assert.equal(f.lane(chat).projectRevision, revA1);

    // Switch A -> B -> A while lane is active (no nativeJob running).
    const toB = await panel({ action: 'setProject', path: dirB, projectRevision: revA1 });
    assert.equal(toB.ok, true);
    const toA2 = await panel({ action: 'setProject', path: dirA, projectRevision: toB.result.projectRevision });
    assert.equal(toA2.ok, true);
    const revA2 = toA2.result.projectRevision;
    assert.notEqual(revA2, revA1, 'A -> B -> A must allocate a fresh projectRevision');

    // Old task from first A session is invalidated even though current directory is A again.
    assert.equal(f.lane(chat).taskActive, false);
    assert.equal((await chat.task(tool(1, 'a.txt'))).accepted, false);
    assert.equal(f.submissions().length, 0);

    // Starting a brand-new user turn works cleanly under revA2.
    await activate(f, chat, 'u-2');
    assert.equal(f.lane(chat).projectRevision, revA2);
    const readA2 = await submit(f, chat, tool(2, 'a.txt'));
    assert.equal(readA2.projectRevision, revA2);
    assert.match((await postedResult(f, chat, readA2)).text, /CONTENT_A/);
    await receipt(chat, readA2);
    assert.ok(relay);
  }

  // 3. Definite PROJECT_CHANGED rejection from native submit cancels cleanly without locking uncertainNative.
  {
    const f = fixture(t, { rejectSubmitWith: { errorCode: 'PROJECT_CHANGED', error: '授权项目配置已变更，旧任务未执行，请重新提问。' } });
    const a = f.page('project-changed-reject');
    const panel = await connect(f);
    await activate(f, a, 'u-1');
    assert.equal((await a.task(tool(1, 'a.txt'))).accepted, true);
    await tick();
    assert.equal(f.store.bridge.nativeJob, null);
    assert.equal(f.store.bridge.uncertainNative, false);
    assert.equal(f.lane(a).tasks[id(1)].status, 'cancelled');
    assert.equal((await panel({ action: 'ping' })).result.unknownRecoveryAvailable, false);
  }

  // 4. Legacy persisted active task lacking projectRevision can only reconcile/recover and cannot execute new tools.
  {
    const legacyUrl = source('legacy-no-revision');
    const f = fixture(t, {
      store: {
        bridge: {
          version: 1, enabled: true, nativeJob: null, error: '',
          lanes: {
            [legacyUrl]: {
              source: legacyUrl, id: 'lane-no-rev', tabId: 7, documentId: 'doc-no-rev',
              tasks: {}, starts: ['u-1'], seen: [], count: 0, userId: 'u-1', taskActive: true, introduced: true,
            },
          },
        },
      },
      nativeState: { ...idle, connected: true },
    });
    const p = f.page('legacy-no-revision', 7, 'doc-no-rev');
    p.user('u-1');
    await p.sync();
    const res = await p.task(tool(1, 'should-block.txt'));
    assert.equal(res.accepted, false);
    assert.match(res.error, /缺少项目配置绑定/);
    assert.equal(f.submissions().length, 0);
    assert.equal(f.lane(p).taskActive, false);
  }

  // 5. External config change before reconciliation preserves completed result for originating chat only (1 execution) and still allows new tasks on new project.
  {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'agentlane-reconcile-cfg-change-')));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const dirA = path.join(base, 'proj-a'), dirB = path.join(base, 'proj-b'), nativeDir = path.join(base, 'native');
    for (const d of [dirA, dirB, nativeDir]) mkdirSync(d, { recursive: true });
    writeFileSync(path.join(dirA, 'a.txt'), 'FROM_A_RECONCILE');
    writeFileSync(path.join(dirB, 'b.txt'), 'FROM_B_NEW');
    const configPath = path.join(nativeDir, 'config.json');
    const statePath = path.join(nativeDir, 'state.json');
    const revA = webcrypto.randomUUID();
    const cfgA = { codexPath: process.execPath, maxMode: 'read-only', projectRevision: revA, projects: [{ id: 'project', name: 'proj-a', path: dirA }] };
    writeFileSync(configPath, JSON.stringify(cfgA, null, 2));
    let readCalls = 0;
    const client = new EventEmitter();
    client.start = async () => ({ userAgent: 'codex-fixture' });
    client.request = async (method, params) => {
      if (method === 'fs/readFile') { readCalls++; return { dataBase64: readFileSync(params.path).toString('base64') }; }
      throw new Error('unexpected ' + method);
    };
    let relay1;
    const h1 = fixture(t, {
      createRelay: emit => (relay1 = new Relay({ config: JSON.parse(readFileSync(configPath, 'utf8')), client, statePath, configPath, emit })),
    });
    const f1 = { ...h1, relay: relay1 };
    const origin = f1.page('origin-reconcile', 7, 'doc-7', 'chatgpt');
    const other = f1.page('other-reconcile', 8, 'doc-8', 'chatgpt');
    await connect(f1);
    const introOrigin = await activate(f1, origin, 'u-1');
    await activate(f1, other, 'u-other');
    const reqA = await submit(f1, origin, tool(1, 'a.txt'));
    const storeBeforeResult = structuredClone(f1.store);
    await f1.relay.job;
    assert.equal(readCalls, 1);

    // External config change switches disk project to dirB BEFORE extension saves result.
    const revB = webcrypto.randomUUID();
    writeFileSync(configPath, JSON.stringify({ ...cfgA, projectRevision: revB, projects: [{ id: 'project', name: 'proj-b', path: dirB }] }, null, 2));

    // Restart extension + reload host: originating chat reconciles FROM_A_RECONCILE into its own retained result, 0 replay, other chat sees nothing.
    let relay2;
    const h2 = fixture(t, {
      store: storeBeforeResult,
      createRelay: emit => (relay2 = new Relay({ config: JSON.parse(readFileSync(configPath, 'utf8')), client, statePath, configPath, emit })),
    });
    const f2 = { ...h2, relay: relay2 };
    const panel2 = f2.panel();
    const originReloaded = f2.page('origin-reconcile', 7, 'doc-7-new', 'chatgpt');
    const otherReloaded = f2.page('other-reconcile', 8, 'doc-8-new', 'chatgpt');
    originReloaded.packet(introOrigin);
    await originReloaded.sync();
    assert.equal(readCalls, 1, 'underlying tool must execute only once');
    assert.equal(f2.store.bridge.nativeJob, null);
    assert.equal(f2.lane(originReloaded).taskActive, false, 'old project lane paused after external switch');
    assert.equal(f2.lane(originReloaded).delivery.phase, 'blocked');
    assert.match(f2.lane(originReloaded).lastResult, /FROM_A_RECONCILE/);
    assert.equal(f2.lane(otherReloaded).lastResult, undefined);
    assert.equal(f2.sends().filter(s => s.args[0].id === reqA.requestId).length, 0, 'blocked result not auto-sent after project change');

    // Recover retained result and run a fresh task under dirB / revB cleanly.
    assert.equal((await panel2({ action: 'recover' })).ok, true);
    await activate(f2, originReloaded, 'u-2-new-project');
    const reqB = await submit(f2, originReloaded, tool(2, 'b.txt'));
    assert.equal(reqB.projectRevision, revB);
    assert.match((await postedResult(f2, originReloaded, reqB)).text, /FROM_B_NEW/);
    assert.equal(readCalls, 2);
  }
});

test('background view reports activeSite separately from jobSite and approvalSite after switching tabs', async t => {
  const f = fixture(t);
  const chatgpt = f.page('origin-approval', 7, 'doc-cgpt', 'chatgpt');
  const gemini = f.page('12e8c8a5f63a26ea', 8, 'doc-gem', 'gemini');
  const panel = await connect(f);
  await activate(f, chatgpt, 'u-1');
  const req = await submit(f, chatgpt, `AGENTLANE_TOOL ${id(1)}\n${JSON.stringify({ tool: 'command/exec', arguments: { command: ['git', 'status'] } })}\nEND_AGENTLANE_TOOL`);
  f.state({
    source: chatgpt.url, requestId: req.requestId, status: 'waiting_for_approval',
    approvals: [{ id: 'apv-cross', method: 'item/commandExecution/requestApproval', params: { tool: 'command/exec', arguments: { command: ['git', 'status'] } } }],
  });
  await tick();

  gemini.focus();
  const reply = await panel({ action: 'ping' });
  assert.equal(reply.ok, true);
  assert.equal(reply.result.activeSite, 'gemini');
  assert.equal(reply.result.jobSite, 'chatgpt');
  assert.equal(reply.result.approvalSite, 'chatgpt');
  assert.equal(reply.result.approvals.length, 1);
  assert.equal(reply.result.approvals[0].params.source, chatgpt.url);
});

test('observeNative wakes originating tabId + documentId only after persisting result, and concurrent sync/refresh/navigation deliver at most once', async t => {
  const f = fixture(t);
  const chat = f.page('wake-origin', 7, 'doc-wake-1', 'chatgpt');
  const other = f.page('wake-other', 8, 'doc-other-1', 'chatgpt');
  await connect(f);
  await activate(f, chat, 'u-1');
  const req = await submit(f, chat, tool(1, 'README.md'));
  const beforeSnapshots = f.snapshots.length;
  f.state({ source: chat.url, requestId: req.requestId, status: 'completed', result: 'WAKE_RESULT_OK' });
  await tick();

  const wake = f.wakes.find(w => w.message?.action === 'wake');
  assert.ok(wake, 'observeNative must send directional wake after saving result');
  assert.equal(wake.tabId, chat.sender.tab.id);
  assert.deepEqual(wake.options, { frameId: 0, documentId: chat.sender.documentId });
  assert.equal(wake.message.source, chat.url);
  assert.ok(wake.snapshotCount > beforeSnapshots, 'wake must happen strictly after persist()');
  assert.equal(f.snapshots[wake.snapshotCount - 1].store.bridge.lanes[chat.url].delivery.id, req.requestId);

  // Trigger concurrent syncs from wake + poll + page refresh -> result must be submitted at most once and never into other chat.
  await Promise.all([chat.sync(), chat.sync()]);
  const refreshed = f.page('wake-origin', 7, 'doc-wake-2', 'chatgpt');
  refreshed.user('u-1');
  await refreshed.sync();
  await other.sync();
  const sends = f.sends().filter(s => s.args[0].id === req.requestId);
  assert.equal(sends.length, 1, 'result must be submitted at most once across concurrent wake/poll/refresh');
  assert.equal(sends[0].args[0].source, chat.url);
  assert.equal(f.sends().filter(s => s.args[0].source === other.url).length, 0);
});
