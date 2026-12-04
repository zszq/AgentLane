import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = name => fs.readFileSync(new URL('../extension/' + name, import.meta.url), 'utf8');
const prompt = '用 AgentLane 检查 README.md';
const connectionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const taskId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const call = `AGENTLANE_TOOL ${taskId}\n{"tool":"fs/readFile","arguments":{"path":"README.md"}}\nEND_AGENTLANE_TOOL`;
const intro = `【AgentLane 0.6 本地工具已连接 · ${connectionId}】\n你是唯一负责推理的网页 AI。`;

function fixture({ path = '/c/first', turns = [], active = false } = {}) {
  const sent = [], docEvents = {}, pageEvents = {};
  let now = 0, run, reply, streaming = false, browsingHistory = false;
  let response = { active, connected: true, taskActive: active, connectionId };
  const turnNode = ({ id, text, visibleText = text, idAttribute = 'data-message-id' }) => {
    const node = {
      innerText: visibleText, textContent: text, getAttribute: name => name === idAttribute ? id : null,
      closest: selector => selector === `[${idAttribute}]` ? node : null,
      compareDocumentPosition: candidate => candidate.precedesUser ? 2 : 4,
    };
    return node;
  };
  let users = turns.map(turnNode);
  const editor = { innerText: '', matches: selector => selector.includes('contenteditable'), closest: selector => selector.startsWith('form') ? editor : null };
  const sendButton = { closest: selector => selector.startsWith('form') || selector.includes('[data-testid="send-button"]') ? sendButton : null };
  const link = { closest: selector => selector === 'a[href]' ? link : null };
  const context = {
    URL, location: { href: 'https://chatgpt.com' + path },
    Date: { now: () => now }, Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    addEventListener: (name, callback) => { pageEvents[name] = callback; },
    setInterval: callback => { run = callback; return 1; }, clearInterval: () => {},
    document: {
      addEventListener: (name, callback) => { docEvents[name] = callback; },
      querySelector: selector => selector.includes('contenteditable') ? editor : selector.includes('Scroll to bottom') ? browsingHistory : streaming,
      querySelectorAll: selector => selector.startsWith('[data-user-message-bubble]') ? users : reply ? [reply] : [],
    },
    chrome: { runtime: { onMessage: { addListener() {} }, sendMessage: async message => {
      sent.push(JSON.parse(JSON.stringify(message)));
      return message.action === 'sync' || message.action === 'status' ? response : { accepted: true };
    } } },
  };
  vm.runInNewContext(read('sites.js'), context);
  vm.runInNewContext(read('protocol.js'), context);
  vm.runInNewContext(read('content.js'), context);
  return {
    sent,
    initial: () => new Promise(setImmediate),
    tick: async time => { now = time; await run(); },
    navigate: next => { context.location.href = 'https://chatgpt.com' + next; },
    setUsers: (...messages) => { users = messages.map(turnNode); },
    setReply: (text, precedesUser = false) => { reply = { innerText: text, precedesUser, querySelector: () => null }; },
    setCodeReply: (text, before = '', after = '') => {
      const block = {
        textContent: 'Plain text' + text,
        querySelector: selector => selector === '[data-code-block-source="true"] > code' ? { textContent: text } : null,
      };
      reply = {
        innerText: (before ? before + '\n' : '') + 'Plain text\n' + text + (after ? '\n' + after : ''),
        textContent: before + block.textContent + after,
        querySelector: selector => selector === '[data-code-block="true"]' ? block : null,
      };
    },
    setState: state => { response = state; },
    setStreaming: state => { streaming = state; },
    setBrowsingHistory: state => { browsingHistory = state; },
    composerAction: ({ type = 'keydown', text = prompt, isTrusted = true, ...extra } = {}) => {
      editor.innerText = text;
      docEvents[type]({ type, isTrusted, target: type === 'click' ? sendButton : editor, key: 'Enter', ...extra });
    },
    clickNavigation: () => docEvents.click({ type: 'click', isTrusted: true, target: link }),
  };
}

test('first trusted request follows the new conversation route without a second send', async () => {
  for (const [home, conversation] of [['/', '/c/new-chat'], ['/g/copilot', '/g/copilot/c/new-chat']]) {
    const f = fixture({ path: home });
    await f.initial();
    f.composerAction({ type: 'click', text: '读取讲义目录，请使用 AgentLane 协助' });
    f.setUsers({ id: 'temp-client-id', text: '读取讲义目录，请使用 AgentLane 协助' });
    await f.tick(500);
    assert.equal(f.sent.filter(m => m.action !== 'status').length, 0);
    f.navigate(conversation);
    f.setUsers({ id: 'first-request', text: '读取讲义目录，请使用 AgentLane 协助' });
    f.setState({ active: true, connected: true, startAccepted: true, taskActive: true, delivery: true, introPending: true });
    await f.tick(1000);
    assert.deepEqual(f.sent.filter(m => m.action !== 'status'), [{ action: 'sync', anchor: { id: 'first-request' }, start: true }]);
    await f.tick(2000);
    assert.equal(f.sent.filter(message => message.start).length, 1);
  }
});

