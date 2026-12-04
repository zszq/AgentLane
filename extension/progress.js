// Local display only. Tool output is text, never markup or instructions.
(() => {
  globalThis.AgentLaneProgress?.clear();
  for (const el of document.querySelectorAll?.('[data-agentlane-activity], [data-agentlane-progress], [data-agentlane-packet], [data-agentlane-notice="1"], #agentlane-progress-style') || []) {
    if (el.getAttribute?.('data-agentlane-activity') || el.getAttribute?.('data-agentlane-progress') ||
        el.getAttribute?.('data-agentlane-packet') || el.getAttribute?.('data-agentlane-notice') === '1' ||
        el.id === 'agentlane-progress-style') {
      el.remove?.();
    }
  }
  for (const el of document.querySelectorAll?.('[data-agentlane-hidden-block="1"], [data-agentlane-merged-turn="1"], [data-agentlane-packet-source="1"]') || []) {
    if (el.getAttribute?.('data-agentlane-hidden-block') === '1' ||
        el.getAttribute?.('data-agentlane-merged-turn') === '1' ||
        el.getAttribute?.('data-agentlane-packet-source') === '1') {
      el.removeAttribute?.('data-agentlane-hidden-block');
      el.removeAttribute?.('data-agentlane-merged-turn');
      el.removeAttribute?.('data-agentlane-packet-source');
      el.style?.removeProperty?.('display');
    }
  }
  const registry = globalThis.AgentLaneSites;
  const activeSite = () => (typeof location !== 'undefined' && registry?.siteForUrl(location.href, true)) || registry?.byId.chatgpt;
  const scopeOf = site => (site?.root ? site.root(document) : document);
  const STYLE_ID = 'agentlane-progress-style';
  const FONT = '"Inter", "Noto Sans SC", -apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif';
  const MONO = '"JetBrains Mono", ui-monospace, "Cascadia Code", Consolas, monospace';
  const activities = new Map();
  const stepCards = new Map();
  const folded = new Map();
  const adjustedTurns = new Map();
  const hiddenBlocks = new Map();
  const hiddenTurns = new Map();
  let sequence = 0, noticeNode, styleNode, resizeBound = false;

  const labels = { received: '已接收', queued: '等待执行', starting: '准备执行', running: '正在执行', waiting_for_approval: '等待用户授权',
    cancelling: '正在取消', completed: '执行成功', failed: '执行失败', cancelled: '已取消', unknown: '结果未确认',
    not_executed: '未执行：调用不完整', archived: '旧记录：结果未保存', returned: '结果已回传' };
  const names = { 'fs/readFile': '读取文件', 'fs/readDirectory': '列出目录', 'fs/writeFile': '写入文件', 'command/exec': '执行命令',
    'capabilities/list': '查询本地能力', 'skills/read': '读取 Skill', 'mcp/call': '调用本地 MCP' };
  const BUSY_STATES = new Set(['received', 'queued', 'starting', 'running', 'cancelling']);
  const ERROR_STATES = new Set(['failed', 'cancelled', 'unknown', 'not_executed']);
  const EXT_BADGES = {
    js: ['JS', '#eab308'], mjs: ['JS', '#eab308'], cjs: ['JS', '#eab308'], jsx: ['JSX', '#eab308'],
    ts: ['TS', '#3b82f6'], tsx: ['TSX', '#3b82f6'], json: ['{}', '#f59e0b'], md: ['MD', '#38bdf8'],
    py: ['PY', '#22c55e'], css: ['CSS', '#a855f7'], html: ['HTML', '#f97316'], ps1: ['PS', '#14b8a6'],
    sh: ['SH', '#14b8a6'], yml: ['YML', '#ec4899'], yaml: ['YML', '#ec4899'], txt: ['TXT', '#9ca3af'],
    pdf: ['PDF', '#D95F38'],
  };
  const ICON_PATHS = {
    spin: 'M12 3a9 9 0 1 0 9 9',
    lane: 'M7 7l10 10M17 8.8V17H8.8',
    reply: 'M10 15l-5-5 5-5M5 10h9a6 6 0 0 1 6 6v3',
    check: 'M5 12.5l4.2 4.2L19 7',
    chevron: 'M9 6l6 6-6 6',
  };

  function detectDarkTheme() {
    try {
      for (const el of [document.body, document.documentElement]) {
        if (!el || typeof getComputedStyle !== 'function') continue;
        const bg = getComputedStyle(el).backgroundColor;
        const m = bg?.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/);
        if (m && (m[4] === undefined || Number(m[4]) > 0.1)) {
          return (Number(m[1]) * 0.299 + Number(m[2]) * 0.587 + Number(m[3]) * 0.114) < 140;
        }
      }
      if (typeof matchMedia === 'function') return matchMedia('(prefers-color-scheme: dark)').matches;
    } catch { /* default light */ }
    return false;
  }

  function applyTheme(node) {
    node?.setAttribute?.('data-al-theme', detectDarkTheme() ? 'dark' : 'light');
  }

  function ensureStyle() {
    if (!document.head || document.getElementById?.(STYLE_ID)) return;
    const style = styleNode = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      @keyframes al-spin { to { transform: rotate(360deg); } }
      @keyframes al-breathe { 50% { opacity: .35; } }
      [data-agentlane-activity], [data-agentlane-packet], [data-agentlane-notice] {
        --al-bg: #FCFBF9;
        --al-border: #EFEAE5;
        --al-warm: #F3EEE8;
        --al-hover: rgba(110, 90, 75, .07);
        --al-ink: #261E18;
        --al-title: #382F29;
        --al-secondary: #5C534B;
        --al-muted: #8A7F76;
        --al-faint: #A2978E;
        --al-green: #159E78;
        --al-orange: #D95F38;
        --al-amber: #E29B38;
        --al-amber-ink: #B97818;
        --al-berry: #C84B62;
        --al-sub-line: #E4DDD6;
        width: 100%;
        max-width: 100%;
        box-sizing: border-box;
        align-self: stretch;
        font-family: ${FONT};
        color: var(--al-ink);
      }
      [data-al-theme="dark"] {
        --al-bg: #1F1B18;
        --al-border: #362F2A;
        --al-warm: #292420;
        --al-hover: rgba(244, 239, 234, .07);
        --al-ink: #F4EFEA;
        --al-title: #EFE8E1;
        --al-secondary: #C8BDB4;
        --al-muted: #9D9187;
        --al-faint: #7E736A;
        --al-green: #24B88E;
        --al-orange: #E36D43;
        --al-amber: #F0B45A;
        --al-amber-ink: #F0B45A;
        --al-berry: #E6687E;
        --al-sub-line: #3C342E;
      }
      .al-activity {
        margin: 8px 0 6px;
        border: 1px solid var(--al-border);
        border-radius: 12px;
        padding: 10px 12px 8px;
        background: var(--al-bg);
        text-align: left;
      }
      .al-act-head {
        display: flex;
        justify-content: space-between;
        align-items: baseline;
        gap: 10px;
        margin-bottom: 7px;
      }
      .al-act-title {
        font-size: 12.5px;
        font-weight: 700;
        color: var(--al-title);
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
      }
      .al-act-meta {
        font-size: 11.5px;
        color: var(--al-muted);
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .al-comp {
        display: flex;
        gap: 2px;
        height: 5px;
        margin-bottom: 6px;
      }
      .al-comp i {
        display: block;
        border-radius: 999px;
        height: 100%;
        min-width: 6px;
      }
      .al-comp i.done { background: var(--al-green); }
      .al-comp i.busy { background: var(--al-orange); }
      .al-comp i.approval { background: var(--al-amber); }
      .al-comp i.error { background: var(--al-berry); }
      details.al-step {
        margin: 0;
        padding: 0;
        border: 0;
        border-radius: 8px;
        background: transparent;
      }
      details.al-step > summary {
        list-style: none;
        display: grid;
        grid-template-columns: 12px auto minmax(0, 1fr) auto auto 12px;
        align-items: center;
        gap: 9px;
        padding: 6px 6px;
        border-radius: 8px;
        cursor: pointer;
        font-size: 13px;
        line-height: 1.45;
        color: var(--al-ink);
        transition: background-color 0.12s ease;
        user-select: none;
      }
      details.al-step > summary::-webkit-details-marker { display: none; }
      details.al-step > summary:hover,
      details.al-step[open] > summary {
        background: var(--al-hover);
      }
      .al-sq {
        width: 7px;
        height: 7px;
        border-radius: 1.5px;
        justify-self: center;
        flex-shrink: 0;
        display: inline-block;
        background: var(--al-green);
      }
      .al-sq.done { background: var(--al-green); }
      .al-sq.busy { background: var(--al-orange); animation: al-breathe 1.2s ease-in-out infinite; }
      .al-sq.approval { background: var(--al-amber); animation: al-breathe 1.3s ease-in-out infinite; }
      .al-sq.error { background: var(--al-berry); }
      .al-st-verb {
        font-weight: 600;
        color: var(--al-ink);
        white-space: nowrap;
      }
      .al-st-target {
        font: 12px/1.4 ${MONO};
        color: var(--al-secondary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
      }
      .al-st-target-text {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        min-width: 0;
      }
      .al-ext {
        font: 700 9.5px/1 ${MONO};
        letter-spacing: 0.02em;
        flex-shrink: 0;
      }
      .al-st-status {
        font-size: 12px;
        color: var(--al-muted);
        white-space: nowrap;
        text-align: right;
      }
      .al-st-status.amber { color: var(--al-amber-ink); font-weight: 600; }
      .al-st-status.berry { color: var(--al-berry); font-weight: 600; }
      .al-st-status.orange { color: var(--al-orange); font-weight: 600; }
      .al-st-time {
        font-size: 12px;
        color: var(--al-faint);
        min-width: 34px;
        text-align: right;
        font-variant-numeric: tabular-nums;
      }
      .al-caret {
        width: 12px;
        height: 12px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: var(--al-faint);
        transition: transform 0.15s ease;
        flex-shrink: 0;
      }
      .al-caret svg { width: 12px; height: 12px; display: block; }
      details.al-step[open] > summary .al-caret { transform: rotate(90deg); }
      .al-icon {
        width: 12px;
        height: 12px;
        flex-shrink: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .al-icon svg { width: 12px; height: 12px; display: block; }
      .al-icon.al-spin svg { animation: al-spin 1.1s linear infinite; }
      .al-drawer {
        margin: 2px 6px 8px 27px;
        display: flex;
        flex-direction: column;
        gap: 6px;
        font-size: 12.5px;
        line-height: 1.55;
        overflow-wrap: anywhere;
      }
      .al-step-note {
        font-size: 12px;
        line-height: 1.55;
        color: var(--al-secondary);
        padding: 4px 8px;
        border-left: 2px solid var(--al-sub-line);
      }
      .al-out-line {
        margin: 0;
        padding: 8px 10px;
        border-radius: 8px;
        background: var(--al-warm);
        font: 11.5px/1.65 ${MONO};
        color: var(--al-secondary);
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        max-height: 114px;
        overflow: auto;
      }
      .al-err-line {
        font-size: 12px;
        color: var(--al-berry);
      }
      .al-meta {
        font-size: 11.5px;
        color: var(--al-muted);
      }
      .al-drawer-links {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 12px;
        font-size: 11.5px;
        color: var(--al-muted);
      }
      .al-link-btn {
        border: 0;
        padding: 0;
        background: transparent;
        font: inherit;
        color: var(--al-muted);
        cursor: pointer;
        transition: color 0.12s ease;
      }
      .al-link-btn:hover,
      .al-link-btn.active {
        color: var(--al-ink);
      }
      .al-link-btn.active {
        font-weight: 600;
      }
      .al-kv {
        font: 11px/1.4 ${MONO};
        color: var(--al-faint);
      }
      .al-sub-panel {
        margin-top: 2px;
        padding: 8px 10px;
        border-radius: 8px;
        background: var(--al-warm);
        border-left: 2px solid var(--al-sub-line);
      }
      .al-sub-panel pre {
        margin: 0;
        font: 11.5px/1.6 ${MONO};
        color: var(--al-secondary);
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        max-height: 210px;
        overflow: auto;
      }
      .al-sub-panel ol {
        margin: 0;
        padding-left: 16px;
        font-size: 11.5px;
        line-height: 1.6;
        color: var(--al-muted);
      }
      .al-sub-panel p {
        margin: 0 0 4px;
        font-size: 11px;
        color: var(--al-muted);
      }
      [data-agentlane-packet] {
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        margin: 1px 0;
        padding: 0;
      }
      [data-agentlane-packet][hidden],
      [data-agentlane-notice][hidden] {
        display: none !important;
      }
      [data-agentlane-packet][data-al-align="left"] {
        align-items: flex-start;
      }
      [data-agentlane-packet] > button {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 3px 8px;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--al-faint);
        font-family: ${FONT};
        font-size: 11.5px;
        line-height: 1.45;
        cursor: pointer;
        transition: color 0.12s ease, background-color 0.12s ease;
      }
      [data-agentlane-packet] > button:hover {
        color: var(--al-secondary);
        background: var(--al-hover);
      }
      .al-packet-raw {
        margin: 3px 0 6px;
        max-width: 82%;
        font: 11px/1.6 ${MONO};
        background: var(--al-warm);
        padding: 8px 12px;
        border-radius: 10px;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        color: var(--al-muted);
        max-height: 240px;
        overflow: auto;
        text-align: left;
      }
      [data-agentlane-packet-source="1"] {
        position: absolute !important;
        width: 1px !important;
        height: 1px !important;
        margin: 0 !important;
        padding: 0 !important;
        overflow: hidden !important;
        clip-path: inset(50%) !important;
        opacity: 0 !important;
        pointer-events: none !important;
      }
      [data-agentlane-notice] {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 6px;
        margin: 2px 0 4px;
        padding: 2px 2px;
        font-size: 11.5px;
        line-height: 1.5;
        color: var(--al-faint);
      }
      [data-agentlane-notice][data-al-align="left"] {
        justify-content: flex-start;
      }
      [data-agentlane-notice] .al-icon {
        color: var(--al-orange);
      }
      .conversation-container:has([data-agentlane-activity]) {
        margin-bottom: 0 !important;
        padding-bottom: 0 !important;
        min-height: 0 !important;
      }
      .conversation-container:has([data-agentlane-activity]) model-response {
        margin-bottom: 0 !important;
        padding-bottom: 0 !important;
      }
      .conversation-container:has([data-agentlane-packet]),
      .conversation-container:has([data-agentlane-notice]) {
        margin-top: 0 !important;
        padding-top: 0 !important;
      }
      .markdown-main-panel response-element:has([data-agentlane-hidden-block="1"]):not(:has(p, ul, ol, h1, h2, h3, blockquote)),
      .markdown-main-panel > div:has(> [data-agentlane-hidden-block="1"]):not(:has(p, ul, ol, h1, h2, h3, blockquote)),
      [data-response-body] > div:has(> [data-agentlane-hidden-block="1"]):not(:has(p, ul, ol, h1, h2, h3, blockquote)) {
        display: none !important;
      }
      .markdown-main-panel:has([data-agentlane-hidden-block="1"]) p:last-of-type {
        margin-bottom: 0 !important;
      }
    `;
    document.head.append(style);
  }

  function makeIcon(name, spinning = false, cls = 'al-icon', color = 'currentColor') {
    const wrap = document.createElement('span');
    wrap.className = spinning ? `${cls} al-spin` : cls;
    wrap.setAttribute('aria-hidden', 'true');
    if (typeof document.createElementNS === 'function') {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', color);
      svg.setAttribute('stroke-width', name === 'lane' ? '2.2' : '1.9');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', ICON_PATHS[name] || ICON_PATHS.check);
      svg.append(path);
      wrap.append(svg);
    }
    return wrap;
  }

  function makeExtBadge(filePath) {
    const ext = String(filePath || '').split('.').pop()?.toLowerCase();
    const match = ext && EXT_BADGES[ext];
    if (!match) return null;
    const span = document.createElement('span');
    span.className = 'al-ext';
    span.textContent = match[0];
    span.style.color = match[1];
    return span;
  }

  function spanText(className, text) {
    const el = document.createElement('span');
    if (className) el.className = className;
    el.textContent = text;
    return el;
  }

  function formatBytes(len) {
    if (len < 1024) return `${len} B`;
    return `${(len / 1024).toFixed(1)} KB`;
  }

  function formatMs(ms) {
    if (!(ms > 0)) return '';
    return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
  }

  function parseJson(text) {
    if (typeof text !== 'string' || !text.trim()) return null;
    try { return JSON.parse(text); } catch { return null; }
  }

  function durationMs(record) {
    const list = record.transitions || [];
    if (list.length < 2) return 0;
    const start = list[0]?.at, end = list.at(-1)?.at;
    return typeof start === 'number' && typeof end === 'number' && end > start ? end - start : 0;
  }

  function previewTextForRecord(record) {
    const parsed = parseJson(record.result);
    if (!parsed) {
      if (record.result) {
        const raw = String(record.result).trim();
        return raw.length > 320 ? raw.slice(0, 320) + '…' : raw;
      }
      return '';
    }
    if (record.tool === 'command/exec') {
      const out = [parsed.stdout, parsed.stderr].filter(Boolean).join('\n').trim();
      return out.length > 360 ? out.slice(0, 360) + '…' : out;
    }
    if (record.tool === 'fs/readFile' && typeof parsed.text === 'string') {
      const snippet = parsed.text.trim();
      return snippet.length > 320 ? snippet.slice(0, 320) + '…' : snippet;
    }
    if (record.tool === 'fs/readDirectory' && Array.isArray(parsed.entries)) {
      const list = parsed.entries.slice(0, 8)
        .map(e => typeof e === 'string' ? e : `${e.fileName || e.name || ''}${(e.isDirectory || e.type === 'directory') ? '/' : ''}`)
        .filter(Boolean)
        .join('\n');
      if (!list) return '';
      return parsed.entries.length > 8 ? `${list}\n… 共 ${parsed.entries.length} 项` : list;
    }
    if (record.tool === 'fs/writeFile' && parsed.verified === true) {
      return '写入完成并已核验 ✓';
    }
    if (record.tool === 'capabilities/list') {
      const lines = [];
      if (parsed.builtins?.length) lines.push(`内置工具: ${parsed.builtins.join(', ')}`);
      for (const s of parsed.skills || []) lines.push(`Skill: ${s.name} (${s.status})`);
      for (const m of parsed.mcp || []) lines.push(`MCP: ${m.server}/${m.tool} (${m.status})`);
      return lines.join('\n');
    }
    if (record.tool === 'skills/read' && typeof parsed.instructions === 'string') {
      const snippet = parsed.instructions.trim();
      return snippet.length > 260 ? snippet.slice(0, 260) + '…' : snippet;
    }
    if (record.result) {
      const raw = String(record.result).trim();
      return raw.length > 300 ? raw.slice(0, 300) + '…' : raw;
    }
    return '';
  }

  function renderStepDrawer(card, record, commentary = '') {
    const container = card.body;
    container.replaceChildren();
    if (commentary) {
      const note = document.createElement('div');
      note.className = 'al-step-note';
      note.textContent = commentary;
      container.append(note);
    }
    const preview = previewTextForRecord(record);
    if (preview) {
      const pre = document.createElement('pre');
      pre.className = 'al-out-line';
      pre.textContent = preview;
      container.append(pre);
    }
    if (record.error) {
      const errRow = document.createElement('div');
      errRow.className = 'al-err-line';
      errRow.textContent = `错误 · ${record.error}`;
      container.append(errRow);
    }
    if (!record.result && !record.error && record.status === 'running') {
      container.append(spanText('al-meta', '工具尚未返回输出；结果会在执行结束后显示。'));
    }

    const links = document.createElement('div');
    links.className = 'al-drawer-links';
    const panel = document.createElement('div');
    panel.className = 'al-sub-panel';
    panel.hidden = true;

    const tabs = [];
    if (record.result) {
      tabs.push({
        id: 'result',
        label: record.truncated ? '完整结果（前 16000 字）›' : '完整结果 ›',
        render(box) {
          const pre = document.createElement('pre');
          pre.textContent = record.result;
          box.append(pre);
        },
      });
    }
    if (record.arguments !== undefined) {
      tabs.push({
        id: 'args',
        label: '调用参数 ›',
        render(box) {
          const meta = document.createElement('p');
          meta.textContent = `工具：${record.tool} · 调用 ID：${record.taskId}`;
          const pre = document.createElement('pre');
          pre.textContent = typeof record.arguments === 'string' ? record.arguments : JSON.stringify(record.arguments, null, 2);
          box.append(meta, pre);
        },
      });
    }
    if (record.transitions?.length) {
      tabs.push({
        id: 'timeline',
        label: '状态时间线 ›',
        render(box) {
          const list = document.createElement('ol');
          for (const event of record.transitions) {
            const item = document.createElement('li');
            item.textContent = `${new Date(event.at).toLocaleTimeString([], { hour12: false })}  ${labels[event.status] || event.status}`;
            list.append(item);
          }
          box.append(list);
        },
      });
    }

    const btns = [];
    function syncPanel() {
      const active = tabs.find(t => t.id === card.activeTab) || null;
      if (!active) card.activeTab = '';
      for (const { btn, id } of btns) btn.classList?.toggle?.('active', id === card.activeTab);
      panel.replaceChildren();
      panel.hidden = !active;
      if (active) active.render(panel);
    }

    for (const tab of tabs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'al-link-btn';
      btn.textContent = tab.label;
      btn.addEventListener('click', event => {
        event?.stopPropagation();
        card.activeTab = card.activeTab === tab.id ? '' : tab.id;
        syncPanel();
      });
      btns.push({ btn, id: tab.id });
      links.append(btn);
    }
    links.append(spanText('al-kv', `${record.tool} · ${String(record.taskId || '').slice(0, 8)}…`));
    container.append(links, panel);
    syncPanel();
  }

  function referenceBox(site, el) {
    const parent = el?.parentElement;
    if (!parent?.getBoundingClientRect) return null;
    const parentRect = parent.getBoundingClientRect();
    if (!parentRect || parentRect.width < 120) return null;
    const pStyle = typeof getComputedStyle === 'function' ? getComputedStyle(parent) : null;
    const parentOrigin = parentRect.left + (parseFloat(pStyle?.paddingLeft || '0') || 0) + (parseFloat(pStyle?.borderLeftWidth || '0') || 0);
    const parentInnerW = parentRect.width - (parseFloat(pStyle?.paddingLeft || '0') || 0) - (parseFloat(pStyle?.paddingRight || '0') || 0);
    const firstReply = site.assistantReplies(document)?.[0];
    const candidates = [
      parent.querySelector?.('model-response message-content .markdown-main-panel p'),
      parent.querySelector?.('model-response message-content .markdown-main-panel > *'),
      parent.querySelector?.('model-response .presented-response-container'),
      parent.querySelector?.('model-response message-content'),
      firstReply?.querySelector?.('p'),
      firstReply?.querySelector?.(':scope > *'),
      firstReply,
      scopeOf(site).querySelector?.(site.composerSelector),
    ].filter(Boolean);
    let best = null;
    for (const node of candidates) {
      const r = node.getBoundingClientRect?.();
      if (!r || r.width < 160 || r.height < 8) continue;
      const cs = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null;
      const padL = parseFloat(cs?.paddingLeft || '0') || 0;
      const padR = parseFloat(cs?.paddingRight || '0') || 0;
      const contentLeft = r.left + padL;
      const contentWidth = r.width - padL - padR;
      if (contentWidth < 160) continue;
      const left = Math.max(0, Math.round(contentLeft - parentOrigin));
      const width = Math.min(Math.round(contentWidth), Math.max(160, Math.round(parentInnerW - left)));
      if (left > 0) return { left, width };
      if (!best) best = { left, width };
    }
    return best;
  }

  function alignElement(site, el) {
    if (!el?.style) return;
    const box = referenceBox(site, el);
    if (!box) return;
    el.style.alignSelf = 'flex-start';
    el.style.marginLeft = `${box.left}px`;
    el.style.marginRight = '0';
    el.style.width = `${box.width}px`;
    el.style.maxWidth = `${box.width}px`;
  }

  function restoreTurnGap(turn) {
    const saved = adjustedTurns.get(turn);
    if (!saved) return;
    if (saved.value) turn.style.setProperty('margin-top', saved.value, saved.priority);
    else turn.style.removeProperty('margin-top');
    adjustedTurns.delete(turn);
  }

  function tightenTurnGaps() {
    const active = new Set();
    for (const act of activities.values()) {
      const turn1 = act.node?.closest?.('.conversation-container');
      let next = turn1?.nextElementSibling;
      while (next?.matches?.('.conversation-container') && next.getAttribute?.('data-agentlane-merged-turn') === '1') {
        next = next.nextElementSibling;
      }
      if (!next?.matches?.('.conversation-container')) continue;
      const target = next.querySelector?.('[data-agentlane-packet]:not([hidden]), [data-agentlane-notice]:not([hidden])');
      if (!act.node.getBoundingClientRect || !target?.getBoundingClientRect) continue;
      active.add(next);
      if (!adjustedTurns.has(next)) {
        adjustedTurns.set(next, {
          value: next.style.getPropertyValue('margin-top'),
          priority: next.style.getPropertyPriority('margin-top'),
        });
      } else {
        const saved = adjustedTurns.get(next);
        if (saved.value) next.style.setProperty('margin-top', saved.value, saved.priority);
        else next.style.removeProperty('margin-top');
      }
      const targetRect = target.getBoundingClientRect();
      const rawGap = Math.round(targetRect.top - act.node.getBoundingClientRect().bottom);
      if (targetRect.height > 0 && rawGap > 8 && rawGap < 180) {
        const currentMargin = typeof getComputedStyle === 'function' ? (parseFloat(getComputedStyle(next).marginTop) || 0) : 0;
        next.style.setProperty('margin-top', `${Math.round(currentMargin - (rawGap - 4))}px`, 'important');
      } else {
        restoreTurnGap(next);
      }
    }
    for (const turn of [...adjustedTurns.keys()]) {
      if (!turn.isConnected || !active.has(turn)) restoreTurnGap(turn);
    }
  }

  function alignAll() {
    const site = activeSite();
    if (!site) return;
    for (const act of activities.values()) {
      applyTheme(act.node);
      alignElement(site, act.node);
    }
    for (const entry of folded.values()) {
      applyTheme(entry.control);
      alignElement(site, entry.control);
    }
    if (noticeNode?.isConnected) {
      applyTheme(noticeNode);
      alignElement(site, noticeNode);
    }
    tightenTurnGaps();
  }

  function visible(entry, show) {
    if (!show) entry.anchor.style.setProperty('display', 'none', 'important');
    else if (entry.display) entry.anchor.style.setProperty('display', entry.display, entry.priority);
    else entry.anchor.style.removeProperty('display');
  }

  function release(entry) {
    entry.anchor.removeAttribute?.('data-agentlane-packet-source');
    visible(entry, true); entry.control.remove();
    if (entry.ownedId && entry.anchor.getAttribute('id') === entry.ownedId) entry.anchor.removeAttribute('id');
    folded.delete(entry.anchor);
  }

  function hideCodeBlock(taskId, block) {
    if (!block?.style?.setProperty || hiddenBlocks.has(taskId)) return;
    const entry = {
      anchor: block,
      display: block.style.getPropertyValue('display'),
      priority: block.style.getPropertyPriority('display'),
    };
    block.setAttribute?.('data-agentlane-hidden-block', '1');
    visible(entry, false);
    hiddenBlocks.set(taskId, entry);
  }

  function restoreCodeBlock(taskId) {
    const entry = hiddenBlocks.get(taskId);
    if (!entry) return;
    entry.anchor.removeAttribute?.('data-agentlane-hidden-block');
    visible(entry, true);
    hiddenBlocks.delete(taskId);
  }

  function hideMergedTurn(node) {
    if (!node?.style?.setProperty || hiddenTurns.has(node)) return;
    const entry = {
      anchor: node,
      display: node.style.getPropertyValue('display'),
      priority: node.style.getPropertyPriority('display'),
    };
    node.setAttribute?.('data-agentlane-merged-turn', '1');
    visible(entry, false);
    hiddenTurns.set(node, entry);
  }

  function restoreMergedTurn(node) {
    const entry = hiddenTurns.get(node);
    if (!entry) return;
    entry.anchor.removeAttribute?.('data-agentlane-merged-turn');
    visible(entry, true);
    hiddenTurns.delete(node);
  }

  const clear = () => {
    for (const act of activities.values()) act.node.remove();
    activities.clear();
    stepCards.clear();
    for (const id of [...hiddenBlocks.keys()]) restoreCodeBlock(id);
    for (const node of [...hiddenTurns.keys()]) restoreMergedTurn(node);
    for (const entry of [...folded.values()]) release(entry);
    for (const turn of [...adjustedTurns.keys()]) restoreTurnGap(turn);
    noticeNode?.remove();
    noticeNode = null;
    styleNode?.remove?.();
    styleNode = null;
  };

  function matchPacket(site, body, records, connectionId) {
    for (const text of site.userTexts(body)) {
      const intro = text.match(/^【AgentLane \d+(?:\.\d+){1,2} 本地工具已连接 · ([0-9a-f-]{36})】 你是唯一负责推理的网页 AI。/i);
      const result = text.match(/^【AgentLane · 本地工具结果 · ([0-9a-f-]{36})】 调用：([0-9a-f-]{36}) 状态：(completed|failed|cancelled)\b/i);
      if (intro && connectionId && intro[1].toLowerCase() === connectionId.toLowerCase()) {
        return { kind: 'intro', id: intro[1], marker: intro[0], label: '本对话已附带 AgentLane 本地工具协议' };
      }
      if (result) {
        const matchedRecord = records.find(record => record.requestId === result[1] && record.taskId === result[2]);
        if (matchedRecord) {
          const verb = names[matchedRecord.tool] || '执行结果';
          return { kind: 'result', id: result[1], taskId: result[2], status: result[3], marker: result[0], label: `已回传 · ${verb}`, record: matchedRecord };
        }
      }
    }
    return null;
  }

  function compact(site, records, connectionId) {
    if (!/^[0-9a-f-]{36}$/i.test(connectionId || '')) { for (const entry of [...folded.values()]) release(entry); return; }
    for (const entry of [...folded.values()]) {
      if (!entry.anchor.isConnected || !entry.body.isConnected || !entry.control.isConnected || !site.userTexts(entry.body).some(text => text.startsWith(entry.marker))) release(entry);
    }
    const leftAlign = site.id === 'gemini';
    for (const body of scopeOf(site).querySelectorAll(site.userMessageSelector)) {
      const packet = matchPacket(site, body, records, connectionId);
      if (!packet) continue;
      const anchor = site.packetAnchor(body);
      const existing = folded.get(anchor);
      if (existing) {
        if (packet.record) existing.packet.record = packet.record;
        existing.update();
        continue;
      }
      const control = document.createElement('div'), button = document.createElement('button'), rawBox = document.createElement('pre');
      rawBox.className = 'al-packet-raw';
      const existingId = anchor.getAttribute('id'), ownedId = existingId ? null : `agentlane-message-${packet.id}-${++sequence}`;
      if (ownedId) anchor.setAttribute('id', ownedId);
      control.setAttribute('data-agentlane-packet', packet.id);
      if (leftAlign) control.setAttribute('data-al-align', 'left');
      control.style.cssText = leftAlign
        ? 'width:100%;max-width:100%;align-self:stretch;text-align:left;margin:2px 0'
        : 'width:100%;max-width:100%;align-self:stretch;margin:1px 0';
      applyTheme(control);
      button.setAttribute('type', 'button');
      button.setAttribute('aria-controls', existingId || ownedId);
      const rawPacketText = () => String(body.innerText || body.textContent || anchor.textContent || '').trim();
      const entry = {
        anchor, body, control, rawBox, packet, ownedId, marker: packet.marker,
        display: anchor.style.getPropertyValue('display'), priority: anchor.style.getPropertyPriority('display'), expanded: false,
        update() {
          visible(entry, entry.expanded);
          if (entry.expanded) {
            anchor.setAttribute?.('data-agentlane-packet-source', '1');
            rawBox.textContent = rawPacketText();
            if (rawBox.parentElement !== control) control.append(rawBox);
          } else {
            anchor.removeAttribute?.('data-agentlane-packet-source');
            rawBox.remove();
          }
          button.setAttribute('aria-expanded', String(entry.expanded));
          button.replaceChildren();
          const sizeText = packet.kind === 'result' && packet.record?.result ? ` ${formatBytes(packet.record.result.length)}` : '';
          const label = document.createElement('span');
          label.textContent = `${packet.label}${sizeText} · ${entry.expanded ? '收起' : '展开原文'}`;
          button.append(makeIcon(packet.kind === 'intro' ? 'lane' : 'reply', false, 'al-icon', packet.kind === 'intro' ? '#D95F38' : 'currentColor'), label);
        },
      };
      button.addEventListener('click', event => { event?.stopPropagation(); entry.expanded = !entry.expanded; entry.update(); alignAll(); });
      control.append(button);
      anchor.insertAdjacentElement('beforebegin', control);
      folded.set(anchor, entry);
      entry.update();
    }
  }

  function targetLabel(args) {
    if (!args || typeof args !== 'object') return '';
    if (typeof args.path === 'string' && args.path) return args.path;
    if (Array.isArray(args.command)) return args.command.join(' ');
    if (typeof args.name === 'string' && args.name) return args.name;
    if (typeof args.server === 'string' && typeof args.tool === 'string') return `${args.server}/${args.tool}`;
    return '';
  }

  function stateForRecord(record) {
    if (BUSY_STATES.has(record.status)) return 'busy';
    if (record.status === 'waiting_for_approval') return 'approval';
    if (ERROR_STATES.has(record.status) || record.delivery === 'blocked') return 'error';
    return 'done';
  }

  function stepStatusText(record) {
    if (record.delivery === 'blocked') return '回传被阻止';
    if (record.delivery === 'unknown') return '回传待确认';
    if (record.status === 'completed') {
      const base = record.delivery === 'delivered' ? '已回传' : '等待回传';
      return record.notice ? `${base} · ${record.notice}` : base;
    }
    const base = labels[record.status] || record.status;
    return record.notice ? `${base} · ${record.notice}` : base;
  }

  function isBetween(a, mid, b) {
    if (!a || !mid || !b || mid === a || mid === b) return false;
    if (typeof a.compareDocumentPosition === 'function' && typeof mid.compareDocumentPosition === 'function') {
      const FOLLOWING = 4;
      return !!(a.compareDocumentPosition(mid) & FOLLOWING) && !!(mid.compareDocumentPosition(b) & FOLLOWING);
    }
    const parent = a.parentElement;
    if (parent && parent === mid.parentElement && parent === b.parentElement) {
      const idxA = parent.children.indexOf(a);
      const idxM = parent.children.indexOf(mid);
      const idxB = parent.children.indexOf(b);
      return idxA >= 0 && idxM > idxA && idxM < idxB;
    }
    return false;
  }

  function inContainer(container, node) {
    if (!container || !node) return false;
    if (typeof container.contains === 'function') return container.contains(node);
    for (let cur = node; cur; cur = cur.parentElement) if (cur === container) return true;
    return false;
  }

  function mergedTurnNodes(site, anchor, noticeTarget) {
    if (site.id === 'gemini') {
      const turn = anchor?.closest?.('.conversation-container');
      if (turn && typeof turn.querySelectorAll === 'function' && !inContainer(turn, noticeTarget)) {
        const queries = [...turn.querySelectorAll('user-query')];
        const responses = [...turn.querySelectorAll('model-response')];
        const allQueriesFolded = queries.every(q => folded.has(q));
        const hasVisiblePacket = [...folded.values()].some(e => !e.control.hidden && inContainer(turn, e.control));
        const hasOtherReply = responses.some(r => r !== anchor);
        if (allQueriesFolded && !hasVisiblePacket && !hasOtherReply) return [anchor, turn];
      }
      return [anchor];
    }
    let best = anchor;
    let cur = anchor?.parentElement;
    for (let depth = 0; cur && depth < 12; depth++, cur = cur.parentElement) {
      const tag = String(cur.tagName || '').toLowerCase();
      if (tag === 'body' || tag === 'main' || tag === 'html') break;
      if (cur.querySelector?.(site.userMessageSelector)) break;
      if (cur.querySelector?.('[data-agentlane-activity], [data-agentlane-packet]')) break;
      const replies = cur.querySelectorAll?.('[data-response-body], [data-message-author-role="assistant"]');
      if (replies && replies.length > 1) break;
      if (cur.parentElement?.getAttribute?.('data-spacing') === 'activity') {
        best = cur;
        break;
      }
      if (cur.matches?.('article, [data-virtualized-turn], [data-chatgpt-assistant-response], [data-message-author-role="assistant"]') ||
          cur.getAttribute?.('data-chatgpt-assistant-response') !== null ||
          cur.getAttribute?.('data-virtualized-turn') !== null) {
        best = cur;
      }
    }
    const nodes = [best];
    const prevSib = best?.previousElementSibling;
    if (prevSib &&
        prevSib.querySelector?.('[data-turn-disclosure-button]') &&
        !prevSib.querySelector?.(site.userMessageSelector) &&
        !prevSib.querySelector?.('[data-agentlane-activity], [data-agentlane-packet]')) {
      nodes.push(prevSib);
    }
    const turnScope = best?.closest?.('[data-virtualized-turn]') || best?.closest?.('[data-turn-key]') || best?.closest?.('[data-talvt-turn-state]');
    if (turnScope && !turnScope.querySelector?.('[data-agentlane-activity]')) {
      for (const actions of turnScope.querySelectorAll?.('.turn-action-controls') || []) {
        if (!actions.querySelector?.(site.userMessageSelector) && !actions.querySelector?.('[data-agentlane-activity], [data-agentlane-packet]')) {
          nodes.push(actions);
        }
      }
    }
    return nodes;
  }

  function groupHeadingInfo(items) {
    if (items.some(m => m.record.status === 'waiting_for_approval')) return { state: 'approval', text: '等待授权' };
    if (items.some(m => BUSY_STATES.has(m.record.status))) return { state: 'busy', text: '执行中' };
    if (items.some(m => m.record.delivery === 'blocked')) return { state: 'error', text: '回传受阻' };
    if (items.some(m => ERROR_STATES.has(m.record.status))) return { state: 'error', text: '执行异常' };
    return { state: 'done', text: '已完成' };
  }

  function renderStepNode(record, mergedCommentary = '') {
    let card = stepCards.get(record.taskId);
    if (!card) {
      const node = document.createElement('details');
      node.className = 'al-step';
      node.setAttribute('data-agentlane-progress', record.taskId);
      node.setAttribute('aria-label', 'AgentLane 本地工具执行记录');
      const summary = document.createElement('summary');
      summary.setAttribute('aria-live', 'polite');
      const body = document.createElement('div');
      body.className = 'al-drawer';
      node.append(summary, body);
      card = { node, summary, body, signature: '', activeTab: '' };
      stepCards.set(record.taskId, card);
    }
    const signature = JSON.stringify([record, mergedCommentary]);
    if (card.signature !== signature) {
      card.signature = signature;
      const state = stateForRecord(record);
      card.node.setAttribute('data-al-state', state);
      const target = targetLabel(record.arguments);
      const duration = formatMs(durationMs(record));
      const statusTone = state === 'approval' ? ' amber' : state === 'error' ? ' berry' : state === 'busy' ? ' orange' : '';

      const sq = spanText(`al-sq ${state}`, '');
      sq.setAttribute('aria-hidden', 'true');
      const verbEl = spanText('al-st-verb', names[record.tool] || record.tool);
      const targetEl = document.createElement('span');
      targetEl.className = 'al-st-target';
      if (record.tool === 'fs/readFile' || record.tool === 'fs/writeFile') {
        const badge = makeExtBadge(target);
        if (badge) targetEl.append(badge);
      }
      if (target) targetEl.append(spanText('al-st-target-text', target.slice(0, 100)));
      const statusEl = spanText(`al-st-status${statusTone}`, stepStatusText(record));
      const timeEl = spanText('al-st-time', duration);

      card.summary.replaceChildren();
      card.summary.append(sq, verbEl, targetEl, statusEl, timeEl, makeIcon('chevron', false, 'al-caret'));
      renderStepDrawer(card, record, mergedCommentary);
    }
    return card.node;
  }

  function render(records, connectionId, { anchorId, notice } = {}) {
    const site = activeSite();
    if (!site) return;
    ensureStyle();
    compact(site, records, connectionId);

    const leftAlign = site.id === 'gemini';
    const userBodies = [...scopeOf(site).querySelectorAll(site.userMessageSelector)];
    const userBody = notice && anchorId && !records.some(record => record.notice) && userBodies
      .find(body => site.userAnchor(body)?.id === anchorId);
    const user = userBody ? site.noticeAnchor(userBody) : null;
    let noticeTarget = user;

    const present = new Set(records.map(r => r.taskId));
    for (const id of [...stepCards.keys()]) {
      if (!present.has(id)) {
        stepCards.get(id)?.node.remove();
        stepCards.delete(id);
        restoreCodeBlock(id);
      }
    }

    // Match each record to its assistant DOM node, then sort in true page (DOM) order.
    const replies = site.assistantReplies(document);
    const matchedItems = [];
    for (const record of records) {
      let matched = null;
      for (let replyIndex = 0; replyIndex < replies.length; replyIndex++) {
        const node = replies[replyIndex];
        const extracted = site.extractReply ? site.extractReply(node) : { text: site.replyText(node), commentary: '', codeBlock: null };
        const call = extracted.text.trim().match(/(?:^|\n)(?:```[^\n]*\n)?AGENTLANE_TOOL\b(?: ([0-9a-f-]{36})(?=\s|$))?/i);
        if (call && (record.taskId === 'invalid' ? !call[1] : call[1]?.toLowerCase() === record.taskId)) {
          matched = { record, node, replyIndex, anchor: site.cardAnchor(node), codeBlock: extracted.codeBlock, commentary: String(extracted.commentary || '').trim() };
          break;
        }
      }
      if (!matched) continue;
      if (matched.codeBlock && record.status !== 'not_executed') hideCodeBlock(record.taskId, matched.codeBlock);
      else restoreCodeBlock(record.taskId);
      matchedItems.push(matched);
    }
    matchedItems.sort((a, b) => a.replyIndex - b.replyIndex);

    // Ordinary (non-AgentLane-packet) user messages split activity groups.
    const ordinaryUsers = userBodies.filter(body => !folded.has(site.packetAnchor(body)) && !matchPacket(site, body, records, connectionId));

    // Partition consecutive tool steps within the same user turn into one burst activity group.
    const groups = [];
    for (const item of matchedItems) {
      const prevGroup = groups.at(-1);
      const prev = prevGroup?.at(-1);
      const canMerge = prev &&
        item.record.status !== 'not_executed' &&
        !ordinaryUsers.some(u => isBetween(prev.node, u, item.node));
      if (canMerge) prevGroup.push(item);
      else groups.push([item]);
    }

    const activeGroupIds = new Set();
    const shouldHideTurns = new Set();

    for (const group of groups) {
      const first = group[0];
      const groupId = first.record.taskId;
      activeGroupIds.add(groupId);

      let act = activities.get(groupId);
      if (!act || !act.node.isConnected || act.anchor !== first.anchor) {
        act?.node.remove();
        const node = document.createElement('div');
        node.className = 'al-activity';
        node.setAttribute('data-agentlane-activity', groupId);
        node.style.cssText = 'width:100%;max-width:100%;align-self:stretch;text-align:left;margin:8px 0 6px';
        const head = document.createElement('div');
        head.className = 'al-act-head';
        const comp = document.createElement('div');
        comp.className = 'al-comp';
        const stepsWrap = document.createElement('div');
        stepsWrap.className = 'al-steps';
        node.append(head, comp, stepsWrap);
        first.anchor.insertAdjacentElement('afterend', node);
        act = { node, anchor: first.anchor, head, comp, stepsWrap, headSig: '' };
        activities.set(groupId, act);
      }
      applyTheme(act.node);

      const info = groupHeadingInfo(group);
      const returnedCount = group.filter(m => m.record.delivery === 'delivered').length;
      const totalMs = group.reduce((sum, m) => sum + durationMs(m.record), 0);
      const totalText = formatMs(totalMs);
      const compData = group.map(m => ({
        state: stateForRecord(m.record),
        weight: Math.min(6, Math.max(1, Math.round(durationMs(m.record) / 350) || 1)),
      }));
      const headSig = JSON.stringify([info, group.length, returnedCount, totalText, compData]);
      if (act.headSig !== headSig) {
        act.headSig = headSig;
        act.head.replaceChildren();
        const title = document.createElement('span');
        title.className = 'al-act-title';
        const sq = spanText(`al-sq ${info.state}`, '');
        sq.setAttribute('aria-hidden', 'true');
        title.append(sq, spanText('', `AgentLane 本地操作 · ${info.text}`));
        const meta = spanText('al-act-meta', `${group.length} 步 · ${returnedCount} 已回传${totalText ? ` · 总耗时 ${totalText}` : ''}`);
        act.head.append(title, meta);

        act.comp.replaceChildren();
        for (const seg of compData) {
          const bar = document.createElement('i');
          bar.className = seg.state;
          bar.style.flex = String(seg.weight);
          act.comp.append(bar);
        }
      }

      // Mount / preserve step <details> nodes in exact order without losing .open state.
      const desiredNodes = group.map((m, idx) => renderStepNode(m.record, idx > 0 ? m.commentary : ''));
      const sameOrder = act.stepsWrap.children.length === desiredNodes.length &&
        desiredNodes.every((n, idx) => act.stepsWrap.children[idx] === n);
      if (!sameOrder) {
        act.stepsWrap.replaceChildren();
        act.stepsWrap.append(...desiredNodes);
      }

      // Single-slot footer progression: show only the latest delivered packet while in progress,
      // and replace it with the final completion notice once all steps finish.
      const groupEntries = [];
      for (const m of group) {
        if (!m.record.requestId) continue;
        const entry = [...folded.values()].find(e => e.packet.kind === 'result' && e.packet.id === m.record.requestId && e.packet.taskId === m.record.taskId);
        if (entry?.control) groupEntries.push(entry);
      }
      const groupHasNotice = !!(userBody && groupEntries.some(e => e.body === userBody));
      let tail = act.node;
      for (let i = 0; i < groupEntries.length; i++) {
        const entry = groupEntries[i];
        const show = !groupHasNotice && i === groupEntries.length - 1;
        entry.control.hidden = !show;
        if (!show && entry.expanded) {
          entry.expanded = false;
          entry.update();
        }
        if (site.id === 'chatgpt') {
          if (entry.control.previousElementSibling !== tail) tail.insertAdjacentElement('afterend', entry.control);
          tail = entry.control;
        }
      }
      if (site.id === 'chatgpt' && groupHasNotice) noticeTarget = tail;

      // Reversibly collapse intermediate merged tool turns that have a matched codeBlock.
      for (let i = 1; i < group.length; i++) {
        const merged = group[i];
        if (merged.codeBlock) {
          for (const container of mergedTurnNodes(site, merged.anchor, noticeTarget)) {
            if (container && container !== first.anchor && !inContainer(container, act.node)) {
              shouldHideTurns.add(container);
            }
          }
        }
      }
    }

    for (const [id, act] of [...activities.entries()]) {
      if (!activeGroupIds.has(id)) {
        act.node.remove();
        activities.delete(id);
      }
    }
    for (const node of [...hiddenTurns.keys()]) {
      if (!shouldHideTurns.has(node)) restoreMergedTurn(node);
    }
    for (const node of shouldHideTurns) hideMergedTurn(node);

    if (!noticeTarget) noticeNode?.remove();
    else {
      if (!noticeNode) {
        noticeNode = document.createElement('p');
        noticeNode.setAttribute('role', 'status');
        noticeNode.setAttribute('data-agentlane-notice', '1');
        if (leftAlign) noticeNode.setAttribute('data-al-align', 'left');
        noticeNode.style.cssText = leftAlign
          ? 'width:100%;max-width:100%;align-self:stretch;text-align:left;margin:2px 0 4px'
          : 'width:100%;max-width:100%;align-self:stretch;margin:1px 0 2px';
      }
      applyTheme(noticeNode);
      if (noticeNode.previousElementSibling !== noticeTarget) noticeTarget.insertAdjacentElement('afterend', noticeNode);
      if (noticeNode.getAttribute('data-notice-text') !== notice) {
        noticeNode.setAttribute('data-notice-text', notice);
        noticeNode.replaceChildren();
        const isBusy = /正在|等待/.test(notice);
        const label = document.createElement('span');
        label.textContent = notice;
        noticeNode.append(makeIcon(isBusy ? 'spin' : 'lane', isBusy, 'al-icon', '#D95F38'), label);
      }
    }

    if (!resizeBound && typeof addEventListener === 'function') {
      resizeBound = true;
      addEventListener('resize', alignAll);
    }
    alignAll();
  }

  globalThis.AgentLaneProgress = { render, clear };
})();
