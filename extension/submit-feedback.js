// Runs only through chrome.scripting in the selected document's MAIN world.
export function submitFeedback({ source, id, text, anchorId, action = 'inspect' }) {
  const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const exact = value => String(value ?? '').replace(/\r\n?/g, '\n').trim();
  const normLines = value => exact(value).replace(/\n+/g, '\n');
  const here = location.origin + location.pathname.replace(/\/$/, '');
  if (location.origin !== 'https://chatgpt.com' || here !== source || !/\/c\/[a-zA-Z0-9-]+$/.test(here)) {
    return { status: 'blocked', reason: action === 'validate-turn' ? 'stale-turn' : 'conversation' };
  }
  const activePage = document.querySelector?.('[data-app-shell-active-page="true"]');
  const root = activePage && typeof activePage.querySelector === 'function' && typeof activePage.querySelectorAll === 'function' ? activePage : document;
  const users = [...root.querySelectorAll('[data-user-message-bubble], [data-message-author-role="user"]')];
  const matchesTurn = () => {
    const latest = users.at(-1);
    // The injected MAIN-world function cannot read the isolated content script's protocol.
    const id = latest?.closest('[data-message-id]')?.getAttribute('data-message-id') ||
      latest?.closest('[data-chatgpt-search-message-ids]')?.getAttribute('data-chatgpt-search-message-ids')?.trim();
    return /^[\w-]{1,128}$/.test(id || '') && id === anchorId;
  };
  if (action === 'validate-turn') return matchesTurn() ? { status: 'ready' } : { status: 'blocked', reason: 'stale-turn' };
  if (typeof id !== 'string' || id.length > 100 || typeof text !== 'string' || !text || text.length > 78000) return { status: 'blocked', reason: 'invalid' };
  const key = '__agentLaneIndependentSubmitV1';
  const ledger = window[key], saved = ledger?.[id];
  if (saved?.sentText !== undefined && (saved.sentText !== text || saved.source !== source)) return { status: 'blocked', reason: 'id-conflict' };
  const receipt = text.match(/^【AgentLane · 本地工具结果 · ([0-9a-f-]{36})】\r?\n调用：([0-9a-f-]{36})\r?\n状态：(completed|failed|cancelled)(?:\r?\n|$)/i);
  const prefix = receipt?.[1].toLowerCase() === id.toLowerCase() ? normLines(receipt[0]) : '';
  const accepted = saved?.accepted && saved.sentText === text && saved.source === source;
  const intro = text.match(/^【AgentLane \d+(?:\.\d+){1,2} 本地工具已连接 · ([0-9a-f-]{36})】\r?\n你是唯一负责推理的网页 AI。/i);
  const renderedIntro = accepted && intro && id.toLowerCase() === `intro-${intro[1].toLowerCase()}`
    ? exact(text).split('\n').filter(line => !/^```(?:text)?$/.test(line)).join('\n').trim() : null;
  const expected = exact(text);
  const expectedFold = normLines(text);
  const foldTail = /(?:(?:\.{3}|…|\[trimmed\])(?:\s*(?:Show more|Show less|显示更多|展开(?:全部|更多)?))?|(?:Show more|显示更多|展开(?:全部|更多)?))\s*$/i;
  const observed = users.some(node => {
    const candidates = [node.innerText, node.querySelector?.('[data-search-result-target]')?.textContent];
    const copy = node.cloneNode?.(true);
    if (copy) {
      for (const control of copy.querySelectorAll('button,[role="button"]')) control.remove();
      candidates.push(copy.textContent);
    }
    if (candidates.some(value => { const body = exact(value); return body === expected || (renderedIntro && body === renderedIntro); })) return true;
    // A folded receipt needs real acceptance, explicit folding evidence, and an exact strict prefix of the sent payload.
    if (!prefix || !accepted) return false;
    const hasFoldControl = !!node.querySelector?.('[aria-expanded="false"]') ||
      [...(node.querySelectorAll?.('button,[role="button"]') || [])]
        .some(btn => /^(?:Show more|显示更多|展开(?:全部|更多)?)$/i.test(clean(btn.textContent || btn.innerText)));
    return candidates.some(value => {
      const raw = exact(value);
      if (!raw) return false;
      const hasFoldMark = foldTail.test(raw);
      if (!hasFoldMark && !hasFoldControl) return false;
      const head = normLines(raw.replace(foldTail, ''));
      return head.length >= prefix.length && head.length < expectedFold.length &&
        head.startsWith(prefix) && expectedFold.startsWith(head);
    });
  });
  if (observed) { if (saved) saved.delivered = true; return { status: 'delivered' }; }
  if (saved) return { status: saved.status, startedAt: saved.startedAt, accepted: !!saved.accepted };
  if (action === 'inspect') return { status: 'absent' };
  if (!matchesTurn()) return { status: 'blocked', reason: 'stale-turn' };
  const editor = root.querySelector('form[data-chatgpt-composer] [contenteditable="true"][role="textbox"]');
  if (!editor) return { status: 'blocked', reason: 'unsupported' };
  let node = editor;
  while (node && !Object.keys(node).some(k => k.startsWith('__reactFiber$'))) node = node.parentElement;
  let fiber = node?.[Object.keys(node).find(k => k.startsWith('__reactFiber$'))], props, staleComposer;
  const conversationId = location.pathname.split('/').filter(Boolean).at(-1);
  const matchesConversation = candidate => candidate.conversationId === conversationId ||
    (typeof candidate.conversationId === 'string' && candidate.conversationId.startsWith('local-chatgpt:') &&
      (candidate.fileUploadLimitsQueryKey?.serverConversationId === conversationId ||
       candidate.thinkingRateLimitTarget?.serverConversationId === conversationId));
  for (let depth = 0; fiber && depth < 100; depth++, fiber = fiber.return) {
    const candidate = fiber.memoizedProps;
    if (!candidate?.composerController?.view || candidate.composerController.view.isDestroyed ||
      typeof candidate.onSubmit !== 'function' || !candidate.onSubmit.toString().includes('preserveDraft')) continue;
    if (matchesConversation(candidate)) { props = candidate; break; }
    if (candidate.conversationId) staleComposer ??= candidate;
  }
  // shortcut: private ChatGPT callback contract; stop on mismatch until a new build is verified.
  if (!props && staleComposer) {
    const initial = globalThis.performance?.getEntriesByType('navigation')?.[0]?.name;
    const home = initial && new URL(initial);
    if (home?.origin === location.origin && source === home.origin + home.pathname.replace(/\/$/, '') + '/c/' + conversationId) {
      const p = staleComposer;
      if (p.readOnly || p.submissionBlocked || p.passiveSubmissionBlocked || p.rateLimitSendBlocked || p.rateLimitConversationSendBlocked || p.shouldBlockExternalEgress) return { status: 'blocked', reason: 'restricted' };
      const form = editor.closest?.('form[data-chatgpt-composer]');
      if (p.isStreaming || p.isSubmitting || p.isWaitingForFileUploads || p.isStopping || p.composerController.view.composing ||
        clean(editor.textContent) || p.fileUploadIds?.length || form?.querySelector('[data-file-id], [data-testid="file-preview"]') ||
        root.querySelector('[data-talvt-turn-state]:not([data-talvt-turn-state="complete"])')) return { status: 'blocked', reason: 'busy' };
      if (action === 'refresh-composer') {
        location.reload();
        return { status: 'reloading' };
      }
      if (action === 'probe') return { status: 'blocked', reason: 'stale-composer' };
    }
  }
  if (!props) return { status: 'blocked', reason: 'unsupported' };
  if (props.readOnly || props.submissionBlocked || props.passiveSubmissionBlocked || props.rateLimitSendBlocked || props.rateLimitConversationSendBlocked || props.shouldBlockExternalEgress) return { status: 'blocked', reason: 'restricted' };
  if (props.isStreaming || props.isSubmitting || props.isWaitingForFileUploads || props.isStopping || props.composerController.view.composing) return { status: 'blocked', reason: 'busy' };
  if (action === 'probe') return { status: 'ready' };
  if (action !== 'submit') return { status: 'blocked', reason: 'invalid' };
  const state = window[key] ||= Object.create(null);
  const keys = Object.keys(state);
  if (keys.length >= 128) {
    for (const k of keys) {
      if (state[k]?.delivered || state[k]?.source !== source) delete state[k];
      if (Object.keys(state).length < 128) break;
    }
  }
  if (Object.keys(state).length >= 128) return { status: 'blocked', reason: 'limit' };
  const record = state[id] = { status: 'pending', startedAt: Date.now(), source, sentText: text };
  // No editor mutation, focus call, button click, or credential access belongs in this function.
  try {
    Promise.resolve(props.onSubmit(text, undefined, {
      preserveDraft: true, fileUploadIds: [],
      isSubmissionCurrent: () => location.origin + location.pathname.replace(/\/$/, '') === source && editor.isConnected,
      onResponseAccepted: () => { record.accepted = true; },
    }, false)).then(value => {
      record.status = value === true ? 'accepted' : 'unknown';
    }, () => { record.status = 'unknown'; });
  } catch { record.status = 'unknown'; }
  return { status: record.status, startedAt: record.startedAt, accepted: !!record.accepted };
}