test('disconnected messages, history, untrusted events and in-progress composition never initiate a task', async () => {
  const f = fixture({ turns: [{ id: 'old', text: prompt }] });
  await f.initial();
  f.composerAction({ isTrusted: false });
  f.setUsers({ id: 'untrusted', text: prompt });
  await f.tick(1000);
  f.composerAction({ isComposing: true });
  f.setUsers({ id: 'composing', text: prompt });
  await f.tick(2000);
  f.setState({ active: false, connected: false, taskActive: false, connectionId });
  await f.tick(2500);
  f.composerAction({ text: 'Explain how AgentLane works' });
  f.setUsers({ id: 'ordinary', text: 'Explain how AgentLane works' });
  await f.tick(3000);
  assert.equal(f.sent.some(message => message.start), false);
});

test('a homepage composer action does not arm a conversation selected from history', async () => {
  const f = fixture({ path: '/' });
  await f.initial();
  f.composerAction();
  f.clickNavigation();
  f.navigate('/c/older-chat');
  f.setUsers({ id: 'old-same-text', text: prompt });
  await f.tick(1000);
  assert.equal(f.sent.at(-1).start, undefined);
});

test('activation requires a stable new message id and matches the submitted draft', async () => {
  const f = fixture({ turns: [{ id: 'old', text: prompt }] });
  await f.initial();
  f.composerAction();
  await f.tick(1000);
  assert.equal(f.sent.at(-1).start, undefined);
  f.setUsers({ id: 'old', text: prompt }, { id: 'wrong-turn', text: 'Different request' });
  await f.tick(2000);
  assert.equal(f.sent.at(-1).start, undefined);
  f.setUsers({ id: 'old', text: prompt }, { id: 'new', text: prompt });
  await f.tick(3000);
  assert.equal(f.sent.at(-1).start, true);
  assert.equal(f.sent.at(-1).anchor.id, 'new');
});

test('the current ChatGPT message wrapper anchors fresh requests and folded protocol replies', async () => {
  const f = fixture();
  await f.initial();
  f.composerAction({ type: 'click' });
  const idAttribute = 'data-chatgpt-search-message-ids';
  f.setUsers({ id: 'ambiguous-id other-id', idAttribute, text: prompt });
  await f.tick(1000);
  assert.equal(f.sent.at(-1).start, undefined);
  f.setUsers({ id: 'fresh-message', idAttribute, text: prompt });
  await f.tick(2000);
  assert.deepEqual(f.sent.at(-1), { action: 'sync', anchor: { id: 'fresh-message' }, start: true });
  f.setState({ active: true, connected: true, taskActive: true, connectionId });
  f.setUsers({ id: 'protocol-message', idAttribute, text: intro, visibleText: '展开原文' });
  f.setReply(call);
  await f.tick(3000); await f.tick(5000);
  assert.deepEqual(f.sent.at(-1), { action: 'task', text: call, anchor: { id: 'protocol-message', packetId: 'intro-' + connectionId } });
});

test('only the stable assistant reply after an active turn reaches the background, including folded packets', async () => {
  const f = fixture({ turns: [{ id: 'protocol', text: intro, visibleText: '展开原文' }], active: true });
  await f.initial();
  f.setReply(call, true);
  await f.tick(1000); await f.tick(3000);
  assert.equal(f.sent.some(message => message.action === 'task'), false);
  f.setReply(call);
  f.setStreaming(true);
  await f.tick(4000); await f.tick(6000);
  assert.equal(f.sent.some(message => message.action === 'task'), false);
  f.setStreaming(false);
  await f.tick(7000); await f.tick(9000);
  assert.deepEqual(f.sent.at(-1), { action: 'task', text: call, anchor: { id: 'protocol', packetId: 'intro-' + connectionId } });
  f.setReply('读取完毕。');
  await f.tick(10000); await f.tick(12000);
  assert.deepEqual(f.sent.at(-1), { action: 'finished', anchor: { id: 'protocol', packetId: 'intro-' + connectionId } });
});

test('historical turns temporarily mounted during scrolling do not replace an active task anchor', async () => {
  const f = fixture({ turns: [{ id: 'history', text: 'Old prompt' }], active: true });
  await f.initial();
  f.setBrowsingHistory(true);
  f.setReply(call);
  await f.tick(1000); await f.tick(3000);
  assert.deepEqual(f.sent.at(-1), { action: 'sync', anchor: null });
  assert.equal(f.sent.some(message => message.action === 'task'), false);
});

