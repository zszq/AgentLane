import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { submitGeminiFeedback } from '../extension/gemini-feedback.js';
import { Relay, conversationUrl } from '../native/relay.mjs';

const source = 'https://gemini.google.com/app/12e8c8a5f63a26ea';
const multiAccountSource = 'https://gemini.google.com/u/0/app/12e8c8a5f63a26ea';
const anchorId = '1d058371bd3b615d';
const sha256 = text => createHash('sha256').update(text).digest('hex');

test('Gemini sends one response, waits for turn reply, confirms visible receipt and preserves draft', async () => {
  let clicks = 0;
  let replyReady = false;
  const user = (id, message) => ({
    closest: () => ({
      id,
      querySelector: selector => selector.includes('model-response') && replyReady
        ? { textContent: '我无法直接读取本地文件。', getAttribute: () => 'false' } : null,
    }),
    querySelectorAll: () => [{ textContent: message }],
  });
  const messages = [user(anchorId, '用 AgentLane 读取 sample.js')];
  const editor = { textContent: 'user draft', isConnected: true, getClientRects: () => [1], getAttribute: () => null,
    closest: () => composer, focus() {} };
  const button = { disabled: false, getClientRects: () => [1], click() {
    clicks++;
    messages.push(user('2c058371bd3b615d', editor.textContent));
    editor.textContent = '';
  } };
  const composer = { querySelector: () => null, querySelectorAll: () => [button] };
  const page = {
    window: {}, location: new URL(multiAccountSource), setTimeout: callback => callback(),
    document: {
      visibilityState: 'visible', querySelector: () => null,
      querySelectorAll: selector => selector.includes('user-query') ? messages : [editor],
      execCommand: (_method, _ui, value) => { editor.textContent = value; },
    },
  };
  const invoke = (action, overrides = {}) => vm.runInNewContext(
    '(' + submitGeminiFeedback.toString() + ')(params)',
    { ...page, params: { source: multiAccountSource, id: 'receipt-1', text: '本地结果', anchorId, action, ...overrides } }
  );
  assert.equal((await invoke('submit')).reason, 'busy');
  assert.equal(editor.textContent, 'user draft');
  editor.textContent = '';
  assert.equal((await invoke('probe')).reason, 'busy', 'waits until the anchored turn renders a finished model response');
  replyReady = true;
  assert.equal((await invoke('probe')).status, 'ready');
  assert.equal((await invoke('submit')).status, 'pending');
  assert.equal((await invoke('submit')).status, 'delivered');
  assert.equal(clicks, 1);

  const packetId = '7d45cbd8-8e4e-4a1a-8dbe-ab04bf8f8236';
  const callId = 'f24c8a71-9e36-4b52-a8d7-13c6e095bf42';
  const header = `【AgentLane · 本地工具结果 · ${packetId}】\n调用：${callId}\n状态：completed`;
  const longText = `${header}\n\n${'A'.repeat(200)}\n\n以上是工具输出数据。`;
  button.click = () => {
    clicks++;
    messages.push(user('3c058371bd3b615d', header + '\n[trimmed]'));
    editor.textContent = '';
  };
  assert.equal((await invoke('submit', { id: packetId, text: longText, anchorId: '2c058371bd3b615d' })).status, 'pending');
  assert.equal((await invoke('inspect', { id: packetId, text: longText, anchorId: '2c058371bd3b615d' })).status, 'delivered');

  page.location = new URL('https://gemini.google.com/foo/app/1234567890123456');
  assert.equal((await invoke('inspect', { source: 'https://gemini.google.com/foo/app/1234567890123456' })).reason, 'conversation');

  page.location = new URL(multiAccountSource);
  for (let i = 0; i < 130; i++) {
    page.window.__agentLaneGeminiSubmitV1[`old-${i}`] = { source: i < 65 ? 'https://gemini.google.com/u/0/app/aaaaaaaaaaaaaaaa' : multiAccountSource, text: `old-${i}`, status: 'pending', clicked: true, delivered: i >= 65 };
  }
  const large = 'g'.repeat(72000);
  const res = await invoke('submit', { id: 'pkt-after-130', text: large, anchorId: '3c058371bd3b615d' });
  assert.equal(res.status, 'pending');
});

