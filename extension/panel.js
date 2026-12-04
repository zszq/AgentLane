const $ = id => document.getElementById(id);
const SITES = { chatgpt: 'ChatGPT', gemini: 'Gemini' };
const ICON_PATHS = {
  term: ['M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6z', 'M7.5 9.5l3 2.5-3 2.5', 'M13 15h4'],
  pencil: ['M15.5 4.5l4 4L9 19H5v-4L15.5 4.5z'],
  shield: ['M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z'],
  file: ['M7 3h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M14 3v5h5'],
  check: ['M5 12.5l4.2 4.2L19 7'],
};
let port, current = {}, pending = new Map(), approvalsKey = '', agentOpen = false, toastTimer, copyTimer;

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

function showToast(text) {
  const el = $('toast');
  if (!el) return;
  el.textContent = text;
  el.classList?.add?.('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList?.remove?.('show'), 1800);
}

function formatBytes(text) {
  const len = String(text || '').length;
  if (!len) return '';
  return len < 1024 ? `${len} B` : `${(len / 1024).toFixed(1)} KB`;
}

function formatArgv(command) {
  if (!Array.isArray(command) || !command.length) return 'command/exec';
  return command.map(part => /\s/.test(part) ? JSON.stringify(part) : part).join(' ');
}

function siteIdFromSource(source) {
  if (typeof source !== 'string' || !source) return null;
  if (source.includes('chatgpt.com')) return 'chatgpt';
  if (source.includes('gemini.google.com')) return 'gemini';
  return null;
}

function siteNameFromSource(source) {
  const id = siteIdFromSource(source);
  return id ? SITES[id] : '';
}

function setAgentOpen(next) {
  agentOpen = !!next;
  const btn = $('agent-btn'), pop = $('agent-popover');
  btn?.classList?.toggle?.('open', agentOpen);
  btn?.setAttribute?.('aria-expanded', String(agentOpen));
  pop?.classList?.toggle?.('open', agentOpen);
  if (agentOpen) {
    const search = $('agent-search');
    if (search) {
      search.value = '';
      filterAgents('');
      search.focus?.();
    }
  }
}

function filterAgents(query) {
  const list = $('agent-list');
  if (!list?.querySelectorAll) return;
  const q = String(query || '').trim().toLowerCase();
  let visible = 0;
  for (const item of list.querySelectorAll('.sp-item')) {
    const hit = !q || String(item.dataset?.name || '').includes(q);
    item.hidden = !hit;
    if (hit) visible++;
  }
  const empty = $('agent-empty');
  if (empty) empty.hidden = visible > 0;
}

function syncAttention(errorText, view) {
  const errEl = $('error');
  if (errEl) {
    errEl.textContent = errorText;
    errEl.hidden = !errorText;
  }
  const hasRetry = !!view.retryAvailable;
  const hasRecover = !!view.recoveryAvailable;
  const hasUnknown = !!view.unknownRecoveryAvailable;
  const hasErrorCard = !!(errorText || hasRetry || hasRecover);

  const retryBtn = $('retry');
  if (retryBtn) retryBtn.hidden = !hasRetry;
  const recoverBtn = $('recover');
  if (recoverBtn) recoverBtn.hidden = !hasRecover;
  const ackBtn = $('acknowledge-unknown');
  if (ackBtn) ackBtn.hidden = !hasUnknown;

  const errTitle = $('error-title');
  if (errTitle) errTitle.textContent = (hasRetry || hasRecover || view.deliveryBlocked) ? '回传被阻止' : '需要处理';
  const errActs = $('error-acts');
  if (errActs) errActs.hidden = !(hasRetry || hasRecover);
  const errCard = $('error-card');
  if (errCard) errCard.hidden = !hasErrorCard;
  const unknownCard = $('unknown-card');
  if (unknownCard) unknownCard.hidden = !hasUnknown;

  const count = (hasErrorCard ? 1 : 0) + (hasUnknown ? 1 : 0);
  const section = $('attention-section');
  if (section) section.hidden = count === 0;
  const countEl = $('attention-count');
  if (countEl) countEl.textContent = count > 0 ? `${count} 项` : '';
}

function error(text = '') {
  syncAttention(text, current);
}

function approvalSiteOf(view) {
  if (view.approvalSite && SITES[view.approvalSite]) return view.approvalSite;
  const first = view.approvals?.[0];
  if (!first) return null;
  return siteIdFromSource(first.params?.source) || (view.jobSite && SITES[view.jobSite] ? view.jobSite : null) || view.activeSite || null;
}

function busySiteOf(view) {
  if (view.jobSite && SITES[view.jobSite]) return view.jobSite;
  const apvSite = approvalSiteOf(view);
  if (apvSite) return apvSite;
  return view.busy ? (view.activeSite || null) : null;
}

function deriveStatus(view) {
  const approvalSite = approvalSiteOf(view);
  const hasApproval = (view.approvals || []).length > 0 || !!approvalSite;
  const hasIssue = !!(view.error || view.retryAvailable || view.recoveryAvailable || view.unknownRecoveryAvailable || view.deliveryBlocked);
  if (hasApproval) {
    const remoteFileOnly = (view.approvals || []).length === 0 && approvalSite && approvalSite !== view.activeSite;
    return { key: 'approval', color: 'amber', pulse: true, label: '待审批', note: remoteFileOnly ? '请切回来源标签页审批文件修改' : '任务执行中，等待你的授权' };
  }
  if (hasIssue) return { key: 'error', color: 'berry', pulse: false, label: '需处理', note: view.deliveryBlocked || view.retryAvailable ? '本轮结果未能回传' : '请查看下方提示处理后再继续' };
  if (view.busy) return { key: 'busy', color: 'orange', pulse: true, label: '执行中', note: '执行中不可切换目录' };
  if (view.enabled) return { key: 'idle', color: 'green', pulse: false, label: '已连接', note: '在网页对话中直接提问即可' };
  return { key: 'off', color: 'idle', pulse: false, label: '未连接', note: '连接一次，ChatGPT 与 Gemini 共享' };
}

function syncLanes(view, status) {
  const on = !!view.enabled;
  const active = view.activeSite || null;
  const approvalSite = approvalSiteOf(view);
  const busySite = busySiteOf(view);
  for (const id of ['chatgpt', 'gemini']) {
    const isCur = active === id;
    const curEl = $(`lane-cur-${id}`);
    if (curEl) curEl.hidden = !isCur;
    const sqEl = $(`lane-sq-${id}`);
    const stateEl = $(`lane-state-${id}`);
    const fillEl = $(`lane-fill-${id}`);
    let sqClass = 'sq idle', fillClass = 'fill', width = '0%', text = '未连接';
    if (on) {
      width = '100%';
      if (status.key === 'approval' && id === approvalSite) {
        sqClass = 'sq amber pulse'; fillClass = 'fill flow'; text = '待审批';
      } else if (isCur && (view.deliveryBlocked || view.retryAvailable)) {
        sqClass = 'sq berry'; fillClass = 'fill berry'; text = '回传受阻';
      } else if (view.busy && id === busySite) {
        sqClass = 'sq orange pulse'; fillClass = 'fill flow'; text = '执行中';
      } else {
        sqClass = 'sq green'; fillClass = 'fill green'; text = '可用';
      }
    }
    if (sqEl) sqEl.className = sqClass;
    if (stateEl) stateEl.textContent = text;
    if (fillEl) {
      fillEl.className = fillClass;
      if (fillEl.style) fillEl.style.width = width;
    }
  }
}

function render(view) {
  current = view;
  const on = !!view.enabled;
  const status = deriveStatus(view);
  const statusSite = status.key === 'approval'
    ? (approvalSiteOf(view) || view.activeSite || null)
    : status.key === 'busy'
      ? (busySiteOf(view) || view.activeSite || null)
      : (view.activeSite || null);

  const sq = $('status-sq');
  if (sq) sq.className = `sq ${status.color}${status.pulse ? ' pulse' : ''}`;
  const statusText = $('status-text');
  if (statusText) {
    const prefix = statusSite && SITES[statusSite] ? `${SITES[statusSite]} · ` : '';
    statusText.textContent = `${prefix}${status.label}`;
  }

  const toggleBtn = $('toggle');
  const toggleLabel = $('toggle-label');
  if (toggleLabel) toggleLabel.textContent = on ? '断开所有会话' : '连接本地工具';
  else if (toggleBtn) toggleBtn.textContent = on ? '断开所有会话' : '连接本地工具';
  toggleBtn?.classList?.toggle?.('on', on);
  toggleBtn?.classList?.toggle?.('connected', on);

  const agentSelect = $('agent');
  if (agentSelect) agentSelect.disabled = on;
  const codexTag = $('codex-agent-tag');
  if (codexTag) codexTag.textContent = on ? '已连接' : '可用';
  const lockFoot = $('agent-lock-foot');
  if (lockFoot) lockFoot.hidden = !on;

  const project = view.project;
  const hasProject = !!project?.path;
  const nameEl = $('project-name');
  if (nameEl) {
    nameEl.textContent = project?.name || '未读取（连接或选择目录后显示）';
    nameEl.classList?.toggle?.('empty', !project?.name);
  }
  const pathEl = $('project-path');
  if (pathEl) {
    pathEl.textContent = project?.path || '';
    pathEl.hidden = !hasProject;
  }
  const isRw = project?.maxMode === 'workspace-write';
  const modeEl = $('project-mode');
  if (modeEl) {
    modeEl.textContent = isRw ? '可写' : '只读';
    modeEl.hidden = !hasProject;
  }
  const modeWrap = $('project-mode-wrap');
  if (modeWrap) modeWrap.hidden = !hasProject;
  const iconRw = $('mode-icon-rw'), iconRo = $('mode-icon-ro');
  if (iconRw) iconRw.hidden = !isRw;
  if (iconRo) iconRo.hidden = isRw;

  const canEditProject = view.canChangeProject !== false && !view.busy;
  const pickBtn = $('pick-project');
  if (pickBtn) pickBtn.disabled = !canEditProject;
  const editBtn = $('edit-project');
  if (editBtn) {
    editBtn.disabled = !canEditProject;
    if (!canEditProject && $('project-editor')) {
      $('project-editor').hidden = true;
      editBtn.classList?.toggle?.('dark', false);
    }
  }

  const hbNote = $('hb-note');
  if (hbNote) hbNote.textContent = view.busy && status.key !== 'approval' ? '执行中不可切换目录' : status.note;
  const hbVal = $('hb-value');
  if (hbVal) {
    hbVal.textContent = status.label;
    hbVal.className = `hb-value ${status.color}`;
  }

  const conn = $('connection');
  if (conn) {
    conn.textContent = view.message || (on
      ? '本地工具已连接。纯聊天时可断开，所有消息将原样发送给网页 AI。'
      : '连接后，网页 AI 可读取授权目录，命令与写入需逐次审批。');
  }

  syncLanes(view, status);
  syncAttention(view.error || '', view);

  const retained = view.retainedResult || '';
  const resultWrap = $('result-wrap');
  if (resultWrap) resultWrap.hidden = !retained;
  const resultSection = $('result-section');
  if (resultSection) resultSection.hidden = !retained;
  const resultEl = $('result');
  if (resultEl) resultEl.textContent = retained;
  const resultSize = $('result-size');
  if (resultSize) resultSize.textContent = formatBytes(retained);

  const hostMeta = $('host-meta');
  if (hostMeta) {
    const hostRoot = view.hostRoot || '';
    const hostVersion = view.hostVersion || '';
    const extVersion = view.extensionVersion || '';
    const versionDrift = !!(hostVersion && extVersion && hostVersion !== extVersion);
    hostMeta.hidden = !hostRoot;
    hostMeta.classList?.toggle?.('drift', versionDrift);
    if (hostRoot) {
      hostMeta.title = hostRoot;
      hostMeta.textContent = versionDrift
        ? `宿主版本不匹配（宿主 ${hostVersion} ≠ 扩展 ${extVersion}）：${hostRoot}`
        : `宿主：${hostRoot}${hostVersion ? ` (${hostVersion})` : ''}`;
    } else {
      hostMeta.textContent = '';
    }
  }

  const items = view.approvals || [];
  const apvSection = $('approvals-section');
  if (apvSection) apvSection.hidden = items.length === 0;
  const apvCount = $('approvals-count');
  if (apvCount) apvCount.textContent = String(items.length);

  const key = JSON.stringify(items.map(a => a.id));
  if (key !== approvalsKey) {
    approvalsKey = key;
    approvals(items);
  }
}

function bind() {
  port = chrome.runtime.connect({ name: 'agentlane-panel' });
  port.onMessage.addListener(message => {
    if (message.type === 'view') render(message.view);
    else if (pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(entry.timer);
      message.ok ? entry.resolve(message.result) : entry.reject(new Error(message.error));
    }
  });
  port.onDisconnect.addListener(() => {
    port = null;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('连接中断；不会自动重复任务。'));
    }
    pending.clear();
    const conn = $('connection');
    if (conn) conn.textContent = '连接暂时中断，等待恢复…';
  });
}