test('progress commentary before a trailing code block executes, while trailing prose after the block does not', async () => {
  const f = fixture({ turns: [{ id: 'request', text: prompt }], active: true });
  await f.initial();
  f.setCodeReply(call, '示例说明：', '以上只是格式示例。');
  await f.tick(1000); await f.tick(3000);
  assert.equal(f.sent.at(-1).action, 'finished');
  f.setCodeReply(call, '我先读取 README.md 核对项目说明。');
  await f.tick(4000); await f.tick(6000);
  assert.deepEqual(f.sent.at(-1), { action: 'task', text: call, anchor: { id: 'request' } });
});

test('Gemini adapter handles direct-intro only when connected, without requiring an explicit prefix', async () => {
  const sent = [], docEvents = {};
  let now = 0, run, users = [], reply = null;
  let statusReply = { active: false, connected: false, introduced: false, taskActive: false };
  let syncReply = { active: true, connected: true, introduced: true, startAccepted: true, taskActive: true, connectionId };
  let directReply = { ok: true, connected: true, connectionId, text: '读取 sample.js\n\n' + intro };
  const editor = {
    innerText: '',
    matches: selector => selector.includes('contenteditable'),
    closest: selector => selector === '[data-node-type="input-area"]' ? editor : null,
  };
  const sendButton = {
    closest: selector => selector === '[data-node-type="input-area"]' || selector.includes('发送消息') ? sendButton : null,
  };
  const makeGeminiTurn = (id, text) => {
    const container = {
      id,
      compareDocumentPosition: () => 4,
      querySelector: selector => selector.includes('model-response') ? reply : null,
    };
    return {
      closest: selector => selector === '.conversation-container[id]' ? container : null,
      querySelectorAll: selector => selector === '.query-text-line' ? [{ innerText: text, textContent: text }] : [],
    };
  };
  const context = {
    URL, location: { href: 'https://gemini.google.com/u/0/app' },
    Date: { now: () => now }, Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    addEventListener() {}, setInterval: callback => { run = callback; return 1; }, clearInterval() {},
    document: {
      addEventListener: (name, callback) => { docEvents[name] = callback; },
      querySelector: selector => selector.includes('contenteditable') ? editor : null,
      querySelectorAll: selector => selector.includes('user-query') ? users : [],
    },
    chrome: { runtime: { onMessage: { addListener() {} }, sendMessage: async message => {
      sent.push(JSON.parse(JSON.stringify(message)));
      if (message.action === 'status') return statusReply;
      if (message.action === 'directStart') return directReply;
      return message.action === 'sync' ? syncReply : { accepted: true };
    } } },
  };
  vm.runInNewContext(read('sites.js'), context);
  vm.runInNewContext(read('protocol.js'), context);
  vm.runInNewContext(read('content.js'), context);
  await new Promise(setImmediate);

  // When AgentLane is disconnected, sending a natural prompt is NOT intercepted.
  let prevented = false;
  editor.innerText = '读取 sample.js';
  docEvents.click({ type: 'click', isTrusted: true, target: sendButton, preventDefault() { prevented = true; }, stopImmediatePropagation() {} });
  assert.equal(prevented, false);
  assert.equal(sent.some(m => m.action === 'directStart'), false);

  // When AgentLane IS connected, the first natural prompt triggers directStart (no "用 AgentLane" prefix needed).
  statusReply = { active: false, connected: true, introduced: false, taskActive: false };
  now = 1000; await run();
  docEvents.click({ type: 'click', isTrusted: true, target: sendButton, preventDefault() { prevented = true; }, stopImmediatePropagation() {} });
  await new Promise(setImmediate);
  assert.equal(prevented, true);
  assert.deepEqual(sent.find(m => m.action === 'directStart'), { action: 'directStart', text: '读取 sample.js' });

  users = [makeGeminiTurn('1d058371bd3b615d', directReply.text)];
  context.location.href = 'https://gemini.google.com/u/0/app/12e8c8a5f63a26ea?hl=zh-CN';
  now = 2000; await run();
  assert.deepEqual(sent.at(-1), { action: 'sync', anchor: { id: '1d058371bd3b615d' }, start: true, directIntroId: connectionId });

  const mcpCall = `AGENTLANE_TOOL ${taskId}\n{"tool":"capabilities/list","arguments":{}}\nEND_AGENTLANE_TOOL`;
  const block = { textContent: 'Text\n' + mcpCall, querySelector: sel => sel === 'pre code' ? { textContent: mcpCall } : null };
  reply = {
    innerText: 'Text\n' + mcpCall,
    textContent: block.textContent,
    querySelector: sel => sel === 'code-block' ? block : null,
  };
  syncReply = { active: true, connected: true, introduced: true, taskActive: true, connectionId };
  now = 3000; await run();
  now = 5000; await run();
  assert.deepEqual(sent.at(-1), { action: 'task', text: mcpCall, anchor: { id: '1d058371bd3b615d' } });

  // Once introduced, a follow-up natural message is NOT intercepted for directStart again.
  prevented = false;
  syncReply = { active: true, connected: true, introduced: true, taskActive: false, connectionId };
  now = 6000; await run();
  editor.innerText = '再列出根目录文件';
  docEvents.click({ type: 'click', isTrusted: true, target: sendButton, preventDefault() { prevented = true; }, stopImmediatePropagation() {} });
  assert.equal(prevented, false);
  assert.equal(sent.filter(m => m.action === 'directStart').length, 1);

  // Prompts longer than 12,000 chars bypass directStart so the user's send event is never swallowed.
  prevented = false;
  syncReply = { active: true, connected: true, introduced: false, taskActive: false, connectionId };
  now = 7000; await run();
  editor.innerText = '长'.repeat(12001);
  docEvents.click({ type: 'click', isTrusted: true, target: sendButton, preventDefault() { prevented = true; }, stopImmediatePropagation() {} });
  assert.equal(prevented, false);
  assert.equal(sent.filter(m => m.action === 'directStart').length, 1);
});

