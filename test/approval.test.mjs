import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

function fixture() {
  function element(tag) {
    const classes = new Set();
    const el = {
      tag, children: [], attrs: {}, style: {}, value: '', disabled: false, hidden: false,
      classList: {
        toggle(name, force) { force ? classes.add(name) : classes.delete(name); el.className = [...classes].join(' '); },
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
      focus() { el.focused = true; },
    };
    return el;
  }
  const root = element('main');
  const sent = [], messages = [], resized = [], docEvents = {}, winEvents = [], rafs = [];
  let receive;
  const port = {
    onMessage: { addListener(fn) { receive = fn; } },
    onDisconnect: { addListener() {} },
    postMessage(message) {
      sent.push(message);
      if (message.action === 'approve') queueMicrotask(() => receive({ id: message.id, ok: true, result: { approvals: [] } }));
    },
  };
  const docEl = { scrollHeight: 284, dataset: {} };
  const parentWin = { postMessage(data) { resized.push(data); } };
  vm.runInNewContext(fs.readFileSync(new URL('../extension/approval.js', import.meta.url), 'utf8'), {
    document: {
      documentElement: docEl,
      getElementById: id => id === 'root' ? root : null,
      createElement: element,
      createElementNS: (_ns, tag) => element(tag),
      addEventListener: (name, fn) => { docEvents[name] = fn; },
    },
    window: { parent: parentWin, matchMedia: () => ({ matches: false }) },
    addEventListener: (name, fn) => { winEvents[name] = fn; },
    chrome: {
      runtime: {
        connect: ({ name }) => { assert.equal(name, 'agentlane-approval'); return port; },
        sendMessage: async msg => { messages.push(msg); return { ok: true }; },
      },
    },
    crypto: { randomUUID: () => 'approval-msg' },
    requestAnimationFrame: fn => { rafs.push(fn); return rafs.length; },
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
  });
  return {
    root, sent, messages, resized, docEl, docEvents, winEvents, rafs,
    show(items, error = '') { receive({ type: 'view', view: { approvals: items, error } }); },
  };
}

test('inline approval card renders command, selects session allow, and submits decline guidance note', () => {
  const f = fixture();
  f.show([{
    id: 'appr-1', requestId: 'req-1', method: 'item/commandExecution/requestApproval',
    params: { tool: 'command/exec', arguments: { command: ['git', 'status', '--short'] }, cwd: 'C:/repo/demo', mode: 'read-only', sessionScope: '命令 git' },
  }]);
  assert.equal(f.root.hidden, false);
  assert.match(f.root.querySelector('.title').textContent, /允许执行此本地命令/);
  assert.equal(f.root.querySelector('.target-cmd').textContent, 'git status --short');
  assert.equal(f.root.querySelector('.scope-pill').textContent, '命令 git');
  assert.ok(f.resized.some(m => m.type === 'agentlane-approval-resize' && m.height === 284));

  // Theme sync message updates data-theme attribute.
  f.winEvents.message({ data: { type: 'agentlane-theme', dark: false } });
  assert.equal(f.docEl.dataset.theme, 'light');

  // Pressing '2' selects accept_session and Enter submits it.
  f.docEvents.keydown({ key: '2', preventDefault() {} });
  f.docEvents.keydown({ key: 'Enter', preventDefault() {} });
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].decision, 'accept_session');
  assert.equal(f.sent[0].approvalId, 'appr-1');
  assert.equal(f.sent[0].requestId, 'req-1');

  // Show second approval and decline with guidance note.
  f.show([{
    id: 'appr-2', requestId: 'req-2', method: 'item/commandExecution/requestApproval',
    params: { tool: 'command/exec', arguments: { command: ['npm', 'test'] }, mode: 'read-only', sessionScope: '命令 npm' },
  }]);
  const noteInput = f.root.querySelector('.note-input');
  noteInput.onfocus();
  noteInput.value = '只检查语法，不跑完整测试';
  noteInput.oninput();
  noteInput.onkeydown({ key: 'Enter', preventDefault() {} });
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].decision, 'decline');
  assert.equal(f.sent[1].note, '只检查语法，不跑完整测试');
});