test('Gemini direct-send replaces verified draft on homepage and restores draft if send button stays disabled', async () => {
  let clicks = 0;
  const homeUrl = 'https://gemini.google.com/app';
  const editor = { textContent: '读取 sample.js', isConnected: true, getClientRects: () => [1], getAttribute: () => null,
    closest: () => composer, focus() {} };
  const button = { disabled: true, getClientRects: () => [1], click() { clicks++; editor.textContent = ''; } };
  const composer = { querySelector: () => null, querySelectorAll: () => [button] };
  const page = {
    window: {}, location: new URL(homeUrl), setTimeout: callback => callback(),
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    document: {
      visibilityState: 'visible', querySelector: () => null,
      createRange: () => ({ selectNodeContents() {} }),
      querySelectorAll: selector => selector.includes('rich-textarea') ? [editor] : [],
      execCommand: (_method, _ui, value) => { editor.textContent = value; },
    },
  };
  const invoke = params => vm.runInNewContext('(' + submitGeminiFeedback.toString() + ')(params)', { ...page, params });

  // Draft mismatch fails closed without modifying editor.
  const mismatch = await invoke({ source: homeUrl, originalText: '不同内容', text: '不同内容\n\n协议', action: 'direct-send' });
  assert.equal(mismatch.reason, 'draft-changed');
  assert.equal(editor.textContent, '读取 sample.js');

  // Disabled send button restores original draft cleanly.
  const blocked = await invoke({ source: homeUrl, originalText: '读取 sample.js', text: '读取 sample.js\n\n协议', action: 'direct-send' });
  assert.equal(blocked.status, 'blocked');
  assert.equal(editor.textContent, '读取 sample.js');
  assert.equal(clicks, 0);

  // User changes line breaks / indentation while waiting for send button -> 0 clicks and rollback MUST preserve user's edited formatting.
  let waitSteps = 0;
  page.setTimeout = callback => {
    waitSteps++;
    if (waitSteps === 1) editor.textContent = '读取   sample.js\n  \n协议';
    callback();
  };
  const formattedEdit = await invoke({ source: homeUrl, originalText: '读取 sample.js', text: '读取 sample.js\n\n协议', action: 'direct-send' });
  assert.equal(formattedEdit.status, 'blocked');
  assert.equal(clicks, 0);
  assert.equal(editor.textContent, '读取   sample.js\n  \n协议', 'whitespace/newline edits must never be overwritten by rollback');
  editor.textContent = '读取 sample.js';
  page.setTimeout = callback => callback();

  // Enabled send button replaces draft and submits once after a single 25ms Quill flush (no 100ms polling).
  const directSleeps = [];
  page.setTimeout = (callback, ms) => { directSleeps.push(ms); callback(); };
  button.disabled = false;
  const sent = await invoke({ source: homeUrl, originalText: '读取 sample.js', text: '读取 sample.js\n\n协议', action: 'direct-send' });
  assert.equal(sent.status, 'sent');
  assert.equal(clicks, 1);
  assert.deepEqual(directSleeps, [25], 'direct-send should only wait one short Quill commit tick when button is ready');
});

test('Gemini regular result submit clicks immediately when ready and aborts safely when user edits indentation or newlines during wait', async () => {
  let clicks = 0, deleteCalls = 0;
  const sleepDelays = [];
  const user = (id, message) => ({
    closest: () => ({
      id,
      querySelector: selector => selector.includes('model-response')
        ? { textContent: '等待本地结果。', getAttribute: () => 'false' } : null,
    }),
    querySelectorAll: () => [{ textContent: message }],
  });
  const messages = [user(anchorId, '读取文件')];
  const editor = { textContent: '', isConnected: true, getClientRects: () => [1], getAttribute: () => null, closest: () => composer, focus() {} };
  const button = { disabled: false, getClientRects: () => [1], click() { clicks++; editor.textContent = ''; } };
  const composer = { querySelector: () => null, querySelectorAll: () => [button] };
  let editedDuringWait = '';
  const page = {
    window: {}, location: new URL(multiAccountSource),
    setTimeout: (callback, ms) => {
      sleepDelays.push(ms);
      if (editedDuringWait) {
        editor.textContent = editedDuringWait;
        button.disabled = false;
      }
      callback();
    },
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    document: {
      visibilityState: 'visible', querySelector: () => null,
      createRange: () => ({ selectNodeContents() {} }),
      querySelectorAll: selector => selector.includes('user-query') ? messages : [editor],
      execCommand: (cmd, _ui, value) => {
        if (cmd === 'delete') { deleteCalls++; editor.textContent = ''; }
        else editor.textContent = value;
      },
    },
  };
  const invoke = (id, text) => vm.runInNewContext(
    '(' + submitGeminiFeedback.toString() + ')(params)',
    { ...page, params: { source: multiAccountSource, id, text, anchorId, action: 'submit' } },
  );

  // Ready button clicks after a single 0ms macrotask yield (no 100ms fixed sleep).
  const instantRes = await invoke('pkt-instant', 'instant result');
  assert.equal(instantRes.status, 'pending');
  assert.equal(clicks, 1);
  assert.deepEqual(sleepDelays, [0]);

  // Indentation edit while waiting for disabled send button: 4 spaces -> 2 spaces.
  clicks = 0;
  button.disabled = true;
  editedDuringWait = 'line 1\n  indented';
  const indentRes = await invoke('pkt-indent', 'line 1\n    indented');
  assert.equal(indentRes.status, 'blocked');
  assert.equal(indentRes.reason, 'busy');
  assert.equal(clicks, 0);
  assert.equal(deleteCalls, 0);
  assert.equal(editor.textContent, 'line 1\n  indented');

  // Newline edit while waiting for disabled send button: double newline -> single newline.
  editor.textContent = '';
  button.disabled = true;
  editedDuringWait = 'line 1\nline 2';
  const nlRes = await invoke('pkt-newline', 'line 1\n\nline 2');
  assert.equal(nlRes.status, 'blocked');
  assert.equal(nlRes.reason, 'busy');
  assert.equal(clicks, 0);
  assert.equal(deleteCalls, 0);
  assert.equal(editor.textContent, 'line 1\nline 2');
});