function send(action, params = {}) {
  if (!port) bind();
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('连接超时，请检查本地 Agent。'));
    }, 155000);
    pending.set(id, { resolve, reject, timer });
    port.postMessage({ ...params, id, action });
  });
}

async function act(fn) {
  error('');
  try {
    const view = await fn();
    if (view) render(view);
  } catch (e) {
    error(e.message);
  }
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

function buildFileDiff(before, after, beforeSha256, afterSha256) {
  const lines = text => text.match(/[^\n]*\n|[^\n]+$/g) || [];
  const previous = lines(before), proposed = lines(after);
  let first = 0, lastBefore = previous.length, lastAfter = proposed.length;
  while (first < lastBefore && first < lastAfter && previous[first] === proposed[first]) first++;
  while (lastBefore > first && lastAfter > first && previous[lastBefore - 1] === proposed[lastAfter - 1]) {
    lastBefore--;
    lastAfter--;
  }

  const frag = document.createElement('div');
  frag.className = 'diff-block';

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
  frag.append(head);

  const box = document.createElement('div');
  box.className = 'diff';
  box.setAttribute('aria-label', '逐行差异');
  if (before === after) {
    const empty = document.createElement('div');
    empty.className = 'diff-empty';
    empty.textContent = '没有文本差异。';
    box.append(empty);
  } else {
    if (first > 0) {
      box.append(makeDiffLine('ctx', String(first), '', previous[first - 1].replace(/\r?\n$/, '') || ' '));
    }
    for (let i = first; i < lastBefore; i++) {
      const line = previous[i];
      box.append(makeDiffLine('del', String(i + 1), '−', line.replace(/\r?\n$/, '')));
      if (!line.endsWith('\n')) box.append(makeDiffLine('note', '', '\\', '末行无换行'));
    }
    for (let i = first; i < lastAfter; i++) {
      const line = proposed[i];
      box.append(makeDiffLine('add', String(i + 1), '+', line.replace(/\r?\n$/, '')));
      if (!line.endsWith('\n')) box.append(makeDiffLine('note', '', '\\', '末行无换行'));
    }
    if (lastBefore < previous.length) {
      box.append(makeDiffLine('ctx', String(lastBefore + 1), '', previous[lastBefore].replace(/\r?\n$/, '') || ' '));
    }
  }
  frag.append(box);
  return frag;
}

function buildFileVerification(targetBox, card, params) {
  const { before, after, beforeSha256, afterSha256 } = params.preview || {};
  const sha256 = /^[a-f0-9]{64}$/i;
  const path = params.arguments?.path;
  if (typeof path !== 'string' || !path || typeof before !== 'string' || typeof after !== 'string' ||
      typeof beforeSha256 !== 'string' || !sha256.test(beforeSha256) || typeof afterSha256 !== 'string' || !sha256.test(afterSha256)) {
    const err = document.createElement('div');
    err.className = 'diff-error';
    const sq = document.createElement('span');
    sq.className = 'sq berry';
    sq.setAttribute('aria-hidden', 'true');
    const txt = document.createElement('span');
    txt.textContent = '缺少可核对的文件差异，无法批准。';
    err.append(sq, txt);
    targetBox.append(err);
    return false;
  }
  targetBox.append(buildFileDiff(before, after, beforeSha256, afterSha256));

  const newlineStyle = text => text.includes('\r\n') ? 'CRLF' : text.includes('\n') ? 'LF' : '无换行';
  const verify = document.createElement('dl');
  verify.className = 'verify';
  for (const [label, value] of [
    ['项目', params.cwd || params.projectId || '本地授权项目'],
    ['目标文件', path],
    ['来源对话', params.source || ''],
    ['原内容 SHA-256', beforeSha256],
    ['拟写内容 SHA-256', afterSha256],
    ['换行格式', `${newlineStyle(before)} → ${newlineStyle(after)}`],
  ]) {
    if (!value) continue;
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = value;
    verify.append(dt, dd);
  }
  card.append(verify);
  return true;
}

function approvals(items) {
  const container = $('approvals');
  if (!container) return;
  container.replaceChildren();

  for (const item of items) {
    const params = item.params || {};
    const isWrite = item.method === 'item/fileChange/requestApproval' || params.tool === 'fs/writeFile';
    const isCommand = params.tool === 'command/exec';

    const card = document.createElement('section');
    card.className = 'apv';

    // Header
    const head = document.createElement('div');
    head.className = 'apv-head';
    const ic = document.createElement('span');
    ic.className = 'apv-ic';
    ic.append(svgIcon(isWrite ? 'pencil' : isCommand ? 'term' : 'shield', 15));
    const titleBox = document.createElement('div');
    const title = document.createElement('h2');
    title.className = 'title';
    title.textContent = isWrite ? '允许修改此本地文件？' : isCommand ? '允许执行此本地命令？' : '允许调用此本地工具？';
    const src = document.createElement('div');
    src.className = 'apv-src';
    const siteName = siteNameFromSource(params.source);
    const toolLabel = params.tool || (isWrite ? 'fs/writeFile' : '本地工具');
    src.textContent = siteName ? `来自 ${siteName} 当前对话 · ${toolLabel}` : toolLabel;
    titleBox.append(title, src);
    head.append(ic, titleBox);
    card.append(head);

    // Target box
    const targetBox = document.createElement('div');
    targetBox.className = 'target';
    const cmdRow = document.createElement('div');
    cmdRow.className = 'target-cmd-row';
    const pr = document.createElement('span');
    pr.className = 'target-pr';
    if (isWrite) pr.append(svgIcon('file', 13, 2));
    else pr.textContent = '$';
    const cmdText = document.createElement('pre');
    cmdText.className = 'target-cmd';
    if (isWrite) cmdText.textContent = params.arguments?.path || 'fs/writeFile';
    else if (isCommand) cmdText.textContent = formatArgv(params.arguments?.command);
    else cmdText.textContent = `${params.tool || 'tool'} ${JSON.stringify(params.arguments || {})}`;
    cmdRow.append(pr, cmdText);
    targetBox.append(cmdRow);

    const metaBits = [];
    if (params.cwd) metaBits.push(params.cwd.split(/[\\/]/).filter(Boolean).at(-1) || params.cwd);
    if (params.mode) metaBits.push(params.mode);
    if (isCommand && params.arguments?.timeoutMs) metaBits.push(`超时 ${Math.round(params.arguments.timeoutMs / 1000)}s`);
    if (metaBits.length) {
      const meta = document.createElement('div');
      meta.className = 'target-meta';
      for (const bit of metaBits) {
        const span = document.createElement('span');
        span.textContent = bit;
        meta.append(span);
      }
      targetBox.append(meta);
    }

    card.append(targetBox);

    let reviewable = true;
    if (isWrite) {
      reviewable = buildFileVerification(targetBox, card, params);
    } else {
      const rawBtn = document.createElement('button');
      rawBtn.type = 'button';
      rawBtn.className = 'raw-btn';
      rawBtn.textContent = '查看原始参数 ›';
      const rawPre = document.createElement('pre');
      rawPre.className = 'raw';
      rawPre.hidden = true;
      rawPre.textContent = JSON.stringify(params, null, 2);
      rawBtn.onclick = () => {
        rawPre.hidden = !rawPre.hidden;
        rawBtn.textContent = rawPre.hidden ? '查看原始参数 ›' : '收起原始参数';
      };
      targetBox.append(rawBtn, rawPre);
    }

    // Optional structured questions from Codex
    const inputs = {};
    for (const q of params.questions || []) {
      const label = document.createElement('label');
      label.className = 'q-field';
      label.textContent = q.question;
      const input = document.createElement('input');
      input.type = 'text';
      input.maxLength = 4000;
      input.placeholder = q.options?.map(o => o.label).join(' / ') || '填写回答';
      label.append(input);
      card.append(label);
      inputs[q.id] = input;
    }

    // Radio decision options
    let selected = reviewable ? 'accept' : 'decline';
    let submitting = false;
    const options = document.createElement('div');
    options.className = 'options';
    options.setAttribute('role', 'radiogroup');
    options.setAttribute('aria-label', '审批决定');

    const noteInput = document.createElement('input');
    noteInput.type = 'text';
    noteInput.className = 'note-input';
    noteInput.maxLength = 1000;
    noteInput.placeholder = '可选：例如「只读检查即可」';

    const submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.className = 'btn-submit';

    const optionRows = [];
    const SUBMIT_TEXT = { accept: '允许本次', accept_session: '始终允许', decline: '拒绝并告知' };

    function syncChoice(moveFocus = false) {
      if (!reviewable && selected !== 'decline') selected = 'decline';
      let activeRow = null;
      for (const { row, decision, disabled } of optionRows) {
        const isSel = selected === decision;
        row.classList?.toggle?.('selected', isSel);
        row.setAttribute('aria-checked', String(isSel));
        row.setAttribute('aria-disabled', String(disabled));
        row.tabIndex = (isSel && !disabled) ? 0 : -1;
        if (isSel) activeRow = row;
      }
      noteInput.tabIndex = selected === 'decline' ? 0 : -1;
      const canSubmit = !submitting && (selected === 'decline' || reviewable);
      submitBtn.disabled = !canSubmit;
      submitBtn.classList?.toggle?.('deny', selected === 'decline');
      submitBtn.textContent = submitting ? '提交中…' : SUBMIT_TEXT[selected];
      if (moveFocus) activeRow?.focus?.();
    }

    function moveSelection(delta) {
      const enabledOrder = reviewable ? ['accept', 'accept_session', 'decline'] : ['decline'];
      const idx = Math.max(0, enabledOrder.indexOf(selected));
      selected = enabledOrder[(idx + delta + enabledOrder.length) % enabledOrder.length];
      syncChoice(true);
    }

    function handleOptionKeydown(event, decision, disabled) {
      if (submitting || event.target === noteInput) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
        event.preventDefault?.();
        moveSelection(1);
      } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
        event.preventDefault?.();
        moveSelection(-1);
      } else if (event.key === 'Home') {
        event.preventDefault?.();
        selected = reviewable ? 'accept' : 'decline';
        syncChoice(true);
      } else if (event.key === 'End') {
        event.preventDefault?.();
        selected = 'decline';
        syncChoice(true);
      } else if (event.key === '1' && reviewable) {
        event.preventDefault?.();
        selected = 'accept';
        syncChoice(true);
      } else if (event.key === '2' && reviewable) {
        event.preventDefault?.();
        selected = 'accept_session';
        syncChoice(true);
      } else if (event.key === '3') {
        event.preventDefault?.();
        selected = 'decline';
        syncChoice(false);
        noteInput.focus?.();
      } else if (event.key === ' ' || event.key === 'Spacebar') {
        event.preventDefault?.();
        if (!disabled) {
          selected = decision;
          syncChoice(true);
        }
      } else if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault?.();
        submitDecision(selected);
      }
    }

    function submitDecision(decision) {
      if (submitting) return;
      if (decision !== 'decline' && !reviewable) return;
      submitting = true;
      syncChoice();
      void act(async () => {
        try {
          return await send('approve', {
            approvalId: item.id,
            requestId: item.requestId,
            decision,
            ...(item.projectRevision ? { projectRevision: item.projectRevision } : {}),
            answers: Object.fromEntries(Object.entries(inputs).map(([id, input]) => [id, input.value])),
            ...(decision === 'decline' && noteInput.value?.trim() ? { note: noteInput.value.trim() } : {}),
          });
        } finally {
          submitting = false;
          syncChoice();
        }
      });
    }

    const choices = [
      { key: '1', decision: 'accept', label: '允许本次', disabled: !reviewable },
      { key: '2', decision: 'accept_session', label: '本会话始终允许', scope: params.sessionScope || '', disabled: !reviewable },
      { key: '3', decision: 'decline', label: '拒绝，并告诉 AI', disabled: false, deny: true },
    ];

    for (const c of choices) {
      const row = document.createElement('div');
      row.className = `option${c.deny ? ' deny' : ''}${c.disabled ? ' disabled' : ''}`;
      row.setAttribute('role', 'radio');
      row.setAttribute('data-decision', c.decision);
      row.onkeydown = event => handleOptionKeydown(event, c.decision, c.disabled);
      const keyEl = document.createElement('span');
      keyEl.className = 'key';
      keyEl.textContent = c.key;
      const lbl = document.createElement('span');
      lbl.className = 'option-label';
      lbl.textContent = c.label;
      row.append(keyEl, lbl);

      if (c.deny) {
        noteInput.onfocus = () => {
          if (selected !== 'decline') {
            selected = 'decline';
            syncChoice();
          }
        };
        noteInput.onkeydown = event => {
          if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
            event.preventDefault?.();
            selected = 'decline';
            submitDecision('decline');
          }
        };
        row.append(noteInput);
        row.onclick = () => {
          if (submitting) return;
          selected = 'decline';
          syncChoice();
          noteInput.focus?.();
        };
      } else {
        if (c.scope) {
          const pill = document.createElement('span');
          pill.className = 'scope-pill';
          pill.textContent = c.scope;
          pill.title = c.scope;
          row.append(pill);
        }
        const checkEl = svgIcon('check', 14, 2.4);
        checkEl.className = 'check';
        row.append(checkEl);
        row.onclick = () => {
          if (c.disabled || submitting) return;
          selected = c.decision;
          syncChoice();
        };
        row.ondblclick = () => {
          if (c.disabled || submitting) return;
          selected = c.decision;
          submitDecision(c.decision);
        };
      }
      optionRows.push({ row, decision: c.decision, disabled: c.disabled });
      options.append(row);
    }
    card.append(options);

    // Footer
    const foot = document.createElement('div');
    foot.className = 'apv-foot';
    const hint = document.createElement('span');
    hint.className = 'hint';
    hint.textContent = params.reason || '此决定来自你，网页 AI 不能代为批准。';
    submitBtn.onclick = () => submitDecision(selected);
    foot.append(hint, submitBtn);
    card.append(foot);

    syncChoice();
    container.append(card);
  }
}

