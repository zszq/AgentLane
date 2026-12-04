import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

function fixture() {
  function element(tag) {
    const classes = new Set();
    const el = {
      tag, children: [], attrs: {}, style: {}, value: '', hidden: false, disabled: false,
      classList: {
        toggle(name, force) {
          const on = force === undefined ? !classes.has(name) : !!force;
          on ? classes.add(name) : classes.delete(name);
          el.className = [...classes].join(' ');
        },
        add(name) { classes.add(name); el.className = [...classes].join(' '); },
        remove(name) { classes.delete(name); el.className = [...classes].join(' '); },
        contains(name) { return classes.has(name); },
      },
      get className() { return [...classes].join(' '); },
      set className(val) { classes.clear(); for (const c of String(val || '').split(/\s+/).filter(Boolean)) classes.add(c); },
      append(...items) { this.children.push(...items); },
      replaceChildren() { this.children.length = 0; },
      setAttribute(name, value) { this.attrs[name] = value; },
      getAttribute(name) { return this.attrs[name]; },
      querySelector(selector) {
        const match = node => selector.startsWith('.') ? node.className?.split(/\s+/).includes(selector.slice(1)) : node.tag === selector;
        for (const child of this.children) {
          if (match(child)) return child;
          const nested = child.querySelector?.(selector);
          if (nested) return nested;
        }
        return null;
      },
      querySelectorAll(selector) {
        const out = [];
        const match = node => selector.startsWith('.') ? node.className?.split(/\s+/).includes(selector.slice(1)) : node.tag === selector;
        for (const child of this.children) {
          if (match(child)) out.push(child);
          if (child.querySelectorAll) out.push(...child.querySelectorAll(selector));
        }
        return out;
      },
      focus() { el.focused = true; },
    };
    return el;
  }
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, element(id));
    return elements.get(id);
  };
  const sent = [];
  let receive;
  const port = {
    onMessage: { addListener(fn) { receive = fn; } },
    onDisconnect: { addListener() {} },
    postMessage(message) { sent.push(message); },
  };
  vm.runInNewContext(fs.readFileSync(new URL('../extension/panel.js', import.meta.url), 'utf8'), {
    document: { getElementById: get, createElement: element },
    chrome: { runtime: { connect: () => port } },
    crypto: { randomUUID: () => 'panel-message' },
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    addEventListener() {},
  });
  return {
    get, sent,
    view(v) { receive({ type: 'view', view: v }); },
    approve(items) { receive({ type: 'view', view: { approvals: items } }); },
  };
}

const approval = {
  id: 'approval-1',
  requestId: 'request-1',
  projectRevision: 'rev-1',
  method: 'item/fileChange/requestApproval',
  params: {
    tool: 'fs/writeFile',
    cwd: 'C:/workspace/fixture',
    arguments: { path: 'target.txt' },
    source: 'https://chatgpt.com/c/example',
  },
};

const collectText = node => [node.textContent || '', ...(node.children || []).map(collectText)].filter(Boolean).join(' ');

test('file approval shows precise changed lines, line endings, and one-click identity', () => {
  const f = fixture();
  f.approve([{ ...approval, params: { ...approval.params, preview: {
    before: 'header\r\nold text\r\ntail',
    after: 'header\r\n<new text>\r\ntail\r\n',
    beforeSha256: 'a'.repeat(64),
    afterSha256: 'b'.repeat(64),
  } } }]);
  const [card] = f.get('approvals').children;
  assert.equal(card.querySelector('.title').textContent, '允许修改此本地文件？');
  const metadata = card.querySelector('dl');
  const values = metadata.children.map(x => x.textContent);
  for (const value of ['C:/workspace/fixture', 'target.txt', 'https://chatgpt.com/c/example', 'a'.repeat(64), 'b'.repeat(64), 'CRLF → CRLF']) {
    assert.ok(values.includes(value), `expected verification metadata to include ${value}`);
  }
  assert.match(collectText(card.querySelector('.diff-head')), /第 2 行起/);
  const delLines = card.querySelectorAll('.del').map(collectText);
  const addLines = card.querySelectorAll('.add').map(collectText);
  const noteLines = card.querySelectorAll('.note').map(collectText);
  assert.deepEqual(delLines, ['2 − old text', '3 − tail']);
  assert.deepEqual(noteLines, ['\\ 末行无换行']);
  assert.deepEqual(addLines, ['2 + <new text>', '3 + tail']);
  const submit = card.querySelector('.btn-submit');
  submit.onclick();
  submit.onclick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].decision, 'accept');
  assert.equal(f.sent[0].requestId, 'request-1');
  assert.equal(f.sent[0].approvalId, 'approval-1');
  assert.equal(f.sent[0].projectRevision, 'rev-1');
});

test('file approval with no reviewable preview can be declined but not accepted', () => {
  const f = fixture();
  f.approve([approval]);
  const [card] = f.get('approvals').children;
  assert.match(collectText(card.querySelector('.diff-error')), /缺少可核对的文件差异/);
  const options = card.querySelectorAll('.option');
  const acceptOpt = options.find(o => o.getAttribute('data-decision') === 'accept');
  const sessionOpt = options.find(o => o.getAttribute('data-decision') === 'accept_session');
  assert.equal(acceptOpt.classList.contains('disabled'), true);
  assert.equal(sessionOpt.classList.contains('disabled'), true);
  acceptOpt.onclick();
  sessionOpt.onclick();
  const noteInput = card.querySelector('.note-input');
  noteInput.value = '缺少差异不能写入';
  const submit = card.querySelector('.btn-submit');
  submit.onclick();
  assert.deepEqual(f.sent.map(item => item.decision), ['decline']);
  assert.equal(f.sent[0].note, '缺少差异不能写入');
});

