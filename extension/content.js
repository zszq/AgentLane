(() => {
  if (globalThis.__agentlaneLoaded === '0.8.0-alpha.8') return;
  globalThis.__agentlaneLoaded = '0.8.0-alpha.8';
  const { normalize, parseTask, sourceUrl, siteForUrl } = globalThis.AgentLaneProtocol;
  const site = siteForUrl(location.href, true);
  if (!site) return;
  const send = (action, params = {}) => chrome.runtime.sendMessage({ ...params, action });
  const root = () => site.root ? site.root(document) : document;
  const generating = () => !!root().querySelector(site.generatingSelector);
  let working = false, rerunPending = false, stopped = false, directStarting = false, displayedSource, observedReply, intent, introSkippedAnchor = null;
  let approvalHost = null, approvalFrame = null, approvalFrameLoaded = false, approvalHeight = 260, approvalResizeBound = false;
  let observer = null, observedRoot = null, domWakeTimer = null, recheckTimer = null, lastDeliveryFp = '';
  let bridgeState = { connected: false, introduced: false, taskActive: false, busy: false, delivery: false, introPending: false };
  const FAST_TOOL_RECHECK_MS = 180;
  const STABLE_REPLY_MS = 1500;
  const DOM_DEBOUNCE_MS = 25;
  const deliveryFingerprint = () => {
    const scope = root();
    const messages = [...scope.querySelectorAll(site.userMessageSelector)];
    const last = messages.at(-1);
    const id = site.userAnchor(last)?.id || '';
    const len = String(last?.textContent || '').length;
    return `${messages.length}:${id}:${len}`;
  };
  const clearDomTimers = () => {
    if (domWakeTimer !== null && typeof clearTimeout === 'function') clearTimeout(domWakeTimer);
    if (recheckTimer !== null && typeof clearTimeout === 'function') clearTimeout(recheckTimer);
    domWakeTimer = null;
    recheckTimer = null;
  };
  const scheduleTick = () => {
    if (stopped) return;
    if (working) { rerunPending = true; return; }
    void tick();
  };
  const scheduleRecheck = delayMs => {
    if (stopped || typeof setTimeout !== 'function') return;
    if (recheckTimer !== null && typeof clearTimeout === 'function') clearTimeout(recheckTimer);
    recheckTimer = setTimeout(() => {
      recheckTimer = null;
      if (!stopped) scheduleTick();
    }, Math.max(10, Math.ceil(delayMs)));
  };
  const onDomMutation = () => {
    if (stopped || domWakeTimer !== null || typeof setTimeout !== 'function') return;
    if (!bridgeState.delivery && !(bridgeState.taskActive && !bridgeState.busy)) return;
    domWakeTimer = setTimeout(() => {
      domWakeTimer = null;
      if (stopped) return;
      if (bridgeState.delivery) {
        if (deliveryFingerprint() !== lastDeliveryFp) { scheduleTick(); return; }
      }
      if (bridgeState.taskActive && !bridgeState.busy && !generating()) {
        const turn = userTurn();
        const reply = turn && site.latestReply(document, turn.node);
        if (reply && (turn.node.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING)) {
          const text = site.replyText(reply);
          if (text.trim() && (text !== observedReply?.text || turn.anchor.id !== observedReply?.anchorId)) {
            scheduleTick();
          }
        }
      }
    }, DOM_DEBOUNCE_MS);
  };
  const syncObserver = () => {
    if (stopped || typeof MutationObserver !== 'function') return;
    const needed = !!(bridgeState.delivery || (bridgeState.taskActive && !bridgeState.busy));
    if (!needed) {
      if (observer) { observer.disconnect(); observer = null; observedRoot = null; }
      return;
    }
    const scope = root();
    const target = scope === document ? (document.body || document.documentElement) : scope;
    if (!target) return;
    if (observer && observedRoot === target) return;
    if (observer) observer.disconnect();
    observer = new MutationObserver(onDomMutation);
    observer.observe(target, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['aria-busy', 'data-talvt-turn-state'] });
    observedRoot = target;
  };
  const updateBridge = state => {
    if (!state) return;
    bridgeState = {
      connected: !!state.connected,
      introduced: !!state.introduced,
      taskActive: !!state.taskActive,
      busy: !!state.busy,
      delivery: !!state.delivery,
      introPending: !!state.introPending,
    };
    syncObserver();
  };
  function userTurn() {
    const scope = root();
    const messages = [...scope.querySelectorAll(site.userMessageSelector)];
    const body = messages.at(-1);
    if (scope.querySelector(site.scrollToBottomSelector) && !site.isLatestMounted?.(body)) return null;
    const current = site.userAnchor(body);
    if (!current) return null;
    const { id, node } = current;
    const texts = site.userTexts(body);
    for (const text of texts) {
      const intro = text.match(/^【AgentLane \d+(?:\.\d+){1,2} 本地工具已连接 · ([0-9a-f-]{36})】 你是唯一负责推理的网页 AI。/i);
      const result = text.match(/^【AgentLane · 本地工具结果 · ([0-9a-f-]{36})】 调用：[0-9a-f-]{36} 状态：(?:completed|failed|cancelled)\b/i);
      const packetId = intro ? `intro-${intro[1].toLowerCase()}` : result?.[1].toLowerCase();
      if (packetId) return { anchor: { id, packetId }, node };
    }
    return { anchor: { id }, texts, node, first: messages.every(message => site.userAnchor(message)?.node === node) };
  }
  function rememberRequest(event) {
    if (!event.isTrusted) return;
    const target = event.target;
    if (event.type === 'click' && target?.closest?.('a[href]')) { intent = null; return; }
    const composer = target?.closest?.(site.composerSelector);
    if (!composer) return;
    if (event.type === 'click' && !target.closest(site.sendButtonSelector)) return;
    if (event.type === 'keydown' && (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229 || event.repeat || (!target.matches?.(site.editorSelector) && !target.closest?.(site.editorSelector)))) return;
    const source = sourceUrl(location.href, true);
    const draft = composer.querySelector?.('[contenteditable="true"][role="textbox"]') || root().querySelector(site.editorSelector);
    const raw = String(site.draftText ? site.draftText(draft) : (draft?.innerText || draft?.textContent || '')).replace(/\u00a0/g, ' ').trim();
    const text = normalize(raw);
    if (!source || !text) return;
    const before = userTurn()?.anchor.id;
    if (!bridgeState.connected) { intent = null; return; }
    if (site.supportsDirectIntro) {
      const canDirectIntro = !directStarting && !bridgeState.introduced && !bridgeState.taskActive &&
        !bridgeState.busy && !bridgeState.delivery && !generating() && raw.length <= 12000 &&
        !/【AgentLane \d+(?:\.\d+){1,2} 本地工具已连接/.test(raw);
      if (canDirectIntro) {
        event.preventDefault?.();
        event.stopImmediatePropagation?.();
        directStarting = true;
        void send('directStart', { text: raw }).then(result => {
          if (result?.ok && result.text && result.connectionId) {
            const accepted = [normalize(result.text), normalize(result.text.replace(/^```(?:text)?\r?$/gm, ''))];
            intent = { source, texts: accepted, directIntroId: result.connectionId, before, expires: Date.now() + 90000 };
            void tick();
          } else if (result?.connected === false) {
            bridgeState.connected = false;
          }
        }, () => {}).finally(() => { directStarting = false; });
        return;
      }
    }
    intent = { source, texts: [text], before, expires: Date.now() + 90000 };
  }
  function approvalOrigin() {
    try {
      const url = new URL(chrome.runtime?.getURL?.('approval.html') || '');
      return url.protocol === 'chrome-extension:' && url.host ? `${url.protocol}//${url.host}` : '';
    } catch { return ''; }
  }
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
    } catch { /* fallback to dark */ }
    return true;
  }
  function syncApprovalTheme() {
    const origin = approvalOrigin();
    if (!approvalFrameLoaded || !origin || !approvalFrame?.contentWindow) return;
    try { approvalFrame.contentWindow.postMessage({ type: 'agentlane-theme', dark: detectDarkTheme() }, origin); } catch { /* ignore */ }
  }
  function positionApprovalOverlay() {
    if (!approvalHost || !approvalFrame) return;
    const vw = typeof innerWidth === 'number' ? innerWidth : 1280;
    const vh = typeof innerHeight === 'number' ? innerHeight : 800;
    const composer = root().querySelector(site.composerSelector);
    const rect = composer?.getBoundingClientRect?.();
    let width = Math.min(680, Math.max(340, vw - 24));
    let left = Math.max(12, Math.round((vw - width) / 2));
    let bottom = 92;
    if (rect && rect.width > 120 && rect.height > 20 && rect.top > 80) {
      width = Math.min(760, Math.max(360, Math.round(rect.width)));
      left = Math.min(Math.max(12, Math.round(rect.left + (rect.width - width) / 2)), Math.max(12, vw - width - 12));
      bottom = Math.max(12, Math.round(vh - rect.top + 10));
    }
    const maxHeight = Math.max(180, Math.min(520, vh - bottom - 16));
    const height = Math.min(maxHeight, Math.max(160, approvalHeight));
    approvalHost.style.left = `${left}px`;
    approvalHost.style.width = `${width}px`;
    approvalHost.style.bottom = `${bottom}px`;
    approvalFrame.style.height = `${height}px`;
    syncApprovalTheme();
  }
  function permissionsNotice(needed) {
    if (!needed) {
      approvalHost?.remove?.();
      approvalHost = null;
      approvalFrame = null;
      approvalFrameLoaded = false;
      approvalHeight = 260;
      return;
    }
    if (approvalHost) { positionApprovalOverlay(); return; }
    if (!document.body || typeof document.createElement !== 'function' || !chrome.runtime?.getURL) return;
    const host = approvalHost = document.createElement('div');
    host.setAttribute?.('data-agentlane-approval-host', '1');
    host.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:auto;margin:0;padding:0;background:transparent;';
    const frame = approvalFrame = document.createElement('iframe');
    approvalFrameLoaded = false;
    frame.src = chrome.runtime.getURL('approval.html');
    frame.title = 'AgentLane 本地工具授权';
    frame.style.cssText = 'display:block;width:100%;height:260px;border:0;background:transparent;border-radius:16px;color-scheme:normal;';
    frame.addEventListener?.('load', () => { approvalFrameLoaded = true; syncApprovalTheme(); positionApprovalOverlay(); });
    host.append(frame);
    document.body.append(host);
    if (!approvalResizeBound) {
      approvalResizeBound = true;
      addEventListener('resize', positionApprovalOverlay);
      addEventListener('message', event => {
        const origin = approvalOrigin();
        if (!origin || event.origin !== origin || event.source !== approvalFrame?.contentWindow) return;
        if (event.data?.type === 'agentlane-approval-resize' && typeof event.data.height === 'number' && event.data.height > 0) {
          approvalHeight = Math.ceil(event.data.height);
          positionApprovalOverlay();
        }
      });
    }
    positionApprovalOverlay();
  }
  async function runSyncCycle() {
    try {
      const source = sourceUrl(location.href);
      if (source !== displayedSource) {
        displayedSource = source; observedReply = null; introSkippedAnchor = null; lastDeliveryFp = '';
        bridgeState.introduced = false; bridgeState.introPending = false;
        clearDomTimers();
        permissionsNotice(false); globalThis.AgentLaneProgress?.clear();
      }
      if (intent?.expires < Date.now()) intent = null;
      let turn = userTurn();
      if (!turn && (bridgeState.taskActive || bridgeState.delivery || intent) && site.followActiveTurn?.(document)) {
        turn = userTurn();
      }
      const anchor = turn?.anchor || null;
      const candidate = intent && anchor && anchor.id !== intent.before && !anchor.packetId && turn.texts.some(value => intent.texts.includes(value));
      if (!source) {
        updateBridge(await send('status'));
        return;
      }
      const home = site.homeUrl(source);
      const start = candidate && (intent.source === source || (intent.source === home && turn.first));
      let deferIntro = false;
      if (turn && !anchor.packetId && bridgeState.introPending && introSkippedAnchor !== anchor.id) {
        const previewReply = site.latestReply(document, turn.node);
        if (previewReply && (turn.node.compareDocumentPosition(previewReply) & Node.DOCUMENT_POSITION_FOLLOWING) &&
            /AGENTLANE_TOOL\b/i.test(site.replyText(previewReply))) {
          deferIntro = true;
        }
      }
      const payload = start
        ? { anchor, start: true, ...(intent.directIntroId ? { directIntroId: intent.directIntroId } : {}), ...(deferIntro ? { deferIntro: true } : {}) }
        : { anchor, ...(deferIntro ? { deferIntro: true } : {}) };
      const preDeliveryFp = deliveryFingerprint();
      const state = await send('sync', payload);
      updateBridge(state);
      if (state?.delivery) {
        const postDeliveryFp = deliveryFingerprint();
        if (postDeliveryFp !== preDeliveryFp && postDeliveryFp !== lastDeliveryFp) {
          lastDeliveryFp = postDeliveryFp;
          rerunPending = true;
        } else {
          lastDeliveryFp = postDeliveryFp;
        }
      } else {
        lastDeliveryFp = '';
      }
      if (start && (state?.startAccepted || state?.connected === false)) intent = null;
      if (sourceUrl(location.href) !== source || (userTurn()?.anchor.id || null) !== (anchor?.id || null)) return;
      permissionsNotice(!!state?.permissions);
      globalThis.AgentLaneProgress?.render(state?.progress || [], state?.connectionId, { anchorId: anchor?.id, notice: state?.notice });
      const checkingIntroReply = !!state?.introPending && !anchor?.packetId && introSkippedAnchor !== anchor?.id;
      if (!anchor || !state?.active || !state.taskActive || state.busy || (state.delivery && !checkingIntroReply) || generating()) {
        observedReply = null; return;
      }
      const reply = site.latestReply(document, turn.node);
      if (!reply || !(turn.node.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING)) return;
      const text = site.replyText(reply);
      if (!text.trim()) return;
      const parsed = parseTask(text);
      const fastEligible = !!parsed && !!site.isReplyComplete?.(document, reply, turn.node);
      const waitMs = fastEligible ? FAST_TOOL_RECHECK_MS : STABLE_REPLY_MS;
      if (text !== observedReply?.text || anchor.id !== observedReply?.anchorId) {
        observedReply = { anchorId: anchor.id, text, at: Date.now() };
        if (fastEligible) scheduleRecheck(waitMs);
        return;
      }
      const elapsed = Date.now() - observedReply.at;
      if (elapsed < waitMs) {
        if (fastEligible) scheduleRecheck(waitMs - elapsed);
        return;
      }
      if (checkingIntroReply) {
        if (parsed) await send('task', { text, anchor });
        else { introSkippedAnchor = anchor.id; observedReply = null; }
        return;
      }
      const trimmed = text.trim();
      const incompleteCall = !/END_AGENTLANE_TOOL/i.test(trimmed) && /(?:^|\n)(?:```[^\n]*\n)?AGENTLANE_TOOL\b/i.test(trimmed);
      const malformedTrailingCall = /(?:^|\n)(?:```(?:agentlane|json|text)?\s*\n)?AGENTLANE_TOOL\b[\s\S]*END_AGENTLANE_TOOL(?:\s*```)?\s*$/i.test(trimmed);
      if (parsed || incompleteCall || malformedTrailingCall) await send('task', { text, anchor });
      else await send('finished', { anchor });
    } catch { /* Invalidated scripts stop; a refresh reconnects without replaying tasks. */ }
  }
  async function tick() {
    if (stopped) return;
    if (working) { rerunPending = true; return; }
    working = true;
    try {
      do {
        rerunPending = false;
        await runSyncCycle();
      } while (rerunPending && !stopped);
    } finally {
      working = false;
    }
  }
  for (const name of ['click', 'keydown', 'submit']) document.addEventListener(name, rememberRequest, true);
  addEventListener('popstate', () => { intent = null; });
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return false;
    if (message.action === 'ping') { respond({ ok: true }); return false; }
    if (message.action === 'wake') {
      if (message.source && sourceUrl(location.href) !== message.source) return false;
      scheduleTick();
    }
  });
  let timer = setInterval(tick, 1000);
  addEventListener('pagehide', () => {
    stopped = true; rerunPending = false; clearInterval(timer); clearDomTimers();
    if (observer) { observer.disconnect(); observer = null; observedRoot = null; }
    intent = null; observedReply = null; lastDeliveryFp = ''; permissionsNotice(false); globalThis.AgentLaneProgress?.clear();
  });
  addEventListener('pageshow', event => { if (event.persisted) { stopped = false; timer = setInterval(tick, 1000); scheduleTick(); } });
  void tick();
})();
