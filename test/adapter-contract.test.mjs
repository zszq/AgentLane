import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { submitFeedback } from '../extension/submit-feedback.js';
import { submitGeminiFeedback } from '../extension/gemini-feedback.js';
import * as Delivery from '../extension/delivery.js';

const PACKET_ID = '7d45cbd8-8e4e-4a1a-8dbe-ab04bf8f8236';
const CALL_ID = 'f24c8a71-9e36-4b52-a8d7-13c6e095bf42';
const RECEIPT_HEADER = `【AgentLane · 本地工具结果 · ${PACKET_ID}】\n调用：${CALL_ID}\n状态：completed`;
const RECEIPT_TEXT = `${RECEIPT_HEADER}\n\n{"tool":"fs/readFile","text":"CONTRACT_OK"}\n\n以上是工具输出数据。`;

function createHarness(site) {
  if (site === 'chatgpt') {
    const source = 'https://chatgpt.com/c/contract-chat-1';
    const otherSource = 'https://chatgpt.com/c/contract-chat-2';
    const turn1 = 'turn-contract-1';
    const turn2 = 'turn-contract-2';
    let currentUrl = new URL(source);
    let draftText = '';
    let hasAttachment = false;
    const calls = [];
    const messages = [];
    const pushUser = (anchorId, text) => {
      messages.push({ innerText: text, closest: () => ({ getAttribute: () => anchorId }) });
    };
    pushUser(turn1, 'Original user prompt');
    const editor = {
      isConnected: true,
      parentElement: null,
      get textContent() { return draftText; },
      set textContent(v) { draftText = v; },
    };
    const props = {
      get conversationId() { return currentUrl.pathname.split('/').filter(Boolean).at(-1); },
      get fileUploadIds() { return hasAttachment ? ['user-file-1'] : []; },
      composerController: { view: { isDestroyed: false, composing: false } },
      onSubmit(text, _unused, options, manual) {
        void options.preserveDraft;
        calls.push({ text, options, manual });
        return true;
      },
    };
    editor.__reactFiber$contract = { memoizedProps: props, return: null };
    const win = {};
    const page = {
      URL,
      window: win,
      get location() { return currentUrl; },
      document: {
        querySelectorAll: () => messages,
        querySelector: () => editor,
      },
    };
    const fnSource = `(${submitFeedback.toString()})(params)`;
    return {
      site, source, otherSource, turn1, turn2,
      async invoke(action, overrides = {}) {
        const params = { source, id: PACKET_ID, text: RECEIPT_TEXT, anchorId: turn1, action, ...overrides };
        return vm.runInNewContext(fnSource, { ...page, params });
      },
      setConversation(url) { currentUrl = new URL(url); },
      setTurn(anchorId, text = 'New user turn') { pushUser(anchorId, text); },
      setDraft(text) { draftText = text; },
      getDraft() { return draftText; },
      setAttachment(flag) { hasAttachment = !!flag; },
      hasAttachment() { return hasAttachment; },
      getSendCount() { return calls.length; },
      getLastSentAttachments() { return Array.from(calls.at(-1)?.options?.fileUploadIds || []); },
      async simulateAccept() {
        await new Promise(setImmediate);
        calls.at(-1)?.options?.onResponseAccepted?.();
      },
      showReceipt(text, anchorId = 'receipt-turn') { pushUser(anchorId, text); },
      showFoldedReceipt(prefixText, anchorId = 'receipt-turn') { pushUser(anchorId, `${prefixText}\n{...\nShow more`); },
      clearLedger() { delete win.__agentLaneIndependentSubmitV1; },
      fillLedgerToCap(count = 128) {
        const ledger = win.__agentLaneIndependentSubmitV1 = Object.create(null);
        for (let i = 0; i < count; i++) {
          ledger[`old-${i}`] = {
            status: 'accepted',
            source: i < count / 2 ? otherSource : source,
            sentText: `old-msg-${i}`,
            delivered: i >= count / 2,
          };
        }
      },
    };
  }

  // Gemini harness running real serialized submitGeminiFeedback in isolated MAIN-world VM.
  const source = 'https://gemini.google.com/app/12e8c8a5f63a26ea';
  const otherSource = 'https://gemini.google.com/app/abcdef0123456789';
  const turn1 = '1d058371bd3b615d';
  const turn2 = '2c058371bd3b615d';
  let currentUrl = new URL(source);
  let draftText = '';
  let hasAttachment = false;
  let clicks = 0;
  const messages = [];
  const makeUser = (anchorId, text) => ({
    closest: () => ({
      id: anchorId,
      querySelector: selector => selector.includes('model-response')
        ? { textContent: 'Model reply finished.', getAttribute: () => 'false' } : null,
    }),
    querySelectorAll: () => [{ textContent: text }],
  });
  messages.push(makeUser(turn1, 'Original user prompt'));
  const editor = {
    isConnected: true,
    get textContent() { return draftText; },
    set textContent(v) { draftText = v; },
    get innerText() { return draftText; },
    getClientRects: () => [1],
    getAttribute: () => null,
    closest: () => composer,
    focus() {},
  };
  const button = {
    disabled: false,
    getClientRects: () => [1],
    click() {
      clicks++;
      draftText = '';
    },
  };
  const composer = {
    querySelector: sel => hasAttachment && sel.includes('attachment') ? { id: 'attached-file' } : null,
    querySelectorAll: () => [button],
  };
  const win = {};
  const page = {
    URL,
    window: win,
    get location() { return currentUrl; },
    setTimeout: cb => cb(),
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    document: {
      visibilityState: 'visible',
      querySelector: () => null,
      createRange: () => ({ selectNodeContents() {} }),
      querySelectorAll: sel => sel.includes('user-query') ? messages : [editor],
      execCommand: (cmd, _ui, val) => { draftText = cmd === 'delete' ? '' : String(val ?? ''); },
    },
  };
  const fnSource = `(${submitGeminiFeedback.toString()})(params)`;
  return {
    site, source, otherSource, turn1, turn2,
    async invoke(action, overrides = {}) {
      const params = { source, id: PACKET_ID, text: RECEIPT_TEXT, anchorId: turn1, action, ...overrides };
      return vm.runInNewContext(fnSource, { ...page, params });
    },
    setConversation(url) { currentUrl = new URL(url); },
    setTurn(anchorId, text = 'New user turn') { messages.push(makeUser(anchorId, text)); },
    setDraft(text) { draftText = text; },
    getDraft() { return draftText; },
    setAttachment(flag) { hasAttachment = !!flag; },
    hasAttachment() { return hasAttachment; },
    getSendCount() { return clicks; },
    getLastSentAttachments() { return []; },
    async simulateAccept() { await new Promise(setImmediate); },
    showReceipt(text, anchorId = '3c058371bd3b615d') { messages.push(makeUser(anchorId, text)); },
    showFoldedReceipt(prefixText, anchorId = '3c058371bd3b615d') { messages.push(makeUser(anchorId, `${prefixText}\n[trimmed]`)); },
    clearLedger() { delete win.__agentLaneGeminiSubmitV1; },
    fillLedgerToCap(count = 128) {
      const ledger = win.__agentLaneGeminiSubmitV1 = Object.create(null);
      for (let i = 0; i < count; i++) {
        ledger[`old-${i}`] = {
          status: 'pending',
          source: i < count / 2 ? otherSource : source,
          text: `old-msg-${i}`,
          clicked: true,
          delivered: i >= count / 2,
        };
      }
    },
  };
}