test('permissions=true mounts an isolated extension approval iframe above the composer and removes it when cleared', async () => {
  const winEvents = {}, bodyChildren = [], themeMessages = [];
  let run, syncReply = { active: true, connected: true, taskActive: true, permissions: true, connectionId };
  const makeEl = tag => {
    const listeners = {};
    const el = {
      tag, attrs: {}, style: {}, children: [],
      contentWindow: { postMessage(data, origin) { themeMessages.push({ data, origin }); } },
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(name, fn) { listeners[name] = fn; },
      trigger(name) { listeners[name]?.(); },
      append(...nodes) { this.children.push(...nodes); },
      remove() { const i = bodyChildren.indexOf(el); if (i >= 0) bodyChildren.splice(i, 1); },
    };
    return el;
  };
  const composer = { getBoundingClientRect: () => ({ left: 260, top: 680, width: 640, height: 84 }) };
  const context = {
    URL, innerWidth: 1280, innerHeight: 800,
    location: { href: 'https://gemini.google.com/app/12e8c8a5f63a26ea' },
    Date: { now: () => 1000 }, Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    getComputedStyle: () => ({ backgroundColor: 'rgb(19, 19, 20)' }),
    addEventListener: (name, fn) => { winEvents[name] = fn; },
    setInterval: cb => { run = cb; return 1; }, clearInterval() {},
    document: {
      body: { append(node) { bodyChildren.push(node); } },
      documentElement: {},
      createElement: makeEl,
      addEventListener() {},
      querySelector: sel => sel === '[data-node-type="input-area"]' ? composer : null,
      querySelectorAll: () => [],
    },
    chrome: {
      runtime: {
        getURL: file => `chrome-extension://ext-id/${file}`,
        onMessage: { addListener() {} },
        sendMessage: async () => syncReply,
      },
    },
  };
  vm.runInNewContext(read('sites.js'), context);
  vm.runInNewContext(read('protocol.js'), context);
  vm.runInNewContext(read('content.js'), context);
  await new Promise(setImmediate);

  assert.equal(bodyChildren.length, 1);
  const host = bodyChildren[0];
  const frame = host.children[0];
  assert.equal(host.attrs['data-agentlane-approval-host'], '1');
  assert.equal(frame.src, 'chrome-extension://ext-id/approval.html');
  assert.equal(host.style.left, '260px');
  assert.equal(host.style.width, '640px');
  assert.equal(host.style.bottom, '130px');

  // Theme message is withheld until iframe load completes (avoiding about:blank origin mismatch).
  assert.equal(themeMessages.length, 0);
  frame.trigger('load');
  assert.ok(themeMessages.some(m => m.origin === 'chrome-extension://ext-id' && m.data.type === 'agentlane-theme' && m.data.dark === true));

  // Resize messages from untrusted origins are ignored; trusted extension origin updates height.
  winEvents.message({ origin: 'https://gemini.google.com', source: frame.contentWindow, data: { type: 'agentlane-approval-resize', height: 400 } });
  assert.equal(frame.style.height, '260px');
  winEvents.message({ origin: 'chrome-extension://ext-id', source: frame.contentWindow, data: { type: 'agentlane-approval-resize', height: 320 } });
  assert.equal(frame.style.height, '320px');

  // Clearing permissions removes the overlay cleanly.
  syncReply = { active: true, connected: true, taskActive: true, permissions: false, connectionId };
  await run();
  assert.equal(bodyChildren.length, 0);
});