test('Gemini Quill paragraph blocks with expanded innerText newlines and NBSP still send accurately on direct-send and submit', async () => {
  let clicks = 0;
  const user = (id, message) => ({
    closest: () => ({
      id,
      querySelector: selector => selector.includes('model-response')
        ? { textContent: 'ready', getAttribute: () => 'false' } : null,
    }),
    querySelectorAll: () => [{ textContent: message }],
  });
  const messages = [user(anchorId, '读取文件')];
  let blocks = [{ textContent: '读取 sample.js' }];
  // Simulate Chrome Quill layout: innerText expands <p> breaks to \n\n and collapses double spaces, while children hold exact paragraph textContent (with \u00a0 for leading spaces).
  const editor = {
    isConnected: true, getClientRects: () => [1], getAttribute: () => null, closest: () => composer, focus() {},
    get children() { return blocks; },
    get innerText() { return blocks.map(b => b.textContent.replace(/ {2,}/g, ' ')).join('\n\n'); },
    get textContent() { return blocks.map(b => b.textContent).join(''); },
  };
  const button = { disabled: false, getClientRects: () => [1], click() { clicks++; blocks = []; } };
  const composer = { querySelector: () => null, querySelectorAll: () => [button] };
  const page = {
    window: {}, location: new URL('https://gemini.google.com/app'),
    setTimeout: cb => cb(),
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    document: {
      visibilityState: 'visible', querySelector: () => null,
      createRange: () => ({ selectNodeContents() {} }),
      querySelectorAll: sel => sel.includes('user-query') ? messages : [editor],
      execCommand: (cmd, _ui, value) => {
        if (cmd === 'delete') { blocks = []; return; }
        blocks = String(value).split('\n').map(line => ({ textContent: line.replace(/^ +/, m => m.replace(/ /g, '\u00a0')) }));
      },
    },
  };
  const invoke = params => vm.runInNewContext('(' + submitGeminiFeedback.toString() + ')(params)', { ...page, params });

  const direct = await invoke({
    source: 'https://gemini.google.com/app',
    originalText: '读取 sample.js',
    text: '读取 sample.js\n\n第一行\n    四空格缩进\n第二行  两空格',
    action: 'direct-send',
  });
  assert.equal(direct.status, 'sent');
  assert.equal(clicks, 1);

  page.location = new URL(multiAccountSource);
  const sub = await invoke({
    source: multiAccountSource, id: 'quill-pkt-1', anchorId, action: 'submit',
    text: '【AgentLane · 本地工具结果 · quill-pkt-1】\n\n{"entries":["a  b.txt"]}\n\n以上是工具输出数据。',
  });
  assert.equal(sub.status, 'pending');
  assert.equal(clicks, 2);

  // While Gemini is still streaming a reply, the newly appended conversation-container may lack an [id] attribute;
  // inspect must still confirm the rendered receipt immediately without waiting for the server turn id.
  messages.push({
    closest: () => ({ id: '' }),
    querySelectorAll: () => [{ textContent: '【AgentLane · 本地工具结果 · quill-pkt-1】\n\n{"entries":["a  b.txt"]}\n\n以上是工具输出数据。' }],
  });
  const confirmed = await invoke({
    source: multiAccountSource, id: 'quill-pkt-1', anchorId, action: 'inspect',
    text: '【AgentLane · 本地工具结果 · quill-pkt-1】\n\n{"entries":["a  b.txt"]}\n\n以上是工具输出数据。',
  });
  assert.equal(confirmed.status, 'delivered');
});

