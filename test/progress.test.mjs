import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const taskId = '12345678-1234-4234-9234-123456789abc';
class Element {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.attributes = {}; this.open = false; this.value = ''; this.listeners = {};
    this.style = { priorities: {}, setProperty(name, value, priority = '') { this[name] = value; this.priorities[name] = priority; }, getPropertyValue(name) { return this[name] || ''; }, getPropertyPriority(name) { return this.priorities[name] || ''; }, removeProperty(name) { delete this[name]; delete this.priorities[name]; } };
  }
  set textContent(value) { this.value = String(value ?? ''); this.children = []; }
  get textContent() { return this.value + this.children.map(child => child.textContent).join('\n'); }
  get isConnected() { return !!this.root || !!this.parentElement?.isConnected; }
  get previousElementSibling() { return this.parentElement?.children[this.parentElement.children.indexOf(this) - 1]; }
  setAttribute(key, value) { this.attributes[key] = value; }
  getAttribute(key) { return this.attributes[key] ?? null; }
  removeAttribute(key) { delete this.attributes[key]; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  append(...children) { for (const child of children) { child.remove(); child.parentElement = this; this.children.push(child); } }
  replaceChildren() { for (const child of [...this.children]) child.remove(); this.value = ''; }
  remove() { if (this.parentElement) { const items = this.parentElement.children; items.splice(items.indexOf(this), 1); this.parentElement = null; } }
  closest(selector) { return this.attributes[selector.slice(1, -1)] || selector.includes(`"${this.attributes['data-message-author-role']}"`) ? this : null; }
  insertAdjacentElement(where, node) {
    assert.ok(where === 'afterend' || where === 'beforebegin');
    node.remove(); const parent = this.parentElement;
    parent.children.splice(parent.children.indexOf(this) + (where === 'afterend' ? 1 : 0), 0, node); node.parentElement = parent;
  }
}
function walk(node, pred, out = []) {
  for (const child of node.children || []) {
    if (pred(child)) out.push(child);
    walk(child, pred, out);
  }
  return out;
}
function fixture() {
  const page = new Element('article'); page.root = true;
  const reply = new Element('div'); reply.innerText = `AGENTLANE_TOOL ${taskId}`; reply.textContent = reply.innerText;
  reply.setAttribute('data-message-author-role', 'assistant'); page.append(reply);
  const replies = [reply];
  const users = [];
  const context = { document: { createElement: tag => new Element(tag), querySelectorAll: selector => selector.startsWith('[data-user-message-bubble]') || selector.startsWith('[data-message-author-role="user"]') ? users : replies } };
  const script = fs.readFileSync(new URL('../extension/progress.js', import.meta.url), 'utf8');
  vm.runInNewContext(fs.readFileSync(new URL('../extension/sites.js', import.meta.url), 'utf8'), context);
  vm.runInNewContext(fs.readFileSync(new URL('../extension/protocol.js', import.meta.url), 'utf8'), context);
  vm.runInNewContext(script, context);
  return { page, reply, context, render: (records, connectionId, status) => context.AgentLaneProgress.render(records, connectionId, status),
    activities: () => page.children.filter(n => n.attributes['data-agentlane-activity']),
    cards: () => walk(page, n => n.attributes['data-agentlane-progress']),
    addUser(text) { const node = new Element('div'); node.innerText = text; node.textContent = text; node.setAttribute('data-message-author-role', 'user'); users.push(node); page.append(node); return node; },
    addAssistantTool(id, commentary = '') {
      const node = new Element('div');
      node.setAttribute('data-message-author-role', 'assistant');
      const callText = `AGENTLANE_TOOL ${id}\n{"tool":"fs/readFile","arguments":{"path":"README.md"}}\nEND_AGENTLANE_TOOL`;
      const codeBlock = new Element('pre');
      codeBlock.textContent = callText;
      codeBlock.querySelector = sel => sel === 'code' ? { textContent: callText } : null;
      node.innerText = commentary ? `${commentary}\n${callText}` : callText;
      node.textContent = node.innerText;
      node.querySelector = sel => sel === 'pre' ? codeBlock : null;
      node.querySelectorAll = sel => sel === 'pre' ? [codeBlock] : [];
      replies.push(node); page.append(node);
      return { node, codeBlock };
    },
    packetControls: () => page.children.filter(n => n.attributes['data-agentlane-packet']),
  };
}
const record = (status = 'running') => ({ taskId, tool: 'fs/readFile', arguments: { path: 'README.md' }, status, transitions: [{ status, at: 1000 }], result: '', error: '' });