test('ChatGPT multi-page App Shell scopes queries to data-app-shell-active-page="true" and ignores cached inactive chats', async () => {
  const sent = [], docEvents = {};
  let now = 0, run;
  let syncReply = { active: false, connected: true, taskActive: false, connectionId };
  const makeMsg = (id, text) => {
    const node = {
      innerText: text, textContent: text,
      getAttribute: name => name === 'data-chatgpt-search-message-ids' ? id : null,
      closest: selector => selector === '[data-chatgpt-search-message-ids]' ? node : null,
      compareDocumentPosition: () => 4,
    };
    return node;
  };
  const activeUsers = [makeMsg('active-old', '之前的问题')];
  const cachedInactiveUsers = [makeMsg('cached-other', '【AgentLane · 本地工具结果 · 11111111-1111-4111-8111-111111111111】\n调用：22222222-2222-4222-8222-222222222222\n状态：completed')];
  const activeReply = { innerText: call, querySelector: () => null };
  const cachedInactiveReply = { innerText: '旧缓存对话回复', querySelector: () => null };
  const activeEditor = { innerText: '', matches: sel => sel.includes('contenteditable'), closest: sel => sel.startsWith('form') ? activeForm : null };
  const activeForm = { querySelector: sel => sel.includes('contenteditable') ? activeEditor : null, closest: sel => sel.startsWith('form') ? activeForm : null };
  const sendBtn = { closest: sel => sel.startsWith('form') ? activeForm : sel.includes('submit') ? sendBtn : null };
  const activePage = {
    querySelector: sel => sel.includes('contenteditable') ? activeEditor : null,
    querySelectorAll: sel => sel.startsWith('[data-user-message-bubble]') ? activeUsers : [activeReply],
  };
  const context = {
    URL, location: { href: 'https://chatgpt.com/c/active-chat' },
    Date: { now: () => now }, Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    addEventListener() {}, setInterval: cb => { run = cb; return 1; }, clearInterval() {},
    document: {
      addEventListener: (name, cb) => { docEvents[name] = cb; },
      querySelector: sel => sel === '[data-app-shell-active-page="true"]' ? activePage : null,
      // Global document queries include the cached inactive conversation AFTER the active one!
      querySelectorAll: sel => sel.startsWith('[data-user-message-bubble]') ? [...activeUsers, ...cachedInactiveUsers] : [activeReply, cachedInactiveReply],
    },
    chrome: { runtime: { onMessage: { addListener() {} }, sendMessage: async message => {
      sent.push(JSON.parse(JSON.stringify(message)));
      return message.action === 'sync' ? syncReply : { accepted: true };
    } } },
  };
  vm.runInNewContext(read('sites.js'), context);
  vm.runInNewContext(read('protocol.js'), context);
  vm.runInNewContext(read('content.js'), context);
  await new Promise(setImmediate);

  // Initial sync sees active chat's user turn, NOT the cached inactive conversation's packet.
  assert.deepEqual(sent.at(-1), { action: 'sync', anchor: { id: 'active-old' } });

  // Submitting a new prompt in activePage starts the active chat cleanly.
  activeEditor.innerText = '请读取讲义目录';
  docEvents.click({ type: 'click', isTrusted: true, target: sendBtn });
  activeUsers.push(makeMsg('active-new', '请读取讲义目录'));
  syncReply = { active: true, connected: true, startAccepted: true, taskActive: true, connectionId };
  now = 1000; await run();
  assert.deepEqual(sent.at(-1), { action: 'sync', anchor: { id: 'active-new' }, start: true });

  // Reply extraction reads activePage's reply, NOT cachedInactiveReply.
  now = 2000; await run();
  now = 4000; await run();
  assert.deepEqual(sent.at(-1), { action: 'task', text: call, anchor: { id: 'active-new' } });
});