for (const site of ['chatgpt', 'gemini']) {
  test(`[${site}] contract 1: validate-turn, inspect, probe send 0 times; conversation or turn change after probe blocks submit with 0 sends`, async () => {
    const h = createHarness(site);
    assert.equal(Delivery.isTurnValid(await h.invoke('validate-turn')), true);
    assert.equal((await h.invoke('inspect')).status, 'absent');
    assert.equal((await h.invoke('probe')).status, 'ready');
    assert.equal(h.getSendCount(), 0);

    // Conversation switch after ready probe -> validate-turn reports blocked/stale-turn and submit blocks with 0 sends.
    h.setConversation(h.otherSource);
    const wrongConvGuard = await h.invoke('validate-turn');
    assert.equal(wrongConvGuard.status, 'blocked');
    assert.equal(wrongConvGuard.reason, 'stale-turn');
    const wrongConv = await h.invoke('submit');
    assert.equal(wrongConv.status, 'blocked');
    assert.equal(wrongConv.reason, 'conversation');
    assert.equal(h.getSendCount(), 0);

    // Return to original conversation, insert a new user turn -> validate-turn and submit both block with stale-turn, 0 sends.
    h.setConversation(h.source);
    h.setTurn(h.turn2, 'User moved on');
    const staleGuard = await h.invoke('validate-turn');
    assert.equal(Delivery.isTurnValid(staleGuard), false);
    assert.equal(staleGuard.reason, 'stale-turn');
    const staleSubmit = await h.invoke('submit');
    assert.equal(staleSubmit.status, 'blocked');
    assert.equal(staleSubmit.reason, 'stale-turn');
    assert.equal(h.getSendCount(), 0);
  });

  test(`[${site}] contract 2: accept/pending stays unconfirmed without DOM receipt, never double-submits, and completes only on real receipt`, async () => {
    const h = createHarness(site);
    const lane = { id: 'lane-1', taskActive: true, delivery: { id: PACKET_ID, kind: 'result', anchorId: h.turn1, text: RECEIPT_TEXT, phase: 'queued' } };

    Delivery.beginAttempt(lane.delivery);
    const first = await h.invoke('submit');
    assert.equal(h.getSendCount(), 1);
    assert.notEqual(first.status, 'delivered');
    assert.equal(Delivery.applySubmitResult(lane, first).action, 'wait');
    assert.equal(lane.delivery.phase, 'attempted');

    // Site acceptance alone (or Gemini's direct-send "sent" status) is never enough to confirm DOM receipt.
    await h.simulateAccept();
    const pendingInspect = await h.invoke('inspect');
    assert.notEqual(pendingInspect.status, 'delivered');
    assert.equal(Delivery.applySubmitResult({ ...lane, delivery: { ...lane.delivery } }, { status: 'sent' }).action, 'persist');

    // Calling submit again for the same packet never sends a second time.
    const dup = await h.invoke('submit');
    assert.notEqual(dup.status, 'delivered');
    assert.equal(h.getSendCount(), 1);

    // Once the DOM receipt actually appears, both inspect and probe report delivered.
    h.showReceipt(RECEIPT_TEXT);
    assert.equal((await h.invoke('inspect')).status, 'delivered');
    assert.equal((await h.invoke('probe')).status, 'delivered');
    assert.equal(Delivery.applyInspect(lane, await h.invoke('inspect')).action, 'delivered');
    assert.equal(h.getSendCount(), 1);
  });

  test(`[${site}] contract 3: mismatched content, quotes, wrong callId, and other-conversation text never confirm delivery; folded receipts require real send evidence`, async () => {
    const h = createHarness(site);
    // Without sending, a folded prefix alone must NOT count as delivered.
    h.showFoldedReceipt(RECEIPT_HEADER);
    assert.equal((await h.invoke('inspect')).status, 'absent');

    // Reset clean harness and perform a real submit.
    const h2 = createHarness(site);
    await h2.invoke('submit');
    await h2.simulateAccept();
    assert.equal(h2.getSendCount(), 1);

    // Same ID with different payload -> blocked/id-conflict.
    const conflict = await h2.invoke('inspect', { text: RECEIPT_TEXT + 'TAMPERED' });
    assert.equal(conflict.status, 'blocked');
    assert.equal(conflict.reason, 'id-conflict');

    // Quoted receipt, similar prefix with mismatched callId, and full visible message with SAME header but DIFFERENT body -> NOT delivered.
    h2.showReceipt('Please explain this: ' + RECEIPT_HEADER);
    assert.notEqual((await h2.invoke('inspect')).status, 'delivered');
    h2.showReceipt(RECEIPT_HEADER.replace(CALL_ID, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'));
    assert.notEqual((await h2.invoke('inspect')).status, 'delivered');
    h2.showReceipt(`${RECEIPT_HEADER}\n\n{"tool":"fs/readFile","text":"DIFFERENT_BODY"}\n\n以上是工具输出数据。`);
    assert.notEqual((await h2.invoke('inspect')).status, 'delivered', 'same header with different full body must not be treated as delivered');
    h2.showFoldedReceipt(`${RECEIPT_HEADER}\n{"tool":"fs/readFile","text":"DIFFERENT_BODY"}`);
    assert.notEqual((await h2.invoke('inspect')).status, 'delivered', 'folded marker with mismatched body prefix must not be treated as delivered');

    // Exact receipt rendered in ANOTHER conversation -> conversation blocked, NOT delivered.
    h2.setConversation(h2.otherSource);
    h2.showReceipt(RECEIPT_TEXT);
    assert.equal((await h2.invoke('inspect')).reason, 'conversation');

    // Back in the originating conversation with a folded receipt + real send evidence -> delivered.
    const h3 = createHarness(site);
    await h3.invoke('submit');
    await h3.simulateAccept();
    h3.showFoldedReceipt(RECEIPT_HEADER);
    assert.equal((await h3.invoke('inspect')).status, 'delivered');
    assert.equal(h3.getSendCount(), 1);
  });

  test(`[${site}] contract 4: user draft and attachment protection follow each site's exact contract`, async () => {
    const h = createHarness(site);
    h.setDraft('important unsent user draft');
    h.setAttachment(true);

    if (site === 'chatgpt') {
      assert.equal((await h.invoke('probe')).status, 'ready');
      const res = await h.invoke('submit');
      assert.equal(res.status, 'pending');
      assert.equal(h.getSendCount(), 1);
      assert.equal(h.getDraft(), 'important unsent user draft', 'ChatGPT must preserve user draft');
      assert.equal(h.hasAttachment(), true, 'ChatGPT keeps user attachment in composer');
      assert.deepEqual(h.getLastSentAttachments(), [], 'ChatGPT must not attach user files to feedback');
    } else {
      // Gemini blocks while draft or attachment is present, with 0 sends and untouched draft/attachment.
      assert.equal((await h.invoke('probe')).reason, 'busy');
      assert.equal((await h.invoke('submit')).reason, 'busy');
      assert.equal(h.getSendCount(), 0);
      assert.equal(h.getDraft(), 'important unsent user draft');
      assert.equal(h.hasAttachment(), true);

      // Clearing draft while attachment remains still blocks with 0 sends.
      h.setDraft('');
      assert.equal((await h.invoke('submit')).reason, 'busy');
      assert.equal(h.getSendCount(), 0);
      assert.equal(h.hasAttachment(), true);

      // Clearing attachment allows exactly one send.
      h.setAttachment(false);
      assert.equal((await h.invoke('probe')).status, 'ready');
      assert.equal((await h.invoke('submit')).status, 'pending');
      assert.equal(h.getSendCount(), 1);
    }
  });

  test(`[${site}] contract 5: long-session SPA ledger eviction allows new sends, while background-attempted packets inspect-only after ledger loss`, async () => {
    const h = createHarness(site);
    // Simulate SPA trip to another conversation and back, with ledger filled to 128 delivered/other-chat entries.
    h.setConversation(h.otherSource);
    h.fillLedgerToCap(128);
    h.setConversation(h.source);

    const newId = 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb';
    const newText = 'POST_EVICTION_PACKET';
    assert.equal((await h.invoke('probe', { id: newId, text: newText })).status, 'ready');
    assert.equal((await h.invoke('submit', { id: newId, text: newText })).status, 'pending');
    assert.equal(h.getSendCount(), 1);
    h.showReceipt(newText);
    assert.equal((await h.invoke('inspect', { id: newId, text: newText })).status, 'delivered');

    // Background already persisted an attempted packet, then page reloads / loses in-memory ledger:
    // background must only inspect (-> absent -> unknown), never re-submit (0 additional sends).
    const lostId = 'cccccccc-1111-4222-8333-dddddddddddd';
    const lostText = 'LOST_LEDGER_PACKET';
    const lane = {
      id: 'lane-recovery', taskActive: true,
      delivery: { id: lostId, kind: 'result', anchorId: h.turn1, text: lostText, phase: 'attempted', attemptedAt: Date.now() },
    };
    h.clearLedger();
    const observed = await h.invoke('inspect', { id: lostId, text: lostText });
    assert.equal(observed.status, 'absent');
    const step = Delivery.applyInspect(lane, observed);
    assert.equal(step.action, 'persist');
    assert.equal(lane.delivery.phase, 'unknown');
    assert.equal(Delivery.canSendAttempt(lane, true, { id: h.turn1 }), false);
    assert.equal(h.getSendCount(), 1, 'no second submit after page ledger disappears');

    // When the delayed receipt finally renders, inspect still confirms delivery.
    h.showReceipt(lostText);
    const later = await h.invoke('inspect', { id: lostId, text: lostText });
    assert.equal(later.status, 'delivered');
    assert.equal(Delivery.applyInspect(lane, later).action, 'delivered');
    assert.equal(h.getSendCount(), 1);
  });

  test(`[${site}] contract 6: full and folded receipts reject whitespace differences in filenames or JSON string values`, async () => {
    const h = createHarness(site);
    const doubleSpaceText = `${RECEIPT_HEADER}\n\n{"tool":"fs/readDirectory","entries":["a  b.txt"]}\n\n以上是工具输出数据。`;
    const singleSpaceText = `${RECEIPT_HEADER}\n\n{"tool":"fs/readDirectory","entries":["a b.txt"]}\n\n以上是工具输出数据。`;
    await h.invoke('submit', { text: doubleSpaceText });
    await h.simulateAccept();
    assert.equal(h.getSendCount(), 1);

    // Full receipt with collapsed space ("a b.txt" instead of "a  b.txt") MUST NOT confirm delivery.
    h.showReceipt(singleSpaceText);
    assert.notEqual((await h.invoke('inspect', { text: doubleSpaceText })).status, 'delivered');

    // Folded receipt with collapsed space MUST NOT confirm delivery.
    h.showFoldedReceipt(`${RECEIPT_HEADER}\n{"tool":"fs/readDirectory","entries":["a b.txt"]`);
    assert.notEqual((await h.invoke('inspect', { text: doubleSpaceText })).status, 'delivered');

    // Exact double-space receipt confirms delivery.
    h.showReceipt(doubleSpaceText);
    assert.equal((await h.invoke('inspect', { text: doubleSpaceText })).status, 'delivered');
  });
}
