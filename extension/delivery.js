// Pure delivery state machine shared by background.js, panel view, and tests.

export const DELIVERY_PHASES = new Set(['queued', 'blocked', 'attempted', 'unknown']);
const ATTEMPT_TIMEOUT_MS = 90000;

export const isTurnValid = result => result?.status === 'ready';

export const isIntroPacket = (lane, packet) => !!packet && (packet.kind === 'intro' || packet.id === `intro-${lane?.id}`);

export const hasValidIdentity = packet =>
  typeof packet?.id === 'string' && packet.id.length > 0 &&
  typeof packet.text === 'string' && packet.text.length > 0 &&
  typeof packet.anchorId === 'string' && packet.anchorId.length > 0;

export const isUncertain = packet =>
  !!packet && (packet.phase === 'attempted' || packet.phase === 'unknown' || !!packet.attemptedAt || !!packet.missingEvidence);

export function normalizePacket(lane, packet) {
  if (!packet || typeof packet !== 'object') return null;
  const kind = packet.kind === 'intro' || packet.kind === 'result'
    ? packet.kind
    : (packet.id === `intro-${lane?.id}` ? 'intro' : 'result');
  const normalized = { ...packet, kind };
  if (!hasValidIdentity(normalized)) {
    normalized.phase = 'unknown';
    normalized.missingEvidence = true;
    return normalized;
  }
  const hasAttempt = Number.isFinite(normalized.attemptedAt) && normalized.attemptedAt > 0;
  if (hasAttempt && (normalized.phase === 'blocked' || normalized.phase === 'queued')) {
    normalized.phase = 'unknown';
  } else if (!DELIVERY_PHASES.has(normalized.phase)) {
    normalized.phase = 'unknown';
  }
  return normalized;
}

export function normalizeBridge(saved) {
  if (!saved || saved.version !== 1 || !saved.lanes || typeof saved.lanes !== 'object') return null;
  for (const lane of Object.values(saved.lanes)) {
    if (!lane || typeof lane !== 'object' || !lane.delivery) continue;
    lane.delivery = normalizePacket(lane, lane.delivery);
    if (lane.delivery && !isIntroPacket(lane, lane.delivery) && !lane.lastResult && typeof lane.delivery.text === 'string') {
      lane.lastResult = lane.delivery.text;
    }
  }
  return saved;
}

export const canRetry = (lane, isEnabled) =>
  !!isEnabled && !!lane?.taskActive && !!lane.delivery &&
  lane.delivery.phase === 'blocked' && !isUncertain(lane.delivery) && hasValidIdentity(lane.delivery);

export const canRecover = (lane, hasNativeJob, uncertainNative) =>
  !hasNativeJob && !uncertainNative && !!lane?.delivery &&
  (lane.delivery.phase === 'blocked' || isUncertain(lane.delivery));

export const canDeferIntro = (lane, deferRequested) =>
  deferRequested === true && isIntroPacket(lane, lane?.delivery) &&
  !isUncertain(lane.delivery) && (lane.delivery.phase === 'queued' || lane.delivery.phase === 'blocked');

export const canAdoptIntro = lane =>
  !lane?.introduced && isIntroPacket(lane, lane?.delivery) &&
  !isUncertain(lane.delivery) && (lane.delivery.phase === 'queued' || lane.delivery.phase === 'blocked');

export function canSendAttempt(lane, isEnabled, anchor) {
  const packet = lane?.delivery;
  if (!packet || isUncertain(packet) || !hasValidIdentity(packet)) return false;
  const awaitingPage = isIntroPacket(lane, packet) && [undefined, 'unsupported', 'restricted'].includes(packet.blockReason);
  return !!isEnabled && !!lane.taskActive && anchor?.id === packet.anchorId && (packet.phase !== 'blocked' || awaitingPage);
}

export function createIntroPacket({ laneId, anchorId, text, source }) {
  return { id: `intro-${laneId}`, kind: 'intro', source, anchorId, text, phase: 'queued' };
}

export function recordResultPacket(lane, { requestId, taskId, anchorId, text, source }) {
  if (lane.delivery?.id === requestId) return { packet: lane.delivery, duplicate: true };
  const packet = {
    id: requestId, kind: 'result', taskId, source, anchorId, text,
    phase: lane.taskActive ? 'queued' : 'blocked',
  };
  lane.delivery = packet;
  return { packet, duplicate: false };
}

export function pauseDelivery(lane) {
  const packet = lane?.delivery;
  if (!packet || isUncertain(packet)) return false;
  if (isIntroPacket(lane, packet)) {
    lane.delivery = null;
    return true;
  }
  if (packet.phase === 'queued') {
    packet.phase = 'blocked';
    return true;
  }
  return false;
}