// Agent searchable dropdown events (no-op safely in minimal test VMs)
const agentBtn = $('agent-btn');
if (agentBtn) {
  agentBtn.onclick = () => setAgentOpen(!agentOpen);
}
const agentSearch = $('agent-search');
if (agentSearch) {
  agentSearch.oninput = () => filterAgents(agentSearch.value);
}
const agentList = $('agent-list');
if (agentList) {
  agentList.onclick = event => {
    const btn = event?.target?.closest?.('.sp-item');
    if (!btn) return;
    const name = btn.querySelector?.('span:nth-child(3)')?.textContent || btn.dataset?.agent || 'Agent';
    if (btn.dataset?.ready !== '1') {
      showToast(`${name} 暂未接入，当前版本仅支持 OpenAI / Codex`);
      return;
    }
    if (current.enabled && btn.dataset?.agent !== ($('agent')?.value || 'codex')) {
      showToast('请先断开当前会话再切换 Agent');
      return;
    }
    setAgentOpen(false);
    showToast(`本地 Agent：${name}`);
  };
}
document.addEventListener?.('click', event => {
  if (agentOpen && !event?.target?.closest?.('#agent-dd')) setAgentOpen(false);
});
document.addEventListener?.('keydown', event => {
  if (event.key === 'Escape' && agentOpen) {
    setAgentOpen(false);
    $('agent-btn')?.focus?.();
  }
});

