const root = document.getElementById('root');
const ICON_PATHS = {
  term: ['M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6z', 'M7.5 9.5l3 2.5-3 2.5', 'M13 15h4'],
  pencil: ['M15.5 4.5l4 4L9 19H5v-4L15.5 4.5z'],
  shield: ['M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z'],
  file: ['M7 3h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M14 3v5h5'],
  ext: ['M14 4h6v6M20 4l-9 9', 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5'],
  check: ['M5 12.5l4.2 4.2L19 7'],
};
const SUBMIT_TEXT = { accept: '允许本次', accept_session: '始终允许', decline: '拒绝并告知' };
let port, pending = new Map(), activeApproval = null, selected = 'accept', submitting = false, reviewable = true, errorText = '', noteValue = '', rawOpen = false;
let noteInputEl = null, optionsEl = null, keyBound = false;

function svgIcon(name, size = 14, width = 1.9, color = 'currentColor') {
  const wrap = document.createElement('span');
  wrap.setAttribute('aria-hidden', 'true');
  if (typeof document.createElementNS !== 'function') return wrap;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', color);
  svg.setAttribute('stroke-width', String(width));
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  for (const d of ICON_PATHS[name] || ICON_PATHS.shield) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  wrap.append(svg);
  return wrap;
}

function formatArgv(command) {
  if (!Array.isArray(command) || !command.length) return 'command/exec';
  return command.map(part => /\s/.test(part) ? JSON.stringify(part) : part).join(' ');
}

function siteNameFromSource(source) {
  if (typeof source !== 'string' || !source) return '';
  if (source.includes('chatgpt.com')) return 'ChatGPT';
  if (source.includes('gemini.google.com')) return 'Gemini';
  return '';
}

function makeDiffLine(kind, num, sign, text) {
  const row = document.createElement('div');
  row.className = `dl ${kind}`;
  const n = document.createElement('span');
  n.className = 'n';
  n.textContent = num;
  const s = document.createElement('span');
  s.textContent = sign;
  const body = document.createElement('span');
  body.textContent = text;
  row.append(n, s, body);
  return row;
}

function fileDiffBlock(params) {
  const { before, after, beforeSha256, afterSha256 } = params.preview || {};
  const sha256 = /^[a-f0-9]{64}$/i;
  const path = params.arguments?.path;
  if (typeof path !== 'string' || !path || typeof before !== 'string' || typeof after !== 'string' ||
      typeof beforeSha256 !== 'string' || !sha256.test(beforeSha256) || typeof afterSha256 !== 'string' || !sha256.test(afterSha256)) {
    const err = document.createElement('div');
    err.className = 'diff-error';
    err.textContent = '缺少可核对的文件差异，无法批准。';
    return { node: err, ok: false };
  }
  const lines = text => text.match(/[^\n]*\n|[^\n]+$/g) || [];
  const previous = lines(before), proposed = lines(after);
  let first = 0, lastBefore = previous.length, lastAfter = proposed.length;
  while (first < lastBefore && first < lastAfter && previous[first] === proposed[first]) first++;
  while (lastBefore > first && lastAfter > first && previous[lastBefore - 1] === proposed[lastAfter - 1]) {
    lastBefore--; lastAfter--;
  }
  const wrap = document.createElement('div');
  wrap.className = 'diff-wrap';

  const head = document.createElement('div');
  head.className = 'diff-head tnum';
  const startSpan = document.createElement('span');
  startSpan.textContent = before === after ? '无文本差异' : `第 ${first + 1} 行起`;
  head.append(startSpan);
  if (before !== after) {
    const minus = document.createElement('span');
    minus.className = 'm';
    minus.textContent = `−${lastBefore - first}`;
    const plus = document.createElement('span');
    plus.className = 'p';
    plus.textContent = `+${lastAfter - first}`;
    head.append(minus, plus);
  }
  const sha = document.createElement('span');
  sha.className = 'sha';
  sha.append(svgIcon('check', 11, 2.4, '#159E78'));
  const shaText = document.createElement('span');
  shaText.textContent = `${beforeSha256.slice(0, 8)} → ${afterSha256.slice(0, 8)}`;
  sha.append(shaText);
  head.append(sha);
  wrap.append(head);

  const diffBox = document.createElement('div');
  diffBox.className = 'diff';
  if (before === after) {
    const empty = document.createElement('div');
    empty.className = 'diff-empty';
    empty.textContent = '没有文本差异。';
    diffBox.append(empty);
  } else {
    if (first > 0) {
      diffBox.append(makeDiffLine('ctx', String(first), '', previous[first - 1].replace(/\r?\n$/, '') || ' '));
    }
    for (let i = first; i < lastBefore; i++) {
      const line = previous[i];
      diffBox.append(makeDiffLine('del', String(i + 1), '−', line.replace(/\r?\n$/, '')));
      if (!line.endsWith('\n')) diffBox.append(makeDiffLine('note', '', '\\', '末行无换行'));
    }
    for (let i = first; i < lastAfter; i++) {
      const line = proposed[i];
      diffBox.append(makeDiffLine('add', String(i + 1), '+', line.replace(/\r?\n$/, '')));
      if (!line.endsWith('\n')) diffBox.append(makeDiffLine('note', '', '\\', '末行无换行'));
    }
    if (lastBefore < previous.length) {
      diffBox.append(makeDiffLine('ctx', String(lastBefore + 1), '', previous[lastBefore].replace(/\r?\n$/, '') || ' '));
    }
  }
  wrap.append(diffBox);
  return { node: wrap, ok: true };
}

function postResize() {
  if (typeof window === 'undefined' || !window.parent || window.parent === window) return;
  const docHeight = Math.ceil(document.documentElement.scrollHeight || 0);
  const targetEl = root.querySelector?.('.target');
  const extra = targetEl && typeof targetEl.scrollHeight === 'number' && typeof targetEl.clientHeight === 'number'
    ? Math.max(0, targetEl.scrollHeight - targetEl.clientHeight) : 0;
  const height = root.hidden ? 0 : docHeight + extra;
  try { window.parent.postMessage({ type: 'agentlane-approval-resize', height }, '*'); } catch { /* ignore */ }
}

function bind() {
  port = chrome.runtime.connect({ name: 'agentlane-approval' });
  port.onMessage.addListener(message => {
    if (message.type === 'view') render(message.view);
    else if (pending.has(message.id)) {
      const entry = pending.get(message.id); pending.delete(message.id); clearTimeout(entry.timer);
      message.ok ? entry.resolve(message.result) : entry.reject(new Error(message.error));
    }
  });
  port.onDisconnect.addListener(() => {
    port = null;
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('连接中断')); }
    pending.clear();
  });
}

