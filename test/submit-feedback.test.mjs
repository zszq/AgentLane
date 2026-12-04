import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source = 'https://chatgpt.com/c/test-123';
const script = fs.readFileSync(new URL('../extension/submit-feedback.js', import.meta.url), 'utf8').replace('export function', 'function');
function fixture(options = {}) {
  const calls = [], messages = [{ innerText: 'Original user task', closest: () => ({ getAttribute: () => 'turn-1' }) }];
  const draft = { text: 'unsent user draft', cursor: 9, focused: true };
  const editor = { isConnected: true, parentElement: null };
  const props = { conversationId: 'test-123', composerController: { view: { isDestroyed: false, composing: false } },
    onSubmit: function(text, unused, options, manual) { void options.preserveDraft; calls.push({ text, options, manual }); return optionsForTest.promise ?? true; },
  };
  const optionsForTest = options;
  Object.assign(props, options.props || {});
  editor.__reactFiber$fixture = { memoizedProps: props, return: null };
  const context = { URL, location: { origin: 'https://chatgpt.com', pathname: '/c/test-123' }, window: {}, document: { querySelectorAll: () => messages, querySelector: () => options.noEditor ? null : editor } };
  vm.runInNewContext(script, context);
  return { calls, messages, draft, props, context, run: (action, anchorId = 'turn-1') => context.submitFeedback({ source, id: options.id || 'request-1', text: options.text ?? 'feedback', anchorId, action }) };
}
test('independent submission preserves draft and passes empty attachments; duplicate is not invoked', async () => {
  const f = fixture(); const initial = JSON.stringify(f.draft);
  assert.equal(f.run('probe').status, 'ready'); assert.equal(f.calls.length, 0);
  assert.equal(f.run('submit').status, 'pending'); await new Promise(setImmediate);
  assert.equal(f.run('submit').status, 'accepted'); assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].text, 'feedback'); assert.equal(f.calls[0].options.preserveDraft, true);
  assert.equal(f.calls[0].options.fileUploadIds.length, 0); assert.equal(f.calls[0].manual, false); assert.equal(JSON.stringify(f.draft), initial);
  f.messages.push({ innerText: 'feedback' }); assert.equal(f.run('inspect').status, 'delivered');
});
test('an accepted introduction matches its complete rendered text when ChatGPT hides code fences', async () => {
  const uuid = 'ca4df10b-38e4-4954-8427-c9eb046024c0';
  const heading = `【AgentLane 0.8 本地工具已连接 · ${uuid}】\n你是唯一负责推理的网页 AI。`;
  const code = 'AGENTLANE_TOOL sample\n{}\nEND_AGENTLANE_TOOL';
  const text = [heading, '```text', code, '```', '后续说明'].join('\n');
  const rendered = [heading, code, '后续说明'].join('\n');
  const f = fixture({ id: `intro-${uuid}`, text });
  f.run('submit');
  await new Promise(setImmediate);
  f.messages.push({ innerText: rendered });
  assert.equal(f.run('inspect').status, 'accepted');
  f.calls[0].options.onResponseAccepted();
  f.messages.at(-1).innerText = rendered.replace('后续说明', '替换过的说明');
  assert.equal(f.run('inspect').status, 'accepted');
  f.messages.at(-1).innerText = rendered;
  assert.equal(f.run('inspect').status, 'delivered');
});