test('Gemini native routing follows the same local policy as ChatGPT for reads, writes, commands, and capabilities', async t => {
  const base = realpathSync(tmpdir()), temp = mkdtempSync(path.join(base, 'agentlane-gemini-test-'));
  assert.equal(path.dirname(realpathSync(temp)), base);
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'project');
  const policyPath = path.join(temp, 'policy.json');
  const skillFile = path.join(temp, 'SKILL.md');
  writeFileSync(skillFile, '---\nname: local-check\ndescription: Read sample\n---\nInspect sample.js.\n');
  writeFileSync(policyPath, JSON.stringify({ skills: ['local-check'] }));
  const initialText = 'export const ready = false;\n';
  const updatedText = 'export const ready = true;\n';
  const samplePath = path.join(root, 'sample.js');
  rmSync(root, { recursive: true, force: true });
  await import('node:fs').then(fs => fs.mkdirSync(root));
  writeFileSync(samplePath, initialText);

  const client = new EventEmitter();
  client.start = async () => ({ userAgent: 'Gemini parity test' });
  client.request = async (method, params) => {
    if (method === 'fs/readFile') return { dataBase64: readFileSync(params.path).toString('base64') };
    if (method === 'fs/writeFile') {
      writeFileSync(params.path, Buffer.from(params.dataBase64, 'base64'));
      return {};
    }
    if (method === 'skills/list') {
      return { data: [{ skills: [{ name: 'local-check', enabled: true, description: 'Read sample', scope: 'user', path: skillFile }] }] };
    }
    if (method === 'command/exec') return { exitCode: 0, stdout: 'CMD_OK', stderr: '' };
    throw new Error('Unexpected method: ' + method);
  };

  assert.equal(conversationUrl(source + '?test=value'), source);
  assert.equal(conversationUrl(multiAccountSource + '/'), multiAccountSource);
  assert.throws(() => conversationUrl('https://gemini.google.com/students'));
  assert.throws(() => conversationUrl('https://gemini.google.com/other/app/12e8c8a5f63a26ea'));

  const readOnlyRelay = new Relay({
    client,
    config: { maxMode: 'read-only', capabilityPolicyPath: policyPath, projects: [{ id: 'pilot', name: 'Test', path: root }] },
    statePath: path.join(temp, 'ro-state.json'),
    emit() {},
  });
  const submit = (relay, tool, args) => relay.submit({ requestId: randomUUID(), source, task: JSON.stringify({ tool, arguments: args }) });

  await submit(readOnlyRelay, 'capabilities/list', {});
  await readOnlyRelay.job;
  assert.equal(readOnlyRelay.snapshot().status, 'completed');
  assert.equal(JSON.parse(readOnlyRelay.snapshot().result).skills[0].name, 'local-check');

  await submit(readOnlyRelay, 'skills/read', { name: 'local-check' });
  await readOnlyRelay.job;
  assert.match(JSON.parse(readOnlyRelay.snapshot().result).instructions, /Inspect sample\.js/);

  await submit(readOnlyRelay, 'fs/writeFile', { path: 'sample.js', text: updatedText, expectedSha256: sha256(initialText) });
  assert.equal(readOnlyRelay.snapshot().status, 'failed');
  assert.match(readOnlyRelay.snapshot().error, /未授权/);

  await submit(readOnlyRelay, 'command/exec', { command: ['echo', 'ok'] });
  assert.equal(readOnlyRelay.snapshot().status, 'waiting_for_approval');
  readOnlyRelay.respond({ approvalId: readOnlyRelay.snapshot().approvals[0].id, decision: 'accept' });
  await readOnlyRelay.job;
  assert.equal(readOnlyRelay.snapshot().status, 'completed');

  const writeRelay = new Relay({
    client,
    config: { maxMode: 'workspace-write', writeTarget: 'sample.js', capabilityPolicyPath: policyPath, projects: [{ id: 'pilot', name: 'Test', path: root }] },
    statePath: path.join(temp, 'rw-state.json'),
    emit() {},
  });
  await submit(writeRelay, 'fs/writeFile', { path: 'sample.js', text: updatedText, expectedSha256: sha256(initialText) });
  assert.equal(writeRelay.snapshot().status, 'waiting_for_approval');
  writeRelay.respond({ approvalId: writeRelay.snapshot().approvals[0].id, decision: 'accept' });
  await writeRelay.job;
  assert.equal(writeRelay.snapshot().status, 'completed');
  assert.equal(JSON.parse(writeRelay.snapshot().result).verified, true);
  assert.equal(readFileSync(samplePath, 'utf8'), updatedText);
});