function send(action, params = {}) {
  if (!port) bind();
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('审批请求超时')); }, 155000);
    pending.set(id, { resolve, reject, timer });
    port.postMessage({ ...params, id, action });
  });
}

async function submitDecision(decision) {
  if (!activeApproval || submitting) return;
  if (decision !== 'decline' && !reviewable) return;
  submitting = true;
  errorText = '';
  renderCard();
  try {
    const note = decision === 'decline' ? (noteInputEl?.value ?? noteValue).trim() : '';
    const view = await send('approve', {
      approvalId: activeApproval.id,
      requestId: activeApproval.requestId,
      ...(activeApproval.projectRevision ? { projectRevision: activeApproval.projectRevision } : {}),
      decision,
      answers: {},
      ...(note ? { note } : {}),
    });
    noteValue = '';
    if (view) render(view);
  } catch (error) {
    errorText = error.message || '审批提交失败';
    renderCard();
  } finally {
    submitting = false;
    if (activeApproval) renderCard();
  }
}

function makeKbdHint(keys, label) {
  const span = document.createElement('span');
  for (const k of keys) {
    const kbd = document.createElement('kbd');
    kbd.textContent = k;
    span.append(kbd);
  }
  const text = document.createElement('span');
  text.textContent = label;
  span.append(text);
  return span;
}