$('toggle').onclick = () => act(async () => {
  $('toggle').disabled = true;
  try { return await send(current.enabled ? 'disconnect' : 'connect', { agent: $('agent')?.value || 'codex' }); }
  finally { $('toggle').disabled = false; }
});

$('pick-project').onclick = () => act(async () => {
  const btn = $('pick-project'), lbl = $('pick-project-label');
  btn.disabled = true;
  if (lbl) lbl.textContent = '选择中…'; else btn.textContent = '选择中…';
  try {
    const view = await send('pickProject', current.projectRevision ? { projectRevision: current.projectRevision } : {});
    if ($('project-editor')) $('project-editor').hidden = true;
    $('edit-project')?.classList?.toggle?.('dark', false);
    return view;
  } finally {
    if (lbl) lbl.textContent = '选择文件夹…'; else btn.textContent = '选择文件夹…';
    btn.disabled = current.canChangeProject === false || !!current.busy;
  }
});

$('edit-project').onclick = () => {
  const editor = $('project-editor');
  editor.hidden = !editor.hidden;
  $('edit-project')?.classList?.toggle?.('dark', !editor.hidden);
  if (!editor.hidden) {
    $('project-input').value = current.project?.path || '';
    $('project-input').focus?.();
  }
};

$('cancel-project').onclick = () => {
  $('project-editor').hidden = true;
  $('edit-project')?.classList?.toggle?.('dark', false);
};