test('panel displays current project directory and forwards pickProject / setProject actions', () => {
  const f2 = fixture();
  const project = { name: 'Study_Note', path: 'C:\\Users\\demo\\Desktop\\Study_Note', maxMode: 'read-only' };
  f2.view({ enabled: true, activeSite: 'chatgpt', busy: false, canChangeProject: true, project, approvals: [] });
  assert.equal(f2.get('project-name').textContent, 'Study_Note');
  assert.equal(f2.get('project-path').textContent, project.path);
  assert.equal(f2.get('project-mode').textContent, '只读');
  assert.equal(f2.get('status-text').textContent, 'ChatGPT · 已连接');
  assert.equal(f2.get('lane-state-chatgpt').textContent, '可用');
  assert.equal(f2.get('pick-project').disabled, false);

  f2.get('pick-project').onclick();
  assert.equal(f2.sent.at(-1).action, 'pickProject');

  f2.get('project-editor').hidden = true;
  f2.get('edit-project').onclick();
  assert.equal(f2.get('project-input').value, project.path);
  f2.get('project-input').value = 'D:\\Books';
  f2.get('save-project').onclick();
  assert.equal(f2.sent.at(-1).action, 'setProject');
  assert.equal(f2.sent.at(-1).path, 'D:\\Books');

  f2.view({ enabled: false, busy: false, canChangeProject: false, unknownRecoveryAvailable: true, project, approvals: [] });
  assert.equal(f2.get('acknowledge-unknown').hidden, false);
  f2.get('acknowledge-unknown').onclick();
  assert.equal(f2.sent.at(-1).action, 'acknowledgeUnknown');
});

test('sidebar approval options use roving tabindex and arrow keys to choose accept_session cleanly', () => {
  const f = fixture();
  f.approve([{
    id: 'cmd-1', requestId: 'req-cmd-1', projectRevision: 'rev-1',
    method: 'item/commandExecution/requestApproval',
    params: { tool: 'command/exec', cwd: 'C:/repo', arguments: { command: ['git', 'status'] }, source: 'https://chatgpt.com/c/example', sessionScope: '命令 git' },
  }]);
  const [card] = f.get('approvals').children;
  const options = card.querySelectorAll('.option');
  const noteInput = card.querySelector('.note-input');
  assert.equal(options.length, 3);
  assert.deepEqual(options.map(o => o.tabIndex), [0, -1, -1]);
  assert.equal(noteInput.tabIndex, -1, 'decline note stays out of Tab order until decline is selected');

  options[0].onkeydown({ key: 'ArrowDown', target: options[0], preventDefault() {} });
  assert.deepEqual(options.map(o => o.tabIndex), [-1, 0, -1]);
  assert.equal(options[1].getAttribute('aria-checked'), 'true');
  assert.equal(options[1].focused, true);
  assert.equal(noteInput.tabIndex, -1);

  options[1].onkeydown({ key: 'ArrowDown', target: options[1], preventDefault() {} });
  assert.deepEqual(options.map(o => o.tabIndex), [-1, -1, 0]);
  assert.equal(noteInput.tabIndex, 0);

  options[2].onkeydown({ key: 'ArrowUp', target: options[2], preventDefault() {} });
  assert.deepEqual(options.map(o => o.tabIndex), [-1, 0, -1]);
  assert.equal(noteInput.tabIndex, -1);

  card.querySelector('.btn-submit').onclick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].decision, 'accept_session');
});

test('switching active tab keeps pending approval status attributed to the originating site', () => {
  const f = fixture();
  const cmdApproval = {
    id: 'cmd-cross', requestId: 'req-cross', projectRevision: 'rev-1',
    method: 'item/commandExecution/requestApproval',
    params: { tool: 'command/exec', cwd: 'C:/repo', arguments: { command: ['git', 'status'] }, source: 'https://chatgpt.com/c/example' },
  };
  f.view({
    enabled: true, activeSite: 'gemini', jobSite: 'chatgpt', approvalSite: 'chatgpt', busy: true,
    approvals: [cmdApproval],
  });
  assert.equal(f.get('lane-cur-gemini').hidden, false, 'active tab badge tracks currently viewed Gemini tab');
  assert.equal(f.get('lane-cur-chatgpt').hidden, true);
  assert.equal(f.get('status-text').textContent, 'ChatGPT · 待审批');
  assert.equal(f.get('lane-state-chatgpt').textContent, '待审批');
  assert.equal(f.get('lane-state-gemini').textContent, '可用');
});

test('panel shows connected hostRoot and flags host/extension version drift', () => {
  const f = fixture();
  f.view({ enabled: true, hostRoot: 'C:\\AgentLane-0.8.0', hostVersion: '0.8.0-alpha.8', extensionVersion: '0.8.0-alpha.8', approvals: [] });
  assert.equal(f.get('host-meta').hidden, false);
  assert.equal(f.get('host-meta').classList.contains('drift'), false);
  assert.match(f.get('host-meta').textContent, /C:\\AgentLane-0\.8\.0/);

  f.view({ enabled: true, hostRoot: 'C:\\old-copy', hostVersion: '0.8.0-alpha.7', extensionVersion: '0.8.0-alpha.8', approvals: [] });
  assert.equal(f.get('host-meta').classList.contains('drift'), true);
  assert.match(f.get('host-meta').textContent, /宿主版本不匹配/);
  assert.match(f.get('host-meta').textContent, /C:\\old-copy/);
});