export function applyInspect(lane, observed, now = Date.now()) {
  const packet = lane?.delivery;
  if (!packet) return { action: 'wait' };
  if (observed?.status === 'delivered') return { action: 'delivered' };
  if (isUncertain(packet)) {
    const expired = !Number.isFinite(packet.attemptedAt) || now - packet.attemptedAt > ATTEMPT_TIMEOUT_MS;
    if (packet.phase !== 'unknown' && (observed?.status === 'unknown' || observed?.status === 'absent' || expired)) {
      packet.phase = 'unknown';
      lane.error = lane.notice = '回传待确认。结果已保留，请核对原对话。';
      return { action: 'persist' };
    }
    return { action: 'wait' };
  }
  return { action: 'continue' };
}

export function applyProbe(lane, probe) {
  const packet = lane?.delivery;
  if (!packet) return { action: 'wait' };
  if (probe?.status === 'delivered') return { action: 'delivered' };
  if (probe?.status === 'blocked' && probe.reason === 'busy') return { action: 'wait' };
  if (probe?.reason === 'stale-composer' && isIntroPacket(lane, packet)) return { action: 'refresh-composer' };
  if (probe?.status === 'ready') return { action: 'submit' };
  const reason = probe?.reason || 'unavailable';
  if (packet.phase !== 'blocked' || packet.blockReason !== reason) {
    packet.phase = 'blocked';
    packet.blockReason = reason;
    lane.error = lane.notice = isIntroPacket(lane, packet) && (reason === 'unsupported' || reason === 'restricted')
      ? '等待网页提交入口就绪。'
      : '回传条件已改变。结果已保留，请检查原对话。';
    return { action: 'persist' };
  }
  return { action: 'wait' };
}

export function beginAttempt(packet, now = Date.now()) {
  packet.phase = 'attempted';
  packet.attemptedAt = now;
  delete packet.blockReason;
}

export function abortUnattempted(packet, reason = 'disconnected') {
  delete packet.attemptedAt;
  packet.phase = 'blocked';
  packet.blockReason = reason;
}

export function applySubmitResult(lane, result) {
  const packet = lane?.delivery;
  if (!packet) return { action: 'wait' };
  if (result?.status === 'delivered') return { action: 'delivered' };
  if (result?.status === 'blocked') {
    delete packet.attemptedAt;
    packet.blockReason = result.reason || 'unavailable';
    packet.phase = result.reason === 'busy' ? 'queued' : 'blocked';
    if (packet.phase === 'blocked') lane.error = lane.notice = '网页提交被阻止。结果已保留，请检查原对话。';
    return { action: 'persist' };
  }
  if (result?.status === 'pending' || result?.status === 'accepted') return { action: 'wait' };
  packet.phase = 'unknown';
  lane.error = lane.notice = '回传待确认。结果已保留，请核对原对话。';
  return { action: 'persist' };
}

export function applyDispatchError(lane, message) {
  const packet = lane?.delivery;
  if (!packet) return { action: 'wait' };
  if (packet.phase === 'queued' && !isUncertain(packet)) {
    packet.phase = 'blocked';
    packet.blockReason = 'dispatch-error';
    lane.error = lane.notice = `回传已暂停：${message}。`;
    return { action: 'persist' };
  }
  if (isUncertain(packet) && (packet.phase !== 'unknown' || packet.blockReason !== 'dispatch-error')) {
    packet.phase = 'unknown';
    packet.blockReason = 'dispatch-error';
    lane.error = lane.notice = `回传已暂停：${message}。`;
    return { action: 'persist' };
  }
  return { action: 'wait' };
}

export function retryDelivery(lane, isEnabled) {
  if (!canRetry(lane, isEnabled)) throw new Error('当前对话没有可重试的发送。');
  lane.delivery.phase = 'queued';
  delete lane.delivery.blockReason;
  lane.error = '';
}

export function recoverDelivery(lane, { hasNativeJob, uncertainNative, newId }) {
  if (!canRecover(lane, hasNativeJob, uncertainNative)) throw new Error('当前对话没有可恢复的回传。');
  if (!isIntroPacket(lane, lane.delivery) && lane.delivery.text && !lane.lastResult) {
    lane.lastResult = lane.delivery.text;
  }
  if ((isIntroPacket(lane, lane.delivery) || !lane.introduced) && newId) lane.id = newId;
  lane.delivery = null;
  lane.taskActive = false;
  lane.waitingForReply = null;
  lane.error = '';
  lane.notice = '已保留上次结果，可以在原对话发起新任务。';
}