test('ChatGPT virtualized bottom turn stays active when scroll-to-bottom shows, and auto-follows only near bottom during active task', async () => {
  const sent = [];
  let now = 0, run, unmountedTail = 0;
  const scrollHost = { scrollHeight: 2400, scrollTop: 1200, clientHeight: 900 };
  const list = { getBoundingClientRect: () => ({ height: 2400, bottom: 2400 }) };
  const group = { parentElement: list };
  const turnWrap = { parentElement: group, getBoundingClientRect: () => ({ bottom: 2400 - unmountedTail }) };
  const msg = {
    innerText: prompt, textContent: prompt,
    getAttribute: name => name === 'data-chatgpt-search-message-ids' ? 'bottom-turn' : null,
    closest: sel => sel === '[data-chatgpt-search-message-ids]' ? msg : sel === '[data-virtualized-turn]' ? turnWrap : null,
    compareDocumentPosition: () => 4,
  };
  const reply = { innerText: call, querySelector: () => null };
  let syncReply = { active: true, connected: true, taskActive: true, connectionId };
  const context = {
    URL, location: { href: 'https://chatgpt.com/c/virtualized-chat' },
    Date: { now: () => now }, Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    addEventListener() {}, setInterval: cb => { run = cb; return 1; }, clearInterval() {},
    document: {
      addEventListener() {},
      querySelector: sel => {
        if (sel.includes('Scroll to bottom')) return scrollHost.scrollHeight - scrollHost.scrollTop - scrollHost.clientHeight > 4;
        if (sel === '[data-mcp-app-scroll-host="true"]') return scrollHost;
        return null;
      },
      querySelectorAll: sel => sel.startsWith('[data-user-message-bubble]') ? [msg] : [reply],
    },
    chrome: { runtime: { onMessage: { addListener() {} }, sendMessage: async message => {
      sent.push(JSON.parse(JSON.stringify(message)));
      return message.action === 'sync' ? syncReply : { accepted: true };
    } } },
  };
  vm.runInNewContext(read('sites.js'), context);
  vm.runInNewContext(read('protocol.js'), context);
  vm.runInNewContext(read('content.js'), context);
  await new Promise(setImmediate);

  // 1. Even with scroll-to-bottom visible, when bottom turn is mounted (unmountedTail = 0), reply executes without scrolling.
  now = 1000; await run();
  now = 3000; await run();
  assert.deepEqual(sent.at(-1), { action: 'task', text: call, anchor: { id: 'bottom-turn' } });
  assert.equal(scrollHost.scrollTop, 1200);

  // 2. When a newer turn is virtualized-out below (unmountedTail = 280) while task is active near bottom, followActiveTurn scrolls down.
  unmountedTail = 280;
  now = 4000; await run();
  assert.equal(scrollHost.scrollTop, 2400);

  // 3. When user deliberately scrolls far up into history (> 1.5 screens), followActiveTurn does NOT hijack scroll position.
  scrollHost.scrollHeight = 8000;
  scrollHost.scrollTop = 1000;
  unmountedTail = 5000;
  now = 5000; await run();
  assert.equal(scrollHost.scrollTop, 1000);
  assert.deepEqual(sent.at(-1), { action: 'sync', anchor: null });
});

test('malformed trailing AGENTLANE_TOOL block with END marker routes to task instead of finished', async () => {
  const f = fixture({ turns: [{ id: 'request', text: prompt }], active: true });
  await f.initial();
  const malformedUuid = 'AGENTLANE_TOOL not-a-uuid\n{"tool":"fs/readFile","arguments":{"path":"README.md"}}\nEND_AGENTLANE_TOOL';
  f.setCodeReply(malformedUuid, '我先读取文件。');
  await f.tick(1000); await f.tick(3000);
  assert.equal(f.sent.at(-1).action, 'task');
  assert.match(f.sent.at(-1).text, /not-a-uuid/);
});

test('when introPending is true, a valid Turn 1 tool call defers intro and submits task immediately while prose falls back to intro', async () => {
  const f = fixture({ turns: [{ id: 'first-turn', text: prompt }], active: true });
  await f.initial();
  f.setState({ active: true, connected: true, taskActive: true, delivery: true, introPending: true, connectionId });
  await f.tick(500);
  f.setCodeReply(call, '先查看当前授权目录。');
  await f.tick(1000);
  assert.equal(f.sent.at(-1).action, 'sync');
  assert.equal(f.sent.at(-1).deferIntro, true);
  await f.tick(3000);
  assert.deepEqual(f.sent.at(-1), { action: 'task', text: call, anchor: { id: 'first-turn' } });

  // Non-executable prose mentioning AGENTLANE_TOOL stops deferring intro without sending finished.
  const f2 = fixture({ turns: [{ id: 'prose-turn', text: prompt }], active: true });
  await f2.initial();
  f2.setState({ active: true, connected: true, taskActive: true, delivery: true, introPending: true, connectionId });
  await f2.tick(500);
  f2.setReply('AGENTLANE_TOOL 只是说明文字，不是工具调用。');
  await f2.tick(1000);
  assert.equal(f2.sent.at(-1).deferIntro, true);
  await f2.tick(3000);
  assert.equal(f2.sent.some(m => m.action === 'finished' || m.action === 'task'), false);
  await f2.tick(4000);
  assert.equal(f2.sent.at(-1).deferIntro, undefined);
});