async function submitProjectPath() {
  const pathValue = ($('project-input').value || '').trim();
  if (!pathValue) { error('请输入本地目录路径。'); return; }
  $('save-project').disabled = true;
  try {
    await act(async () => {
      const view = await send('setProject', { path: pathValue, ...(current.projectRevision ? { projectRevision: current.projectRevision } : {}) });
      $('project-editor').hidden = true;
      $('edit-project')?.classList?.toggle?.('dark', false);
      return view;
    });
  } finally {
    $('save-project').disabled = false;
  }
}

$('save-project').onclick = () => void submitProjectPath();
$('project-input').onkeydown = event => {
  if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault?.();
    void submitProjectPath();
  } else if (event.key === 'Escape') {
    $('project-editor').hidden = true;
    $('edit-project')?.classList?.toggle?.('dark', false);
  }
};

$('acknowledge-unknown').onclick = () => act(() => send('acknowledgeUnknown'));
$('recover').onclick = () => act(() => send('recover'));
$('retry').onclick = () => act(() => send('retry'));
$('copy').onclick = () => act(async () => {
  await navigator.clipboard.writeText(current.retainedResult || '');
  const lbl = $('copy-label');
  if (lbl) lbl.textContent = '已复制'; else $('copy').textContent = '已复制';
  showToast('已复制执行反馈');
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    if (lbl) lbl.textContent = '复制反馈';
  }, 1800);
});

bind();
const heartbeat = setInterval(() => { send('ping').then(render).catch(() => {}); }, 20000);
addEventListener('pagehide', () => clearInterval(heartbeat), { once: true });