test('tool records mount beside the assistant call, update live, and preserve expanded state', () => {
  const f = fixture(); f.render([record()]);
  const activity = f.activities()[0];
  const card = f.cards()[0];
  assert.equal(activity.previousElementSibling, f.reply);
  assert.equal(card.tagName, 'details'); assert.equal(f.page.children[0], f.reply);
  assert.match(card.textContent, /读取文件.*README\.md.*正在执行/s);
  assert.match(card.textContent, /尚未返回输出/); assert.doesNotMatch(activity.textContent, /已完成/);
  card.open = true;
  f.render([{ ...record('waiting_for_approval'), transitions: [{ status: 'running', at: 1000 }, { status: 'waiting_for_approval', at: 2000 }] }]);
  assert.equal(f.cards()[0], card); assert.equal(card.open, true); assert.match(card.textContent, /等待用户授权/);
  f.render([{ ...record('completed'), result: 'ACTUAL_README_CONTENT' }]);
  assert.match(activity.textContent, /AgentLane 本地操作 · 已完成/);
  assert.match(card.textContent, /等待回传/); assert.match(card.textContent, /ACTUAL_README_CONTENT/);
  f.render([{ ...record('completed'), result: 'ACTUAL_README_CONTENT', delivery: 'delivered' }]);
  assert.match(card.textContent, /已回传/);
  f.render([{ ...record('completed'), tool: 'fs/readDirectory', arguments: { path: '.' }, result: JSON.stringify({ entries: [{ fileName: 'notes.pdf', isDirectory: false }, { fileName: 'sub', isDirectory: true }] }), delivery: 'delivered' }]);
  assert.match(card.textContent, /notes\.pdf\nsub\//);
  assert.equal(f.reply.textContent, `AGENTLANE_TOOL ${taskId}`);
});
test('incomplete requests show not executed; errors and results remain inert text', () => {
  const f = fixture();
  f.render([{ ...record('not_executed'), error: '缺少 JSON 和结束标记' }]);
  assert.match(f.cards()[0].textContent, /未执行：调用不完整/);
  f.render([{ ...record('failed'), error: 'Permission denied', result: '<img src=x onerror="BAD()"><script>BAD()</script>' }]);
  const card = f.cards()[0];
  assert.match(card.textContent, /执行失败/); assert.match(card.textContent, /Permission denied/);
  assert.match(card.textContent, /<script>BAD\(\)<\/script>/);
  const tags = node => [node.tagName, ...node.children.flatMap(tags)];
  assert.ok(!tags(card).some(tag => tag === 'script' || tag === 'img'));
  f.render([]); assert.equal(f.cards().length, 0); assert.equal(f.page.children[0], f.reply);
});
test('missing call anchors never place records in an unrelated part of the page', () => {
  const f = fixture(); f.reply.innerText = `Unrelated response quoting AGENTLANE_TOOL ${taskId}`;
  f.render([record()]); assert.equal(f.cards().length, 0);
});
const connectionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const requestId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const resultPacket = `【AgentLane · 本地工具结果 · ${requestId}】\n调用：${taskId}\n状态：completed\n\nACTUAL_RESULT`;
test('owned auxiliary packets collapse to one line and reveal the original message reversibly', () => {
  const f = fixture();
  const introText = `【AgentLane 0.5 本地工具已连接 · ${connectionId}】\n你是唯一负责推理的网页 AI。FULL_PROTOCOL`;
  const intro = f.addUser(introText), result = f.addUser(resultPacket);
  intro.setAttribute('id', 'original-intro-id');
  intro.style.setProperty('display', 'flex', 'important');
  f.render([{ ...record('completed'), requestId }], connectionId);
  assert.equal(f.packetControls().length, 2);
  assert.equal(intro.style.getPropertyValue('display'), 'none'); assert.equal(result.style.getPropertyValue('display'), 'none');
  assert.equal(intro.textContent, introText); assert.equal(result.textContent, resultPacket);
  const button = f.packetControls().find(n => n.getAttribute('data-agentlane-packet') === connectionId).children[0];
  assert.equal(button.getAttribute('aria-expanded'), 'false'); assert.ok(button.getAttribute('aria-controls'));
  button.listeners.click();
  assert.equal(intro.style.getPropertyValue('display'), 'flex'); assert.equal(button.getAttribute('aria-expanded'), 'true');
  f.render([{ ...record('completed'), requestId }], connectionId);
  assert.equal(intro.style.getPropertyValue('display'), 'flex');
  f.context.AgentLaneProgress.clear();
  assert.equal(f.packetControls().length, 0); assert.equal(intro.style.getPropertyValue('display'), 'flex');
  assert.equal(intro.style.getPropertyPriority('display'), 'important'); assert.equal(result.style.getPropertyValue('display'), '');
  assert.equal(intro.getAttribute('id'), 'original-intro-id'); assert.equal(result.getAttribute('id'), null);
});
test('ordinary messages, quoted packets, and unrelated packet IDs remain visible', () => {
  const f = fixture(); const normal = f.addUser('Please explain this: ' + resultPacket);
  const unrelated = f.addUser(resultPacket.replace(taskId, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'));
  f.render([{ ...record('completed'), requestId }], connectionId);
  assert.equal(f.packetControls().length, 0); assert.equal(normal.style.getPropertyValue('display'), ''); assert.equal(unrelated.style.getPropertyValue('display'), '');
});
test('task notice updates beside its user-turn anchor and clears when the anchor is absent', () => {
  const f = fixture(), user = f.addUser('用 AgentLane 检查项目');
  user.setAttribute('data-chatgpt-search-message-ids', 'task-anchor');
  f.render([], connectionId, { anchorId: 'task-anchor', notice: '等待网页 AI' });
  const status = f.page.children.find(node => node.getAttribute('role') === 'status');
  assert.equal(status.previousElementSibling, user);
  assert.match(status.textContent, /等待网页 AI/);
  f.render([], connectionId, { anchorId: 'task-anchor', notice: '已暂停' });
  assert.match(status.textContent, /已暂停/);
  f.render([], connectionId, { anchorId: 'another-thread', notice: '已暂停' });
  assert.equal(status.isConnected, false);
});
test('collapsed originals remain observable for receipt confirmation without sending', () => {
  const f = fixture(); f.addUser(resultPacket);
  f.render([{ ...record('completed'), requestId }], connectionId);
  assert.equal(f.packetControls().length, 1);
  f.context.window = {}; f.context.location = { origin: 'https://chatgpt.com', pathname: '/c/test-123' };
  vm.runInNewContext(fs.readFileSync(new URL('../extension/submit-feedback.js', import.meta.url), 'utf8').replace('export function', 'function'), f.context);
  const receipt = f.context.submitFeedback({ source: 'https://chatgpt.com/c/test-123', id: requestId, text: resultPacket, action: 'inspect' });
  assert.equal(receipt.status, 'delivered');
});

test('Gemini progress cards mount after model-response and folding hides only user-query', async () => {
  const scroller = new Element('infinite-scroller'); scroller.root = true;
  const turn = new Element('div'); turn.id = '1d058371bd3b615d'; turn.setAttribute('class', 'conversation-container');
  scroller.append(turn);
  const userQuery = new Element('user-query');
  const queryContent = new Element('div');
  const line = new Element('p'); line.innerText = resultPacket; line.textContent = resultPacket;
  queryContent.append(line);
  queryContent.querySelectorAll = sel => sel === '.query-text-line' ? [line] : [];
  queryContent.closest = sel => sel === 'user-query' ? userQuery : sel === '.conversation-container[id]' ? turn : null;
  userQuery.append(queryContent);
  const modelResponse = new Element('model-response');
  const panel = new Element('div');
  const callText = `AGENTLANE_TOOL ${taskId}\n{"tool":"mcp/call","arguments":{"server":"browser-use","tool":"browser_list_tabs","arguments":{"browser":"chrome"}}}\nEND_AGENTLANE_TOOL`;
  const commentary = '已找到可用 MCP 工具，下面检查指定测试页是否打开。';
  const codeBlock = new Element('code-block');
  codeBlock.textContent = 'Plaintext\n' + callText;
  codeBlock.querySelector = sel => sel === 'pre code' ? { textContent: callText } : null;
  panel.innerText = commentary + '\nPlaintext\n' + callText;
  panel.textContent = commentary + '\n' + codeBlock.textContent;
  panel.querySelector = sel => sel === 'code-block' ? codeBlock : null;
  panel.querySelectorAll = sel => sel === 'code-block' ? [codeBlock] : [];
  panel.closest = sel => sel === 'model-response' ? modelResponse : null;
  modelResponse.append(panel);
  turn.append(userQuery, modelResponse);
  const context = {
    URL,
    location: { href: 'https://gemini.google.com/app/12e8c8a5f63a26ea', origin: 'https://gemini.google.com', pathname: '/app/12e8c8a5f63a26ea' },
    window: {},
    document: {
      createElement: tag => new Element(tag),
      querySelectorAll: selector => selector.includes('user-query') ? [queryContent] : selector.includes('model-response') ? [panel] : [],
    },
  };
  vm.runInNewContext(fs.readFileSync(new URL('../extension/sites.js', import.meta.url), 'utf8'), context);
  vm.runInNewContext(fs.readFileSync(new URL('../extension/protocol.js', import.meta.url), 'utf8'), context);
  vm.runInNewContext(fs.readFileSync(new URL('../extension/progress.js', import.meta.url), 'utf8'), context);

  context.AgentLaneProgress.render([{
    taskId, requestId, tool: 'mcp/call',
    arguments: { server: 'browser-use', tool: 'browser_list_tabs', arguments: { browser: 'chrome' } },
    status: 'completed', delivery: 'delivered', result: '{"found":true}', error: '',
    transitions: [{ status: 'received', at: 1000 }, { status: 'completed', at: 1450 }],
  }], connectionId, { anchorId: '1d058371bd3b615d', notice: '已完成 · 已工作 2 秒' });

  const control = turn.children.find(n => n.attributes['data-agentlane-packet'] === requestId);
  assert.ok(control, 'owned Gemini packet is folded');
  assert.match(control.style.cssText, /text-align:left/);
  assert.equal(userQuery.style.getPropertyValue('display'), 'none');
  assert.equal(modelResponse.style.getPropertyValue('display'), '', 'sibling model-response remains visible');
  assert.equal(codeBlock.style.getPropertyValue('display'), 'none', 'raw Plaintext code-block is hidden while commentary stays visible');
  const activity = turn.children.find(n => n.attributes['data-agentlane-activity'] === taskId);
  assert.ok(activity, 'activity group matches Gemini commentary + trailing code-block');
  assert.equal(activity.previousElementSibling, modelResponse);
  const card = walk(activity, n => n.attributes['data-agentlane-progress'] === taskId)[0];
  assert.ok(card, 'step details sits inside Gemini activity group');
  assert.match(activity.textContent, /AgentLane 本地操作 · 已完成/);
  assert.match(card.textContent, /调用本地 MCP.*browser-use\/browser_list_tabs.*已回传.*450ms/s);

  vm.runInNewContext(fs.readFileSync(new URL('../extension/gemini-feedback.js', import.meta.url), 'utf8').replace('export async function', 'async function'), context);
  const inspected = await context.submitGeminiFeedback({
    source: 'https://gemini.google.com/app/12e8c8a5f63a26ea', id: requestId, text: resultPacket, anchorId: '1d058371bd3b615d', action: 'inspect',
  });
  assert.equal(inspected.status, 'delivered');

  context.AgentLaneProgress.clear();
  assert.equal(codeBlock.style.getPropertyValue('display'), '', 'clear restores hidden code-block reversibly');
});

test('consecutive pure-tool turns merge into one activity group with segmented bar and restore reversibly', () => {
  const f = fixture();
  const id2 = '22345678-1234-4234-9234-123456789abc';
  const id3 = '32345678-1234-4234-9234-123456789abc';
  const id4 = '42345678-1234-4234-9234-123456789abc';
  const req1 = '11111111-1111-4111-8111-111111111111';
  const req2 = '22222222-2222-4222-8222-222222222222';
  const req3 = '33333333-3333-4333-8333-333333333333';
  const req4 = '44444444-4444-4444-8444-444444444444';
  const pkt = (req, tid) => `【AgentLane · 本地工具结果 · ${req}】\n调用：${tid}\n状态：completed\n\nOK`;

  f.addUser(pkt(req1, taskId));
  const turn2 = f.addAssistantTool(id2, '本地能力查询成功，接下来读取 README。');
  f.addUser(pkt(req2, id2));
  const turn3 = f.addAssistantTool(id3);
  const userPkt3 = f.addUser(pkt(req3, id3));
  userPkt3.setAttribute('data-chatgpt-search-message-ids', 'turn-pkt-3');
  // An ordinary user message starts a separate burst / activity group.
  f.addUser('顺便再查一下另一个目录');
  const turn4 = f.addAssistantTool(id4);

  // Pass records intentionally out of DOM order to verify sorting by real conversation order.
  f.render([
    { taskId: id3, requestId: req3, tool: 'command/exec', arguments: { command: ['git', 'status', '--short'] }, status: 'completed', delivery: 'delivered', result: '{"stdout":"M a.txt","exitCode":0}', error: '', transitions: [{ status: 'received', at: 3000 }, { status: 'completed', at: 4200 }] },
    { taskId, requestId: req1, tool: 'fs/readDirectory', arguments: { path: 'relay-test' }, status: 'completed', delivery: 'delivered', result: '{"entries":[]}', error: '', transitions: [{ status: 'received', at: 1000 }, { status: 'completed', at: 1300 }] },
    { taskId: id4, requestId: req4, tool: 'fs/readDirectory', arguments: { path: 'other' }, status: 'running', delivery: '', result: '', error: '', transitions: [{ status: 'running', at: 5000 }] },
    { taskId: id2, requestId: req2, tool: 'fs/readFile', arguments: { path: 'README.md' }, status: 'completed', delivery: 'delivered', result: '{"text":"hi"}', error: '', transitions: [{ status: 'received', at: 2000 }, { status: 'completed', at: 2400 }] },
  ], connectionId);

  const acts = f.activities();
  assert.equal(acts.length, 2, 'three consecutive pure-tool steps merge into group 1; ordinary user turn splits group 2');
  assert.equal(acts[0].getAttribute('data-agentlane-activity'), taskId, 'group anchors to first DOM turn even if records arrive unsorted');
  assert.deepEqual(walk(acts[0], n => n.attributes['data-agentlane-progress']).map(n => n.getAttribute('data-agentlane-progress')), [taskId, id2, id3]);
  assert.match(acts[0].textContent, /AgentLane 本地操作 · 已完成/);
  assert.match(acts[0].textContent, /3 步 · 3 已回传 · 总耗时 1\.9s/);
  assert.equal(walk(acts[0], n => n.tagName === 'i').length, 3, 'segmented composition bar has 3 segments');
  assert.equal(walk(acts[0], n => n.attributes['data-agentlane-progress']).length, 3);
  assert.match(acts[0].textContent, /本地能力查询成功，接下来读取 README/, 'intermediate AI narration is preserved in merged step drawer');
  assert.equal(turn2.node.style.getPropertyValue('display'), 'none', 'merged tool turn 2 is collapsed');
  assert.equal(turn3.node.style.getPropertyValue('display'), 'none', 'merged pure-tool turn 3 is collapsed');
  assert.equal(turn4.node.style.getPropertyValue('display'), '', 'new group head turn 4 remains visible');
  const pkt1 = f.packetControls().find(n => n.getAttribute('data-agentlane-packet') === req1);
  const pkt2 = f.packetControls().find(n => n.getAttribute('data-agentlane-packet') === req2);
  const pkt3 = f.packetControls().find(n => n.getAttribute('data-agentlane-packet') === req3);
  assert.equal(pkt1.previousElementSibling, acts[0], 'group result packets mount directly after the activity card');
  assert.equal(pkt2.previousElementSibling, pkt1);
  assert.equal(pkt3.previousElementSibling, pkt2);
  assert.equal(pkt1.hidden, true, 'earlier step packet is superseded');
  assert.equal(pkt2.hidden, true, 'earlier step packet is superseded');
  assert.equal(pkt3.hidden, false, 'latest step packet stays visible while no completion notice');

  // Once the final completion notice arrives for this burst, it replaces the latest packet line.
  f.render([
    { taskId, requestId: req1, tool: 'fs/readDirectory', arguments: { path: 'relay-test' }, status: 'completed', delivery: 'delivered', result: '{"entries":[]}', error: '', transitions: [{ status: 'received', at: 1000 }, { status: 'completed', at: 1300 }] },
    { taskId: id2, requestId: req2, tool: 'fs/readFile', arguments: { path: 'README.md' }, status: 'completed', delivery: 'delivered', result: '{"text":"hi"}', error: '', transitions: [{ status: 'received', at: 2000 }, { status: 'completed', at: 2400 }] },
    { taskId: id3, requestId: req3, tool: 'command/exec', arguments: { command: ['git', 'status', '--short'] }, status: 'completed', delivery: 'delivered', result: '{"stdout":"M a.txt","exitCode":0}', error: '', transitions: [{ status: 'received', at: 3000 }, { status: 'completed', at: 4200 }] },
    { taskId: id4, requestId: req4, tool: 'fs/readDirectory', arguments: { path: 'other' }, status: 'running', delivery: '', result: '', error: '', transitions: [{ status: 'running', at: 5000 }] },
  ], connectionId, { anchorId: 'turn-pkt-3', notice: '已完成 · 已工作 37 秒' });
  assert.equal(pkt1.hidden, true);
  assert.equal(pkt2.hidden, true);
  assert.equal(pkt3.hidden, true, 'completion notice supersedes the last result packet line');
  const finalNotice = f.page.children.find(n => n.getAttribute('data-agentlane-notice') === '1');
  assert.ok(finalNotice && finalNotice.previousElementSibling === pkt3);
  assert.match(finalNotice.textContent, /已完成 · 已工作 37 秒/);

  f.context.AgentLaneProgress.clear();
  assert.equal(turn2.node.style.getPropertyValue('display'), '', 'clear restores collapsed turn 2');
  assert.equal(turn3.node.style.getPropertyValue('display'), '', 'clear restores collapsed turn 3');
});

test('Gemini multi-step burst hides empty merged turn containers reversibly and tightens gap to visible notice/packet', () => {
  const id2 = '22345678-1234-4234-9234-123456789abc';
  const id3 = '32345678-1234-4234-9234-123456789abc';
  const req1 = '11111111-1111-4111-8111-111111111111';
  const req2 = '22222222-2222-4222-8222-222222222222';
  const req3 = '33333333-3333-4333-8333-333333333333';
  const pkt = (req, tid) => `【AgentLane · 本地工具结果 · ${req}】\n调用：${tid}\n状态：completed\n\nOK`;

  const scroller = new Element('infinite-scroller'); scroller.root = true;
  const queryContents = [];
  const panels = [];
  let turnTop = 100;
  function makeTurn(turnId, userText, toolId = null, responseText = '最终总结') {
    const turn = new Element('div');
    turn.id = turnId;
    turn.setAttribute('class', 'conversation-container');
    turn.matches = sel => sel === '.conversation-container';
    Object.defineProperty(turn, 'nextElementSibling', {
      get() { const siblings = this.parentElement?.children || []; return siblings[siblings.indexOf(this) + 1] || null; },
    });
    turn.querySelectorAll = sel => walk(turn, n => n.tagName === sel);
    turn.querySelector = sel => {
      if (sel.includes('[data-agentlane-packet]:not([hidden])')) {
        return walk(turn, n => (n.attributes['data-agentlane-packet'] || n.attributes['data-agentlane-notice']) && !n.hidden)[0] || null;
      }
      return null;
    };
    const uq = new Element('user-query');
    const qc = new Element('div');
    const line = new Element('p'); line.innerText = userText; line.textContent = userText;
    qc.append(line);
    qc.querySelectorAll = sel => sel === '.query-text-line' ? [line] : [];
    qc.closest = sel => sel === 'user-query' ? uq : (sel === '.conversation-container[id]' || sel === '.conversation-container') ? turn : null;
    uq.append(qc);
    queryContents.push(qc);

    const mr = new Element('model-response');
    mr.closest = sel => sel === '.conversation-container' ? turn : null;
    const panel = new Element('div');
    if (toolId) {
      const callText = `AGENTLANE_TOOL ${toolId}\n{"tool":"fs/readDirectory","arguments":{"path":"."}}\nEND_AGENTLANE_TOOL`;
      const cb = new Element('code-block');
      cb.textContent = callText;
      cb.querySelector = sel => sel === 'pre code' ? { textContent: callText } : null;
      panel.innerText = callText; panel.textContent = callText;
      panel.querySelector = sel => sel === 'code-block' ? cb : null;
      panel.querySelectorAll = sel => sel === 'code-block' ? [cb] : [];
    } else {
      panel.innerText = responseText; panel.textContent = responseText;
      panel.querySelector = () => null; panel.querySelectorAll = () => [];
    }
    panel.closest = sel => sel === 'model-response' ? mr : null;
    mr.append(panel);
    panels.push(panel);
    turn.append(uq, mr);
    scroller.append(turn);
    const y = turnTop; turnTop += 100;
    return { turn, uq, qc, mr, panel, y };
  }

  const t1 = makeTurn('1111111111111111', '列出目录', taskId);
  const t2 = makeTurn('2222222222222222', pkt(req1, taskId), id2);
  const t3 = makeTurn('3333333333333333', pkt(req2, id2), id3);
  const t4 = makeTurn('4444444444444444', pkt(req3, id3), null, '当前授权目录共有 1 个文件');

  const createEl = tag => {
    const el = new Element(tag);
    el.closest = sel => sel === '.conversation-container' ? [t1, t2, t3, t4].find(t => t.turn.children.includes(el))?.turn || null : null;
    el.getBoundingClientRect = () => {
      const owner = [t1, t2, t3, t4].find(t => t.turn.children.includes(el));
      if (el.attributes['data-agentlane-activity']) return { top: 100, bottom: 200, width: 700, height: 100 };
      if (el.hidden) return { top: 0, bottom: 0, width: 0, height: 0 };
      const margin = parseFloat(owner?.turn.style.getPropertyValue('margin-top') || '0') || 0;
      return { top: 248 + margin, bottom: 268 + margin, width: 700, height: 20 };
    };
    return el;
  };
  const context = {
    URL,
    location: { href: 'https://gemini.google.com/app/36abe77e794f39a4', origin: 'https://gemini.google.com', pathname: '/app/36abe77e794f39a4' },
    window: {},
    document: {
      createElement: createEl,
      querySelectorAll: sel => sel.includes('user-query') ? queryContents : sel.includes('model-response') ? panels : [],
    },
  };
  vm.runInNewContext(fs.readFileSync(new URL('../extension/sites.js', import.meta.url), 'utf8'), context);
  vm.runInNewContext(fs.readFileSync(new URL('../extension/protocol.js', import.meta.url), 'utf8'), context);
  vm.runInNewContext(fs.readFileSync(new URL('../extension/progress.js', import.meta.url), 'utf8'), context);

  // Phase 1: Step 1 delivered (req1 visible in Turn 2), Step 2 running -> Turn 2 shell stays visible so req1 stays visible.
  const r1 = { taskId, requestId: req1, tool: 'capabilities/list', arguments: {}, status: 'completed', delivery: 'delivered', result: '{}', error: '', transitions: [{ status: 'received', at: 1000 }, { status: 'completed', at: 1500 }] };
  const r2Running = { taskId: id2, tool: 'fs/readDirectory', arguments: { path: '.' }, status: 'running', delivery: '', result: '', error: '', transitions: [{ status: 'running', at: 1600 }] };
  context.AgentLaneProgress.render([r1, r2Running], connectionId);
  assert.equal(t2.mr.style.getPropertyValue('display'), 'none', 'merged model-response in Turn 2 is hidden');
  assert.equal(t2.turn.style.getPropertyValue('display'), '', 'Turn 2 container stays visible while its packet is active');
  assert.equal(t2.turn.style.getPropertyValue('margin-top'), '-44px', 'gap tightened to visible packet in Turn 2');

  // Phase 2: All 3 steps delivered + completion notice in Turn 4 -> Turn 2 and Turn 3 shells hide, Turn 4 tightens against notice.
  const r2 = { taskId: id2, requestId: req2, tool: 'fs/readDirectory', arguments: {}, status: 'failed', delivery: 'delivered', result: '', error: 'missing path', transitions: [{ status: 'received', at: 1600 }, { status: 'failed', at: 1750 }] };
  const r3 = { taskId: id3, requestId: req3, tool: 'fs/readDirectory', arguments: { path: '.' }, status: 'completed', delivery: 'delivered', result: '{"entries":[]}', error: '', transitions: [{ status: 'received', at: 1800 }, { status: 'completed', at: 2020 }] };
  context.AgentLaneProgress.render([r1, r2, r3], connectionId, { anchorId: '4444444444444444', notice: '已完成 · 已工作 2 分 24 秒' });
  assert.equal(t2.turn.style.getPropertyValue('display'), 'none', 'empty merged Turn 2 container is hidden');
  assert.equal(t3.turn.style.getPropertyValue('display'), 'none', 'empty merged Turn 3 container is hidden');
  assert.equal(t2.turn.style.getPropertyValue('margin-top'), '', 'previous margin-top adjustment on hidden Turn 2 is restored');
  assert.equal(t4.turn.style.getPropertyValue('display'), '', 'final answer Turn 4 stays visible');
  assert.equal(t4.turn.style.getPropertyValue('margin-top'), '-44px', 'Turn 4 gap tightened directly against visible completion notice');

  // Phase 3: clear() reversibly restores all containers and margins.
  context.AgentLaneProgress.clear();
  assert.equal(t2.turn.style.getPropertyValue('display'), '');
  assert.equal(t3.turn.style.getPropertyValue('display'), '');
  assert.equal(t4.turn.style.getPropertyValue('margin-top'), '');
});