test('wake arriving mid-sync coalesces into one immediate follow-up sync and ignores wrong-source wakes', async () => {
  const sent = [];
  let onMsg, resolveFirstSync, syncCount = 0;
  const msgNode = {
    innerText: prompt, textContent: prompt,
    getAttribute: name => name === 'data-message-id' ? 'turn-1' : null,
    closest: sel => sel === '[data-message-id]' ? msgNode : null,
    compareDocumentPosition: () => 4,
  };
  const context = {
    URL, location: { href: 'https://chatgpt.com/c/wake-chat' },
    Date: { now: () => 1000 }, Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    addEventListener() {}, setInterval: () => 1, clearInterval() {},
    document: {
      addEventListener() {}, querySelector: () => null,
      querySelectorAll: sel => sel.startsWith('[data-user-message-bubble]') ? [msgNode] : [],
    },
    chrome: {
      runtime: {
        id: 'ext-id',
        onMessage: { addListener(fn) { onMsg = fn; } },
        sendMessage: message => {
          sent.push(JSON.parse(JSON.stringify(message)));
          syncCount++;
          if (syncCount === 1) return new Promise(resolve => { resolveFirstSync = resolve; });
          return Promise.resolve({ active: true, connected: true, taskActive: true, delivery: false, connectionId });
        },
      },
    },
  };
  vm.runInNewContext(read('sites.js'), context);
  vm.runInNewContext(read('protocol.js'), context);
  vm.runInNewContext(read('content.js'), context);
  assert.equal(syncCount, 1);

  // Three concurrent wakes for this chat + one for another chat while sync #1 is in flight -> coalesced to exactly one follow-up sync.
  onMsg({ action: 'wake', source: 'https://chatgpt.com/c/wake-chat' }, { id: 'ext-id' }, () => {});
  onMsg({ action: 'wake', source: 'https://chatgpt.com/c/wake-chat' }, { id: 'ext-id' }, () => {});
  onMsg({ action: 'wake', source: 'https://chatgpt.com/c/other-chat' }, { id: 'ext-id' }, () => {});
  onMsg({ action: 'wake', source: 'https://chatgpt.com/c/wake-chat' }, { id: 'ext-id' }, () => {});
  resolveFirstSync({ active: true, connected: true, taskActive: true, delivery: true, connectionId });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(syncCount, 2, 'multiple mid-sync wakes must coalesce into one immediate follow-up sync');

  // Wrong-source wake while idle triggers zero syncs.
  onMsg({ action: 'wake', source: 'https://chatgpt.com/c/other-chat' }, { id: 'ext-id' }, () => {});
  await new Promise(setImmediate);
  assert.equal(syncCount, 2);
});

test('MutationObserver debounces DOM receipt arrival during delivery and disconnects when idle', async () => {
  const sent = [], timers = new Map();
  let nextTimer = 1, observers = [], syncResponse = { active: true, connected: true, taskActive: true, delivery: true, connectionId };
  const makeNode = (id, text) => {
    const node = {
      innerText: text, textContent: text,
      getAttribute: name => name === 'data-message-id' ? id : null,
      closest: sel => sel === '[data-message-id]' ? node : null,
      compareDocumentPosition: () => 4,
    };
    return node;
  };
  const users = [makeNode('u-1', prompt)];
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; this.connected = false; observers.push(this); }
    observe() { this.connected = true; }
    disconnect() { this.connected = false; }
    trigger() { if (this.connected) this.cb([]); }
  }
  const context = {
    URL, location: { href: 'https://chatgpt.com/c/obs-chat' },
    Date: { now: () => 1000 }, Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    MutationObserver: FakeMutationObserver,
    addEventListener() {}, setInterval: () => 1, clearInterval() {},
    setTimeout: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; },
    clearTimeout: id => { timers.delete(id); },
    document: {
      body: {},
      addEventListener() {}, querySelector: () => null,
      querySelectorAll: sel => sel.startsWith('[data-user-message-bubble]') ? users : [],
    },
    chrome: {
      runtime: {
        id: 'ext-id', onMessage: { addListener() {} },
        sendMessage: async message => { sent.push(message); return syncResponse; },
      },
    },
  };
  vm.runInNewContext(read('sites.js'), context);
  vm.runInNewContext(read('protocol.js'), context);
  vm.runInNewContext(read('content.js'), context);
  await new Promise(setImmediate);
  assert.equal(sent.length, 1);
  assert.equal(observers.length, 1);
  assert.equal(observers[0].connected, true, 'observer stays attached while delivery is active');

  // Burst of 5 mutations when receipt message appears -> debounced into one single sync.
  users.push(makeNode('u-2', '【AgentLane · 本地工具结果 · 11111111-1111-4111-8111-111111111111】\n调用：22222222-2222-4222-8222-222222222222\n状态：completed'));
  syncResponse = { active: true, connected: true, taskActive: false, delivery: false, connectionId };
  for (let i = 0; i < 5; i++) observers[0].trigger();
  assert.equal(timers.size, 1);
  for (const [id, t] of [...timers]) { timers.delete(id); t.fn(); }
  await new Promise(setImmediate);
  assert.equal(sent.length, 2, 'debounced DOM receipt triggers exactly one immediate sync');
  assert.equal(observers[0].connected, false, 'observer disconnects cleanly once delivery and task are idle');
});