function renderCard() {
  root.replaceChildren();
  if (!activeApproval) {
    root.hidden = true;
    postResize();
    return;
  }
  root.hidden = false;
  const item = activeApproval;
  const params = item.params || {};
  const isWrite = item.method === 'item/fileChange/requestApproval' || params.tool === 'fs/writeFile';
  const isCommand = params.tool === 'command/exec';

  const header = document.createElement('div');
  header.className = 'apv-head';
  const iconWrap = document.createElement('span');
  iconWrap.className = 'apv-ic';
  iconWrap.append(svgIcon(isWrite ? 'pencil' : isCommand ? 'term' : 'shield', 15));

  const titleCol = document.createElement('div');
  titleCol.className = 'apv-title-col';
  const title = document.createElement('h2');
  title.className = 'title';
  title.textContent = isWrite ? '允许修改此本地文件？' : isCommand ? '允许执行此本地命令？' : '允许调用此本地工具？';
  const src = document.createElement('div');
  src.className = 'apv-src';
  const siteName = siteNameFromSource(params.source);
  const toolLabel = params.tool || (isWrite ? 'fs/writeFile' : '本地工具');
  src.textContent = siteName ? `来自 ${siteName} 当前对话 · ${toolLabel}` : toolLabel;
  titleCol.append(title, src);

  const sideLink = document.createElement('button');
  sideLink.type = 'button';
  sideLink.className = 'apv-link';
  sideLink.append(svgIcon('ext', 11));
  const sideText = document.createElement('span');
  sideText.textContent = '侧栏核验';
  sideLink.append(sideText);
  sideLink.onclick = () => {
    chrome.runtime.sendMessage({ action: 'openApprovalPanel' }).catch?.(() => {});
  };
  header.append(iconWrap, titleCol, sideLink);
  root.append(header);

  const targetBox = document.createElement('div');
  targetBox.className = 'target';
  const cmdRow = document.createElement('div');
  cmdRow.className = 'target-cmd-row';
  const pr = document.createElement('span');
  pr.className = 'target-pr';
  if (isWrite) pr.append(svgIcon('file', 13, 2));
  else pr.textContent = '$';
  const targetCmd = document.createElement('pre');
  targetCmd.className = 'target-cmd';
  if (isWrite) {
    targetCmd.textContent = params.arguments?.path || 'fs/writeFile';
  } else if (isCommand) {
    targetCmd.textContent = formatArgv(params.arguments?.command);
  } else {
    targetCmd.textContent = `${params.tool || 'tool'} ${JSON.stringify(params.arguments || {})}`;
  }
  cmdRow.append(pr, targetCmd);
  targetBox.append(cmdRow);

  const bits = [];
  if (params.cwd) bits.push(params.cwd.split(/[\\/]/).filter(Boolean).at(-1) || params.cwd);
  if (params.mode) bits.push(params.mode);
  if (isCommand && params.arguments?.timeoutMs) bits.push(`超时 ${Math.round(params.arguments.timeoutMs / 1000)}s`);
  if (bits.length) {
    const meta = document.createElement('div');
    meta.className = 'target-meta';
    for (const bit of bits) {
      const span = document.createElement('span');
      span.textContent = bit;
      meta.append(span);
    }
    targetBox.append(meta);
  }

  reviewable = true;
  if (isWrite) {
    const diff = fileDiffBlock(params);
    reviewable = diff.ok;
    targetBox.append(diff.node);
  } else {
    const rawBtn = document.createElement('button');
    rawBtn.type = 'button';
    rawBtn.className = 'raw-btn';
    rawBtn.textContent = rawOpen ? '收起原始参数' : '查看原始参数 ›';
    const rawPre = document.createElement('pre');
    rawPre.className = 'raw';
    rawPre.hidden = !rawOpen;
    rawPre.textContent = JSON.stringify(params.arguments || params, null, 2);
    rawBtn.onclick = () => {
      rawOpen = !rawOpen;
      rawPre.hidden = !rawOpen;
      rawBtn.textContent = rawOpen ? '收起原始参数' : '查看原始参数 ›';
      postResize();
    };
    targetBox.append(rawBtn, rawPre);
  }
  if (!reviewable && selected !== 'decline') selected = 'decline';
  root.append(targetBox);

  const options = optionsEl = document.createElement('div');
  options.className = 'options';
  options.setAttribute('role', 'radiogroup');
  options.setAttribute('aria-label', '审批决定');

  const items = [
    { key: '1', decision: 'accept', label: '允许本次', disabled: !reviewable },
    { key: '2', decision: 'accept_session', label: '本会话始终允许', scope: params.sessionScope || '', disabled: !reviewable },
    { key: '3', decision: 'decline', label: '拒绝，并告诉 AI', disabled: false, deny: true },
  ];

  noteInputEl = null;
  for (const opt of items) {
    const row = document.createElement('div');
    const isSel = selected === opt.decision;
    row.className = 'option' + (isSel ? ' selected' : '') + (opt.deny ? ' deny' : '') + (opt.disabled ? ' disabled' : '');
    row.setAttribute('role', 'radio');
    row.setAttribute('aria-checked', String(isSel));
    row.setAttribute('aria-disabled', String(!!opt.disabled));
    row.setAttribute('data-decision', opt.decision);
    row.tabIndex = (isSel && !opt.disabled) ? 0 : -1;

    const badge = document.createElement('span');
    badge.className = 'key';
    badge.textContent = opt.key;
    const label = document.createElement('span');
    label.className = 'option-label';
    label.textContent = opt.label;
    row.append(badge, label);

    if (opt.deny) {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'note-input';
      input.maxLength = 1000;
      input.value = noteValue;
      input.tabIndex = selected === 'decline' ? 0 : -1;
      input.placeholder = '可选：例如「只读检查即可」';
      input.oninput = () => { noteValue = input.value; };
      input.onfocus = () => {
        if (selected !== 'decline') {
          selected = 'decline';
          updateSelectionDom(options);
        }
      };
      input.onkeydown = event => {
        if ((event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) || event.key === 'Escape') {
          event.preventDefault();
          void submitDecision('decline');
        }
      };
      noteInputEl = input;
      row.append(input);
      row.onclick = () => {
        if (submitting) return;
        selected = 'decline';
        updateSelectionDom(options);
        input.focus?.();
      };
    } else {
      if (opt.scope) {
        const pill = document.createElement('span');
        pill.className = 'scope-pill';
        pill.textContent = opt.scope;
        pill.title = opt.scope;
        row.append(pill);
      }
      const checkEl = svgIcon('check', 14, 2.4);
      checkEl.className = 'check';
      row.append(checkEl);
      row.onclick = () => {
        if (opt.disabled || submitting) return;
        selected = opt.decision;
        updateSelectionDom(options);
      };
      row.ondblclick = () => {
        if (opt.disabled || submitting) return;
        selected = opt.decision;
        void submitDecision(opt.decision);
      };
    }
    options.append(row);
  }
  root.append(options);

  const footer = document.createElement('div');
  footer.className = 'apv-foot';
  const hint = document.createElement('div');
  hint.className = 'hint' + (errorText ? ' error' : '');
  if (errorText) {
    hint.textContent = errorText;
  } else {
    hint.append(makeKbdHint(['1', '2', '3'], '选择'), makeKbdHint(['↵'], '确认'), makeKbdHint(['Esc'], '拒绝'));
  }

  const submitBtn = document.createElement('button');
  submitBtn.type = 'button';
  submitBtn.className = 'btn-submit' + (selected === 'decline' ? ' deny' : '');
  submitBtn.textContent = submitting ? '提交中…' : SUBMIT_TEXT[selected];
  submitBtn.disabled = submitting || (selected !== 'decline' && !reviewable);
  submitBtn.onclick = () => void submitDecision(selected);

  footer.append(hint, submitBtn);
  root.append(footer);
  postResize();
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(postResize);
}

