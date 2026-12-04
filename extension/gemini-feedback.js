// Runs in the original Gemini document through chrome.scripting.
export async function submitGeminiFeedback({ source, id, text, originalText, anchorId, action = 'inspect' }) {
  const here = () => location.origin + location.pathname.replace(/\/$/, '');
  const pathname = () => location.pathname.replace(/\/$/, '');
  const isChat = /^\/(?:u\/\d+\/)?app\/[0-9a-f]{12,64}$/i.test(pathname());
  const isHome = /^\/(?:u\/\d+\/)?app$/i.test(pathname());
  const validPath = action === 'direct-send' ? (isChat || isHome) : isChat;
  if (location.origin !== 'https://gemini.google.com' || here() !== source || !validPath) {
    return { status: 'blocked', reason: action === 'validate-turn' ? 'stale-turn' : 'conversation' };
  }
  const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const exact = value => String(value ?? '').replace(/\r\n?/g, '\n').trim();
  const normLines = value => exact(value).replace(/\n+/g, '\n');
  const readDraft = editor => {
    const blocks = [...(editor?.children || [])];
    const raw = blocks.length
      ? blocks.map(node => node.textContent ?? '').join('\n')
      : String(editor?.innerText ?? editor?.textContent ?? '');
    return raw.replace(/\r\n?/g, '\n');
  };
  const draftMatches = (draft, target) => exact(draft.replace(/\u00a0/g, ' ')) === exact(target);
  const visible = node => node.getClientRects().length > 0;
  const sendSelector = 'button[aria-label="Send message"], button[aria-label="发送消息"], button[aria-label="发送"]';
  const stopSelector = 'model-response .markdown-main-panel[aria-busy="true"], button[aria-label="Stop response"], button[aria-label="停止回答"]';
  if (action === 'direct-send') {
    if (typeof text !== 'string' || !text || text.length > 78000 || typeof originalText !== 'string' || !originalText) {
      return { status: 'blocked', reason: 'invalid' };
    }
    const editors = [...document.querySelectorAll('[data-node-type="input-area"] rich-textarea [contenteditable="true"][role="textbox"]')].filter(visible);
    const editor = editors[0], composer = editor?.closest('[data-node-type="input-area"]');
    if (editors.length !== 1 || !composer || editor.getAttribute('aria-disabled') === 'true') return { status: 'blocked', reason: 'unsupported' };
    const rawDraft = () => readDraft(editor);
    if (document.visibilityState !== 'visible' || document.querySelector(stopSelector)) return { status: 'blocked', reason: 'busy' };
    const initialExact = rawDraft();
    if (!draftMatches(initialExact, originalText)) return { status: 'blocked', reason: 'draft-changed' };
    const replaceDraft = value => {
      editor.focus();
      const selection = getSelection(), range = document.createRange();
      range.selectNodeContents(editor);
      selection.removeAllRanges(); selection.addRange(range);
      document.execCommand('insertText', false, value);
    };
    replaceDraft(text);
    const writtenExact = rawDraft();
    const draftUnchanged = () => rawDraft() === writtenExact;
    // Allow Quill's MutationObserver and Angular change detection to commit the replaced draft before clicking Send.
    await new Promise(resolve => setTimeout(resolve, 25));
    const findButtons = () => [...composer.querySelectorAll(sendSelector)].filter(visible);
    let buttons = findButtons();
    for (let attempt = 0; attempt < 5 && !(buttons.length === 1 && !buttons[0].disabled); attempt++) {
      await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 25 : 100));
      buttons = findButtons();
    }
    const button = buttons[0];
    if (here() === source && editor.isConnected && draftUnchanged() &&
        draftMatches(writtenExact, text) &&
        document.visibilityState === 'visible' && !document.querySelector(stopSelector) && buttons.length === 1 && !button.disabled) {
      button.click();
      return { status: 'sent' };
    }
    if (here() === source && editor.isConnected && draftUnchanged()) replaceDraft(initialExact);
    return { status: 'blocked', reason: 'unsupported' };
  }
  const users = () => [...document.querySelectorAll('infinite-scroller .conversation-container user-query .query-content')];
  const latestTurn = () => users().at(-1)?.closest('.conversation-container') || null;
  const matchesTurn = () => latestTurn()?.id === anchorId && /^[0-9a-f]{12,64}$/i.test(anchorId || '');
  if (action === 'validate-turn') return matchesTurn() ? { status: 'ready' } : { status: 'blocked', reason: 'stale-turn' };
  if (typeof id !== 'string' || id.length > 100 || typeof text !== 'string' || !text || text.length > 78000) return { status: 'blocked', reason: 'invalid' };
  const key = '__agentLaneGeminiSubmitV1';
  const ledger = window[key], previous = ledger?.[id];
  if (previous && (previous.text !== text || previous.source !== source)) return { status: 'blocked', reason: 'id-conflict' };
  const expected = exact(text);
  const expectedFold = normLines(text);
  const foldTail = /(?:(?:\.{3}|…|\[trimmed\])(?:\s*(?:Show more|Show less|显示更多|展开(?:全部|更多)?))?|(?:Show more|显示更多|展开(?:全部|更多)?))\s*$/i;
  const intro = text.match(/^【AgentLane \d+(?:\.\d+){1,2} 本地工具已连接 · ([0-9a-f-]{36})】\r?\n你是唯一负责推理的网页 AI。/i);
  const withoutFences = previous?.clicked && intro && id.toLowerCase() === `intro-${intro[1].toLowerCase()}`
    ? exact(text).split('\n').filter(line => !/^```(?:text)?$/.test(line)).join('\n').trim() : null;
  const receipt = text.match(/^【AgentLane · 本地工具结果 · ([0-9a-f-]{36})】\r?\n调用：([0-9a-f-]{36})\r?\n状态：(completed|failed|cancelled)(?:\r?\n|$)/i);
  const prefix = receipt?.[1].toLowerCase() === id.toLowerCase() ? normLines(receipt[0]) : '';
  if (users().some(body => {
    const found = [...(body.querySelectorAll?.('.query-text-line') || [])];
    const lines = found.length ? found : [body];
    const raw = exact(lines.map(line => line.textContent).join('\n'));
    if (raw === expected || (withoutFences && raw === withoutFences)) return true;
    if (!prefix || !previous?.clicked) return false;
    const hasFoldControl = !!body.querySelector?.('[aria-expanded="false"]') ||
      [...(body.querySelectorAll?.('button,[role="button"]') || [])]
        .some(btn => /^(?:Show more|显示更多|展开(?:全部|更多)?)$/i.test(clean(btn.textContent || btn.innerText)));
    const hasFoldMark = foldTail.test(raw);
    if (!hasFoldMark && !hasFoldControl) return false;
    const head = normLines(raw.replace(foldTail, ''));
    return head.length >= prefix.length && head.length < expectedFold.length &&
      head.startsWith(prefix) && expectedFold.startsWith(head);
  })) { if (previous) previous.delivered = true; return { status: 'delivered' }; }
  if (previous) return { status: previous.status };
  if (action === 'inspect') return { status: 'absent' };
  if (!matchesTurn()) return { status: 'blocked', reason: 'stale-turn' };
  const editors = [...document.querySelectorAll('[data-node-type="input-area"] rich-textarea [contenteditable="true"][role="textbox"]')].filter(visible);
  const editor = editors[0], composer = editor?.closest('[data-node-type="input-area"]');
  if (editors.length !== 1 || !composer || editor.getAttribute('aria-disabled') === 'true') return { status: 'blocked', reason: 'unsupported' };
  const attachments = () => composer.querySelector('uploader-file-preview, file-preview, [data-test-id="attachment-preview"], [data-test-id="uploaded-file"]');
  const awaitingReply = () => {
    const turn = latestTurn();
    if (!turn?.querySelector) return false;
    const response = turn.querySelector('model-response message-content .markdown-main-panel');
    return !response || response.getAttribute?.('aria-busy') === 'true' || !clean(response.textContent);
  };
  const busy = () => document.visibilityState !== 'visible' || awaitingReply() || document.querySelector(stopSelector);
  const rawDraft = () => readDraft(editor);
  const currentDraft = () => clean(rawDraft());
  if (busy() || attachments() || currentDraft()) return { status: 'blocked', reason: 'busy' };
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
  const record = state[id] = { source, text, status: 'pending', clicked: false };
  editor.focus();
  // shortcut: use the verified visible composer until Gemini offers a stable web tool API.
  document.execCommand('insertText', false, text);
  const writtenExact = rawDraft();
  const draftUnchanged = () => rawDraft() === writtenExact;
  // Yield one macrotask so Quill commits insertText into Angular's model before checking/clicking Send.
  await new Promise(resolve => setTimeout(resolve, 0));
  const findButtons = () => [...composer.querySelectorAll(sendSelector)].filter(visible);
  let buttons = findButtons();
  for (let attempt = 0; attempt < 5 && !(buttons.length === 1 && !buttons[0].disabled); attempt++) {
    await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 25 : 100));
    buttons = findButtons();
  }
  const button = buttons[0];
  if (here() === source && matchesTurn() && editor.isConnected && draftUnchanged() &&
      draftMatches(writtenExact, text) &&
      !busy() && !attachments() && buttons.length === 1 && !button.disabled) {
    record.clicked = true;
    button.click();
    return { status: 'pending' };
  }
  if (here() === source && editor.isConnected && draftUnchanged()) {
    editor.focus();
    const selection = getSelection(), range = document.createRange();
    range.selectNodeContents(editor);
    selection.removeAllRanges(); selection.addRange(range);
    document.execCommand('delete');
  }
  if (here() === source && editor.isConnected && !draftUnchanged()) {
    delete state[id];
    return { status: 'blocked', reason: 'busy' };
  }
  if (here() === source && editor.isConnected && !currentDraft()) {
    delete state[id];
    return { status: 'blocked', reason: 'unsupported' };
  }
  record.status = 'unknown';
  return { status: 'unknown' };
}