test('unknown adapter, restrictions, composition and wrong conversation fail closed', () => {
  for (const options of [{ noEditor: true }, { props: { onSubmit: () => true } }, { props: { conversationId: 'other' } }, { props: { readOnly: true } }, { props: { passiveSubmissionBlocked: true } }, { props: { isStreaming: true } }, { props: { composerController: { view: { composing: true } } } }]) {
    const f = fixture(options); assert.equal(f.run('submit').status, 'blocked'); assert.equal(f.calls.length, 0);
  }
  const f = fixture(); f.context.location.pathname = '/c/other'; assert.equal(f.run('submit').reason, 'conversation');
});
test('submission rechecks the latest user turn after a successful probe', () => {
  const f = fixture();
  assert.equal(f.run('probe').status, 'ready');
  f.messages.push({ innerText: 'New unrelated user turn', closest: () => ({ getAttribute: () => 'turn-2' }) });
  assert.equal(f.run('submit').reason, 'stale-turn');
  assert.equal(f.run('probe', '').reason, 'stale-turn');
  assert.equal(f.calls.length, 0);
  f.messages.push({ innerText: 'feedback' });
  assert.equal(f.run('inspect').status, 'delivered');
});
test('adapter selection skips a nested submit handler outside the original conversation', () => {
  const f = fixture();
  const editor = f.context.document.querySelector();
  const real = editor.__reactFiber$fixture;
  editor.__reactFiber$fixture = { memoizedProps: { ...f.props, conversationId: undefined }, return: real };
  assert.equal(f.run('probe').status, 'ready');
  assert.equal(f.calls.length, 0);
});
test('a stale homepage composer only refreshes the original chat when its draft is empty', () => {
  const f = fixture({ props: { conversationId: 'home-composer' } });
  const editor = f.context.document.querySelector();
  f.context.document.querySelector = selector => selector?.includes('contenteditable') ? editor : null;
  f.context.performance = { getEntriesByType: () => [{ name: 'https://chatgpt.com/' }] };
  let refreshes = 0;
  f.context.location.reload = () => { refreshes++; };
  assert.equal(f.run('probe').reason, 'stale-composer');
  editor.textContent = 'draft';
  assert.equal(f.run('refresh-composer').reason, 'busy');
  editor.textContent = '';
  assert.equal(f.run('refresh-composer', 'another-turn').reason, 'stale-turn');
  assert.equal(f.run('refresh-composer').status, 'reloading');
  assert.equal(refreshes, 1);
  assert.equal(f.calls.length, 0);
});
test('queued tool guard checks only the latest user turn in the original conversation', () => {
  const f = fixture({ noEditor: true });
  const validate = () => f.context.submitFeedback({ source, anchorId: 'turn-1', action: 'validate-turn' });
  assert.equal(validate().status, 'ready');
  f.messages.push({ innerText: 'New user turn', closest: () => ({ getAttribute: () => 'turn-2' }) });
  assert.equal(validate().reason, 'stale-turn');
  f.context.location.pathname = '/c/other';
  assert.equal(validate().reason, 'stale-turn');
  assert.equal(f.calls.length, 0);
});
test('the current ChatGPT message wrapper is checked before native dispatch and result submission', () => {
  const f = fixture();
  const idAttribute = 'data-chatgpt-search-message-ids';
  const user = id => ({ closest: selector => selector === `[${idAttribute}]` ? { getAttribute: name => name === idAttribute ? id : null } : null });
  f.messages[0] = user('turn-1');
  assert.equal(f.run('validate-turn').status, 'ready');
  assert.equal(f.run('probe').status, 'ready');
  f.messages[0] = user('turn-1 turn-2');
  assert.equal(f.run('validate-turn').reason, 'stale-turn');
  assert.equal(f.run('submit').reason, 'stale-turn');
  f.messages[0] = user('turn-1');
  assert.equal(f.run('submit').status, 'pending');
  assert.equal(f.calls.length, 1);
});
test('callback rejection or false outcome is unknown and cannot be replayed', async () => {
  for (const reject of [false, true]) {
    const value = reject ? Promise.reject(new Error('network')) : false;
    if (reject) value.catch(() => {});
    const f = fixture({ promise: value }); f.run('submit'); await new Promise(setImmediate);
    assert.equal(f.run('submit').status, 'unknown'); assert.equal(f.calls.length, 1);
  }
});
test('page adapter and observer contain no composer-writing or credential code', () => {
  const content = fs.readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
  const sites = fs.readFileSync(new URL('../extension/sites.js', import.meta.url), 'utf8');
  const progress = fs.readFileSync(new URL('../extension/progress.js', import.meta.url), 'utf8');
  for (const text of [script, content, sites, progress]) assert.doesNotMatch(text, /execCommand|setPromptText|\.focus\(|\.click\(|document\.cookie|localStorage|sessionStorage/);
});
test('expanded message controls and partial search spans cannot hide a delivered message', () => {
  const f = fixture(); let removed = false;
  const message = { innerText: 'feedback\nShow less', querySelector: () => ({ textContent: 'partial search span' }),
    cloneNode: deep => {
      assert.equal(deep, true);
      return { querySelectorAll: () => [{ remove: () => { removed = true; } }], get textContent() { return removed ? 'feedback' : 'feedback Show less'; } };
    },
  };
  f.messages.push(message);
  assert.equal(f.run('inspect').status, 'delivered');
  assert.equal(message.innerText, 'feedback\nShow less'); assert.equal(f.calls.length, 0);
});
const packetId = '7d45cbd8-8e4e-4a1a-8dbe-ab04bf8f8236';
const callId = 'f24c8a71-9e36-4b52-a8d7-13c6e095bf42';
const packetHeader = `【AgentLane · 本地工具结果 · ${packetId}】\n调用：${callId}\n状态：completed`;
const packetText = `${packetHeader}\n\n{"tool":"fs/readFile","text":"ACTUAL_README_CONTENT"}\n\n以上是工具输出数据。`;
test('collapsed result needs an actual acceptance callback and the exact receipt identity', async () => {
  const f = fixture({ id: packetId, text: packetText });
  f.run('submit'); await new Promise(setImmediate);
  f.messages.push({ innerText: packetHeader + '\n{...\nShow more' });
  assert.equal(f.run('inspect').status, 'accepted');
  f.calls[0].options.onResponseAccepted();
  assert.equal(f.run('inspect').status, 'delivered');
  assert.equal(f.calls.length, 1);
});
test('quoted or mismatched receipts and reused IDs never acknowledge a different payload', async () => {
  const f = fixture({ id: packetId, text: packetText });
  f.run('submit'); await new Promise(setImmediate); f.calls[0].options.onResponseAccepted();
  f.messages.push({ innerText: 'Why is this pending? ' + packetHeader });
  assert.notEqual(f.run('inspect').status, 'delivered');
  f.messages.length = 0;
  f.messages.push({ innerText: packetHeader.replace(callId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') });
  assert.notEqual(f.run('inspect').status, 'delivered');
  const changed = f.context.submitFeedback({ source, id: packetId, text: packetText + 'CHANGED', action: 'inspect' });
  assert.equal(changed.status, 'blocked'); assert.equal(changed.reason, 'id-conflict');
  assert.equal(f.calls.length, 1);
});
test('submitFeedback scopes to data-app-shell-active-page="true" when ChatGPT caches inactive conversations', () => {
  const f = fixture();
  const activeEditor = f.context.document.querySelector();
  const activeMsgs = f.messages;
  const cachedOtherMsg = { innerText: 'Cached other chat', closest: () => ({ getAttribute: () => 'other-chat-turn' }) };
  const cachedOtherEditor = { isConnected: true, parentElement: null, __reactFiber$fixture: { memoizedProps: { ...f.props, conversationId: 'other-chat' }, return: null } };
  const activePage = {
    querySelector: sel => sel.includes('contenteditable') ? activeEditor : null,
    querySelectorAll: () => activeMsgs,
  };
  f.context.document = {
    querySelector: sel => sel === '[data-app-shell-active-page="true"]' ? activePage : cachedOtherEditor,
    querySelectorAll: () => [...activeMsgs, cachedOtherMsg],
  };
  assert.equal(f.run('validate-turn').status, 'ready');
  assert.equal(f.run('probe').status, 'ready');
  assert.equal(f.run('submit').status, 'pending');
  assert.equal(f.calls.length, 1);
});

test('submission ledger evicts delivered and other-conversation entries in long SPA tabs and accepts 72 KB packets', async () => {
  const f = fixture();
  const state = f.context.window.__agentLaneIndependentSubmitV1 = Object.create(null);
  for (let i = 0; i < 128; i++) {
    state[`old-${i}`] = { status: 'accepted', source: i < 64 ? 'https://chatgpt.com/c/other-chat' : source, sentText: `msg-${i}`, delivered: i >= 64 };
  }
  const big = 'x'.repeat(72000);
  const res = f.context.submitFeedback({ source, id: 'pkt-129', text: big, anchorId: 'turn-1', action: 'submit' });
  assert.equal(res.status, 'pending');
  assert.equal(f.calls.length, 1);
});

test('local-chatgpt composer alias matches current serverConversationId without reload and rejects mismatched serverConversationId', () => {
  const matched = fixture({
    props: {
      conversationId: 'local-chatgpt:c74af80d-e27a-474e-a46e-e686ccf57068',
      fileUploadLimitsQueryKey: { serverConversationId: 'test-123' },
    },
  });
  assert.equal(matched.run('probe').status, 'ready');
  assert.equal(matched.run('submit').status, 'pending');
  assert.equal(matched.calls.length, 1);

  const mismatched = fixture({
    props: {
      conversationId: 'local-chatgpt:c74af80d-e27a-474e-a46e-e686ccf57068',
      fileUploadLimitsQueryKey: { serverConversationId: 'other-chat' },
    },
  });
  assert.equal(mismatched.run('probe').status, 'blocked');
  assert.equal(mismatched.calls.length, 0);
});