function updateSelectionDom(container, moveFocus = false) {
  let focusedRow = null;
  for (const row of container?.children || []) {
    const decision = row.getAttribute?.('data-decision');
    const disabled = decision !== 'decline' && !reviewable;
    const match = decision === selected;
    row.classList?.toggle?.('selected', match);
    row.setAttribute?.('aria-checked', String(match));
    row.setAttribute?.('aria-disabled', String(disabled));
    row.tabIndex = (match && !disabled) ? 0 : -1;
    if (match) focusedRow = row;
  }
  if (noteInputEl) noteInputEl.tabIndex = selected === 'decline' ? 0 : -1;
  const submitBtn = root.querySelector?.('.btn-submit');
  if (submitBtn) {
    submitBtn.disabled = submitting || (selected !== 'decline' && !reviewable);
    submitBtn.classList?.toggle?.('deny', selected === 'decline');
    submitBtn.textContent = submitting ? '提交中…' : SUBMIT_TEXT[selected];
  }
  if (moveFocus) focusedRow?.focus?.();
}

function isInteractiveTarget(target, selector) {
  if (!target) return false;
  const tag = String(target.tagName || target.tag || '').toLowerCase();
  if (selector.split(',').some(s => s.trim() === tag)) return true;
  return !!target.closest?.(selector);
}