test('explicit generation-end + complete tool block uses 180ms fast recheck while incomplete, ambiguous, or final prose keeps 1500ms', async () => {
  for (const siteId of ['chatgpt', 'gemini']) {
    const sent = [], timers = new Map();
    let now = 1000, nextTimer = 1, run, reply = null;
    const isGemini = siteId === 'gemini';
    const anchorId = isGemini ? '1d058371bd3b615d' : 'turn-fast';
    const turnContainer = {
      id: anchorId,
      getAttribute: name => name === 'data-message-id' ? anchorId : null,
      closest: sel => sel === (isGemini ? '.conversation-container[id]' : '[data-message-id]') ? turnContainer : null,
      compareDocumentPosition: () => 4,
      querySelector: sel => isGemini && sel.includes('model-response') ? reply : null,
      querySelectorAll: sel => isGemini && sel === '.query-text-line' ? [{ innerText: prompt, textContent: prompt }] : [],
    };
    const context = {
      URL, location: { href: isGemini ? 'https://gemini.google.com/app/12e8c8a5f63a26ea' : 'https://chatgpt.com/c/fast-chat' },
      Date: { now: () => now }, Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
      addEventListener() {}, setInterval: cb => { run = cb; return 1; }, clearInterval() {},
      setTimeout: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; },
      clearTimeout: id => { timers.delete(id); },
      document: {
        body: {}, addEventListener() {}, querySelector: () => null,
        querySelectorAll: sel => sel.includes('user-query') || sel.startsWith('[data-user-message-bubble]') ? [turnContainer] : (reply ? [reply] : []),
      },
      chrome: {
        runtime: {
          id: 'ext-id', onMessage: { addListener() {} },
          sendMessage: async message => {
            sent.push(JSON.parse(JSON.stringify(message)));
            return message.action === 'sync' ? { active: true, connected: true, taskActive: true, connectionId } : { accepted: true };
          },
        },
      },
    };
    vm.runInNewContext(read('sites.js'), context);
    vm.runInNewContext(read('protocol.js'), context);
    vm.runInNewContext(read('content.js'), context);
    await new Promise(setImmediate);

    // 1. Ambiguous completion signal (no data-talvt-turn-state="complete" / no aria-busy="false") -> keeps 1500ms wait.
    reply = { innerText: call, querySelector: () => null };
    now = 2000; await run();
    now = 2250; await run();
    assert.equal(sent.some(m => m.action === 'task'), false, `${siteId}: ambiguous end must not use fast path`);

    // 2. Explicit completion signal + incomplete tool block -> keeps 1500ms wait.
    const makeCompleteReply = text => isGemini
      ? { innerText: text, getAttribute: k => k === 'aria-busy' ? 'false' : null, querySelector: () => null }
      : { innerText: text, closest: sel => sel === '[data-talvt-turn-state]' ? { getAttribute: () => 'complete' } : null, querySelector: () => null };
    reply = makeCompleteReply(`AGENTLANE_TOOL ${taskId}\n{"tool":"fs/readFile"`);
    now = 3000; await run();
    now = 3250; await run();
    assert.equal(sent.some(m => m.action === 'task'), false, `${siteId}: incomplete block must not use fast path`);

    // 3. Explicit completion signal + final natural prose -> keeps 1500ms wait before sending finished.
    reply = makeCompleteReply('已经读取完毕，这是总结。');
    now = 4000; await run();
    now = 4250; await run();
    assert.equal(sent.some(m => m.action === 'finished'), false, `${siteId}: final prose must keep 1500ms stability`);

    // 4. Explicit completion signal + complete valid tool block -> schedules 180ms recheck and dispatches task at +180ms!
    timers.clear();
    reply = makeCompleteReply(call);
    now = 5000; await run();
    assert.equal(sent.some(m => m.action === 'task'), false);
    assert.equal(timers.size, 1, `${siteId}: fast path must schedule dedicated short recheck timer`);
    const [[recheckId, recheck]] = [...timers.entries()];
    assert.equal(recheck.ms, 180);
    timers.delete(recheckId);
    now = 5180; recheck.fn();
    await new Promise(setImmediate);
    assert.deepEqual(sent.at(-1), { action: 'task', text: call, anchor: { id: anchorId } });
  }
});