test('inline file approval shows diff and blocks accept/accept_session when preview is missing', () => {
  const f = fixture();
  f.show([{
    id: 'appr-bad', requestId: 'req-bad', method: 'item/fileChange/requestApproval',
    params: { tool: 'fs/writeFile', arguments: { path: 'sample.js' }, sessionScope: '文件 sample.js' },
  }]);
  assert.match(f.root.querySelector('.diff-error').textContent, /缺少可核对的文件差异/);
  // Pressing '1' or '2' cannot override fail-closed decline selection.
  f.docEvents.keydown({ key: '1', preventDefault() {} });
  f.docEvents.keydown({ key: '2', preventDefault() {} });
  f.docEvents.keydown({ key: 'Enter', preventDefault() {} });
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].decision, 'decline');
});

test('Enter on raw-args or side-panel button activates only that button without sending approval', () => {
  const f = fixture();
  f.show([{
    id: 'appr-kbd', requestId: 'req-kbd', method: 'item/commandExecution/requestApproval',
    params: { tool: 'command/exec', arguments: { command: ['git', 'status'] }, cwd: 'C:/repo/demo', mode: 'read-only', sessionScope: '命令 git' },
  }]);
  const rawBtn = f.root.querySelector('.raw-btn');
  const linkBtn = f.root.querySelector('.apv-link');
  const submitBtn = f.root.querySelector('.btn-submit');
  const rawPre = f.root.querySelector('.raw');
  assert.equal(rawPre.hidden, true);

  let rawPrevented = false;
  f.docEvents.keydown({ key: 'Enter', target: rawBtn, preventDefault() { rawPrevented = true; } });
  assert.equal(rawPrevented, false, 'document keydown must not intercept Enter on raw-args button');
  assert.equal(f.sent.length, 0);
  rawBtn.onclick();
  assert.equal(rawPre.hidden, false);
  assert.equal(f.sent.length, 0);

  let linkPrevented = false;
  f.docEvents.keydown({ key: 'Enter', target: linkBtn, preventDefault() { linkPrevented = true; } });
  assert.equal(linkPrevented, false, 'document keydown must not intercept Enter on side-panel button');
  assert.equal(f.sent.length, 0);
  linkBtn.onclick();
  assert.equal(f.messages.at(-1).action, 'openApprovalPanel');
  assert.equal(f.sent.length, 0);

  // ArrowDown moves selection to accept_session with roving tabindex and keeps decline note out of Tab order.
  const options = f.root.querySelector('.options').children;
  const noteInput = f.root.querySelector('.note-input');
  assert.deepEqual(options.map(o => o.tabIndex), [0, -1, -1]);
  assert.equal(noteInput.tabIndex, -1);
  f.docEvents.keydown({ key: 'ArrowDown', target: options[0], preventDefault() {} });
  assert.deepEqual(options.map(o => o.tabIndex), [-1, 0, -1]);
  assert.equal(noteInput.tabIndex, -1);

  // Enter on confirm button lets native button click send exactly one approval decision.
  let submitPrevented = false;
  f.docEvents.keydown({ key: 'Enter', target: submitBtn, preventDefault() { submitPrevented = true; } });
  assert.equal(submitPrevented, false);
  assert.equal(f.sent.length, 0);
  submitBtn.onclick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].decision, 'accept_session');
});

test('short approval viewport keeps target scrollable and includes target overflow in resize height', () => {
  const css = fs.readFileSync(new URL('../extension/approval.css', import.meta.url), 'utf8');
  assert.match(css, /html,\s*body\s*\{[^}]*overflow-y:\s*auto/);
  assert.match(css, /\.apv\s*\{[^}]*max-height:\s*calc\(100vh\s*-\s*12px\)/);
  assert.match(css, /\.target\s*\{[^}]*overflow-y:\s*auto/);

  const f = fixture();
  const lines = Array.from({ length: 12 }, (_, i) => `line-${i + 1}`).join('\n');
  f.show([{
    id: 'appr-diff', requestId: 'req-diff', method: 'item/fileChange/requestApproval',
    params: {
      tool: 'fs/writeFile', arguments: { path: 'sample.txt' }, sessionScope: '文件 sample.txt',
      preview: { before: lines, after: lines.replace(/line-/g, 'next-'), beforeSha256: 'a'.repeat(64), afterSha256: 'b'.repeat(64) },
    },
  }]);
  const target = f.root.querySelector('.target');
  target.scrollHeight = 260;
  target.clientHeight = 110;
  f.docEl.scrollHeight = 360;
  f.rafs.at(-1)();
  assert.equal(f.resized.at(-1).height, 510);
});