function render(view) {
  const next = view?.approvals?.[0] || null;
  const changed = next?.id !== activeApproval?.id;
  activeApproval = next;
  if (changed) {
    selected = 'accept';
    submitting = false;
    errorText = view?.error || '';
    noteValue = '';
    rawOpen = false;
  } else if (view?.error) {
    errorText = view.error;
  }
  renderCard();
}

if (!keyBound) {
  keyBound = true;
  document.addEventListener('keydown', event => {
    if (!activeApproval || submitting) return;
    const target = event.target;
    if (target === noteInputEl || isInteractiveTarget(target, 'input, textarea, select')) return;
    const onNativeControl = isInteractiveTarget(target, 'button, a');
    const inRadioGroup = !!target?.closest?.('.options') || target?.getAttribute?.('role') === 'radio';
    const enabledOrder = reviewable ? ['accept', 'accept_session', 'decline'] : ['decline'];
    if (event.key === '1' && reviewable) {
      selected = 'accept';
      optionsEl ? updateSelectionDom(optionsEl, inRadioGroup) : renderCard();
    } else if (event.key === '2' && reviewable) {
      selected = 'accept_session';
      optionsEl ? updateSelectionDom(optionsEl, inRadioGroup) : renderCard();
    } else if (event.key === '3') {
      selected = 'decline';
      optionsEl ? updateSelectionDom(optionsEl, false) : renderCard();
      noteInputEl?.focus?.();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || (inRadioGroup && (event.key === 'ArrowRight' || event.key === 'ArrowLeft'))) {
      event.preventDefault();
      const idx = Math.max(0, enabledOrder.indexOf(selected));
      const delta = (event.key === 'ArrowDown' || event.key === 'ArrowRight') ? 1 : -1;
      selected = enabledOrder[(idx + delta + enabledOrder.length) % enabledOrder.length];
      optionsEl ? updateSelectionDom(optionsEl, inRadioGroup) : renderCard();
    } else if ((event.key === ' ' || event.key === 'Spacebar') && inRadioGroup) {
      event.preventDefault();
      const decision = target?.getAttribute?.('data-decision') || target?.closest?.('[data-decision]')?.getAttribute?.('data-decision');
      if (decision && (decision === 'decline' || reviewable)) {
        selected = decision;
        updateSelectionDom(optionsEl, true);
      }
    } else if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
      if (onNativeControl) return;
      event.preventDefault();
      void submitDecision(selected);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      void submitDecision('decline');
    }
  });
  addEventListener('message', event => {
    if (event.data?.type === 'agentlane-theme') {
      document.documentElement.dataset.theme = event.data.dark ? 'dark' : 'light';
    }
  });
}

if (typeof window !== 'undefined' && window.matchMedia) {
  document.documentElement.dataset.theme = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

bind();
const heartbeat = setInterval(() => { send('ping').then(render).catch(() => {}); }, 15000);
addEventListener('pagehide', () => clearInterval(heartbeat), { once: true });
