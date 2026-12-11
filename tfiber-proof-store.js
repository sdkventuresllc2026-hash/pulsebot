const { mutate, readLeaderboard } = require('./storage');
const { normalizeTmoOrderId, proofExpiresAt, tfiberPlanForSpeed } = require('./tfiber-proof');

function ensureTfiberProofState(data) {
  data.tfiberProofs = data.tfiberProofs && typeof data.tfiberProofs === 'object' ? data.tfiberProofs : {};
  data.tfiberProofs.pending =
    data.tfiberProofs.pending && typeof data.tfiberProofs.pending === 'object' ? data.tfiberProofs.pending : {};
  data.tfiberProofs.events = Array.isArray(data.tfiberProofs.events) ? data.tfiberProofs.events : [];
  return data.tfiberProofs;
}

function pendingFromLog({ logEntry, guildId, channelId, blitzName, marketIdentity, result, now = new Date() }) {
  return {
    logId: logEntry.id,
    userId: logEntry.userId,
    displayName: logEntry.displayName,
    username: logEntry.username,
    guildId: guildId || null,
    channelId: channelId || logEntry.channelId || null,
    messageId: logEntry.sourceMessageId || null,
    speed: logEntry.speed,
    plan: tfiberPlanForSpeed(logEntry.speed),
    timestamp: logEntry.timestamp,
    blitzName: blitzName || logEntry.blitzName || null,
    marketId: marketIdentity?.marketId || logEntry.marketId || null,
    marketName: marketIdentity?.marketName || logEntry.marketName || null,
    tmoOrderId: result?.tmoOrderId || null,
    proofStatus: result?.status || 'NEEDS_SCREENSHOT',
    osOrderId: result?.orderId || null,
    osProofId: result?.proofId || null,
    createdAt: now.toISOString(),
    expiresAt: proofExpiresAt(now).toISOString(),
    reminders: {
      immediateAt: now.toISOString(),
      endOfDayAt: null,
      finalAt: null,
      expiredAt: null,
    },
  };
}

async function recordTfiberProofAttempt({ logEntry, guildId, channelId, blitzName, marketIdentity, result, now = new Date() }) {
  if (!logEntry?.id) return null;
  let pending = null;
  await mutate((data) => {
    const state = ensureTfiberProofState(data);
    const log = (data.logs || []).find((item) => item.id === logEntry.id);
    if (log) {
      log.tfiberProofStatus = result?.status || 'UNKNOWN';
      log.tfiberOsOrderId = result?.orderId || null;
      log.tfiberProofId = result?.proofId || null;
      log.tfiberProofExpiresAt = result?.status === 'NEEDS_SCREENSHOT' ? proofExpiresAt(now).toISOString() : null;
    }

    if (result?.status === 'NEEDS_SCREENSHOT' || result?.status === 'NEEDS_REVIEW' || result?.status === 'UNLINKED_USER') {
      pending = pendingFromLog({ logEntry, guildId, channelId, blitzName, marketIdentity, result, now });
      state.pending[logEntry.id] = pending;
    } else {
      delete state.pending[logEntry.id];
    }

    state.events.push({
      at: now.toISOString(),
      logId: logEntry.id,
      userId: logEntry.userId,
      status: result?.status || 'UNKNOWN',
      osOrderId: result?.orderId || null,
      osProofId: result?.proofId || null,
      message: result?.message || null,
    });
    if (state.events.length > 500) state.events = state.events.slice(-500);
    return data;
  });
  return pending;
}

async function markTfiberProofResolved({ logId, result, now = new Date() }) {
  await mutate((data) => {
    const state = ensureTfiberProofState(data);
    const pending = state.pending[logId];
    delete state.pending[logId];
    const log = (data.logs || []).find((item) => item.id === logId);
    if (log) {
      log.tfiberProofStatus = result?.status || 'PROOF_ATTACHED';
      log.tfiberOsOrderId = result?.orderId || null;
      log.tfiberProofId = result?.proofId || null;
      log.tfiberProofResolvedAt = now.toISOString();
      log.tfiberProofExpiresAt = null;
    }
    state.events.push({
      at: now.toISOString(),
      logId,
      userId: pending?.userId || log?.userId || null,
      status: result?.status || 'PROOF_ATTACHED',
      osOrderId: result?.orderId || null,
      osProofId: result?.proofId || null,
      message: result?.message || null,
    });
    return data;
  });
}

function activePendingForUser(state, userId) {
  return Object.values(state.pending || {})
    .filter((item) => item && item.userId === userId && !item.reminders?.expiredAt)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

function selectPendingTfiberProof(pendingItems, { tmoOrderId } = {}) {
  const pending = (pendingItems || [])
    .filter((item) => item && !item.reminders?.expiredAt)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  if (!pending.length) return { pending: null, reason: 'none', pendingCount: 0 };

  const normalizedTmoOrderId = normalizeTmoOrderId(tmoOrderId);
  if (normalizedTmoOrderId) {
    const matches = pending.filter((item) => normalizeTmoOrderId(item.tmoOrderId) === normalizedTmoOrderId);
    if (matches.length === 1) return { pending: matches[0], reason: 'matched_tmo', pendingCount: pending.length };
    if (matches.length > 1) return { pending: null, reason: 'duplicate_tmo_pending', pendingCount: pending.length };
    if (pending.length === 1 && !normalizeTmoOrderId(pending[0].tmoOrderId)) {
      return { pending: pending[0], reason: 'single_pending_with_tmo', pendingCount: pending.length };
    }
    return { pending: null, reason: 'tmo_not_matched', pendingCount: pending.length };
  }

  if (pending.length === 1) return { pending: pending[0], reason: 'single_pending', pendingCount: 1 };
  return { pending: null, reason: 'ambiguous', pendingCount: pending.length };
}

function pendingFromRecentLog(log, { guildId = null, marketIdentity = null, blitzName = null } = {}) {
  return {
    logId: log.id,
    userId: log.userId,
    displayName: log.displayName,
    username: log.username,
    guildId,
    channelId: log.channelId || null,
    messageId: log.sourceMessageId || null,
    speed: log.speed,
    plan: tfiberPlanForSpeed(log.speed),
    timestamp: log.timestamp,
    blitzName: blitzName || log.blitzName || null,
    marketId: marketIdentity?.marketId || log.marketId || null,
    marketName: marketIdentity?.marketName || log.marketName || null,
    tmoOrderId: log.tfiberTmoOrderId || null,
    proofStatus: log.tfiberProofStatus || 'NEEDS_SCREENSHOT',
    osOrderId: log.tfiberOsOrderId || null,
    osProofId: log.tfiberProofId || null,
    createdAt: log.timestamp,
    expiresAt: log.tfiberProofExpiresAt || proofExpiresAt(new Date(log.timestamp || Date.now())).toISOString(),
    reminders: {},
  };
}

function selectRecentTfiberProofLog(logs, {
  userId,
  channelId,
  messageTimestamp,
  windowMs,
  guildId = null,
  marketIdentity = null,
  blitzName = null,
} = {}) {
  const at = Number(messageTimestamp);
  const effectiveWindowMs = Number(windowMs);
  if (!userId || !channelId || !Number.isFinite(at) || !Number.isFinite(effectiveWindowMs)) {
    return { pending: null, reason: 'invalid', candidateCount: 0 };
  }
  const candidates = (logs || [])
    .filter((log) => log && !log.removed)
    .filter((log) => log.userId === userId && log.channelId === channelId)
    .filter((log) => ['5gig', '2gig', '1gig', '500mb', '300mb', '200mb'].includes(log.speed))
    .filter((log) => !log.tfiberOsOrderId)
    // a deal that was logged from its own screenshot never takes another screenshot (2026-10-20 fix)
    .filter((log) => !log.tfiberFromScreenshot)
    .filter((log) => !log.tfiberProofStatus || ['NEEDS_SCREENSHOT', 'NEEDS_REVIEW', 'UNLINKED_USER'].includes(log.tfiberProofStatus))
    .map((log) => ({ log, timestamp: Date.parse(log.timestamp || '') }))
    .filter((item) => Number.isFinite(item.timestamp))
    .filter((item) => item.timestamp <= at && at - item.timestamp <= effectiveWindowMs)
    .sort((a, b) => b.timestamp - a.timestamp);

  if (candidates.length !== 1) {
    return { pending: null, reason: candidates.length ? 'ambiguous_recent_logs' : 'none', candidateCount: candidates.length };
  }
  return {
    pending: pendingFromRecentLog(candidates[0].log, { guildId, marketIdentity, blitzName }),
    reason: 'single_recent_log',
    candidateCount: 1,
  };
}

/**
 * Where a channel screenshot goes when no open request carries its TMO id (owner 2026-10-29, Caleb Head, #michigan):
 *  - a reply to a deal post (or to the "1g" under it) → that request, however old;
 *  - else the rep's open request from this shift (maxAgeMs) in this chat that is still waiting for its FIRST screenshot.
 *    Two waiting ("2x 1g" then two screenshots): the oldest first, the next screenshot takes the next one (Danny 12/11).
 * A request that already got a screenshot (NEEDS_REVIEW) or one from an earlier shift is never adopted on time alone:
 * that glued a new day's order onto a 17-hour-old "1g" and left the real "1g" six seconds later asking for a screenshot.
 */
function selectAdoptablePending(pendingItems, { nowMs, maxAgeMs, replyToMessageId = null, channelId = null } = {}) {
  const open = (pendingItems || []).filter((item) => item && !item.reminders?.expiredAt)
    // same chat only; a request saved with no channel is not ruled out
    .filter((item) => !channelId || !item.channelId || String(item.channelId) === String(channelId));
  if (replyToMessageId) {
    const replied = open.find((item) => item.messageId && String(item.messageId) === String(replyToMessageId));
    if (replied) return { pending: replied, reason: 'replied_to_deal' };
  }
  const at = (item) => Date.parse(item.timestamp || item.createdAt || '');
  const fresh = open
    .filter((item) => (item.proofStatus || 'NEEDS_SCREENSHOT') === 'NEEDS_SCREENSHOT' && Number.isFinite(at(item)) && Math.abs(Number(nowMs) - at(item)) <= Number(maxAgeMs))
    .sort((a, b) => at(a) - at(b));
  if (!fresh.length) return { pending: null, reason: 'none' };
  return { pending: fresh[0], reason: fresh.length === 1 ? 'single_fresh_pending' : 'oldest_fresh_pending' };
}

/** The rep's deal that their own screenshot logged moments ago in this channel and no typed speed has confirmed yet:
 *  a "1g" typed right after it is that deal, not a second one (owner 2026-10-29). */
function recentScreenshotDeal(logs, { userId, channelId, nowMs, windowMs } = {}) {
  return (logs || [])
    .filter((log) => log && !log.removed && log.userId === userId && log.channelId === channelId)
    .filter((log) => log.tfiberFromScreenshot && !log.tfiberTypedConfirmMessageId)
    .map((log) => ({ log, at: Date.parse(log.timestamp || '') }))
    // either side: the log is stamped when the OCR finishes, usually AFTER the Discord time of the "1g" typed right behind it
    .filter(({ at }) => Number.isFinite(at) && Math.abs(nowMs - at) <= windowMs)
    .sort((a, b) => b.at - a.at)[0]?.log || null;
}

async function confirmScreenshotDealTyped(logId, messageId) {
  await mutate((data) => {
    const log = (data.logs || []).find((item) => item.id === logId);
    if (log) log.tfiberTypedConfirmMessageId = String(messageId);
    return data;
  });
}

async function selectPendingForUser(userId, { tmoOrderId } = {}) {
  const data = await readLeaderboard();
  const state = ensureTfiberProofState(data);
  return selectPendingTfiberProof(activePendingForUser(state, userId), { tmoOrderId });
}

async function latestPendingForUser(userId) {
  const { pending } = await selectPendingForUser(userId);
  return pending;
}

/** Every open (not expired) proof request, for combined per-rep reminders and the admin view. */
async function listOpenPending() {
  const data = await readLeaderboard();
  const state = ensureTfiberProofState(data);
  return Object.values(state.pending || {}).filter((item) => item && !item.reminders?.expiredAt);
}

async function collectDueTfiberProofActions(now = new Date()) {
  const due = [];
  await mutate((data) => {
    const state = ensureTfiberProofState(data);
    const nowMs = now.getTime();
    for (const pending of Object.values(state.pending || {})) {
      if (!pending?.logId || pending.reminders?.expiredAt) continue;
      const createdMs = Date.parse(pending.createdAt || pending.timestamp || '');
      const expiresMs = Date.parse(pending.expiresAt || '');
      const reminders = pending.reminders || {};
      pending.reminders = reminders;

      if (Number.isFinite(expiresMs) && nowMs >= expiresMs) {
        reminders.expiredAt = now.toISOString();
        pending.proofStatus = 'EXPIRED';
        const log = (data.logs || []).find((item) => item.id === pending.logId);
        if (log) {
          log.removed = true;
          log.removedAt = now.toISOString();
          log.removedReason = 'T-Fiber screenshot proof not received within 48 hours.';
          log.tfiberProofStatus = 'EXPIRED';
        }
        due.push({ type: 'expired', pending });
        continue;
      }

      if (!reminders.endOfDayAt && Number.isFinite(createdMs) && nowMs - createdMs >= 8 * 60 * 60 * 1000) {
        reminders.endOfDayAt = now.toISOString();
        due.push({ type: 'end_of_day', pending });
      }

      if (!reminders.finalAt && Number.isFinite(expiresMs) && expiresMs - nowMs <= 4 * 60 * 60 * 1000) {
        reminders.finalAt = now.toISOString();
        due.push({ type: 'final', pending });
      }
    }
    return data;
  });
  return due;
}

/**
 * Admin "pulse waive @rep": the rep's deals do not need T-Fiber proof (their market sells Kinetic).
 * Drops every open proof request for the rep and restores ONLY deals the proof expiry removed —
 * a deal an admin removed for any other reason stays removed.
 */
const removedByProofExpiry = (log) => Boolean(log && log.removed && log.tfiberProofStatus === 'EXPIRED');

/** Deals the 48h proof expiry took out of totals (and nothing else did). */
async function listProofRemovedLogs() {
  const data = await readLeaderboard();
  return (data.logs || []).filter(removedByProofExpiry);
}

/**
 * Drop open proof requests (by log id) and put expiry-removed deals (by log id) back in totals.
 * Restores ONLY deals the proof expiry removed — a deal an admin removed for any other reason
 * stays removed. Shared by "pulse waive" and the rule reconcile.
 */
async function releaseTfiberProofs({ dropLogIds = [], restoreLogIds = [], reason = null, actorId = null, now = new Date() } = {}) {
  const result = { pendingCleared: 0, logsRestored: 0 };
  const drop = new Set(dropLogIds), restore = new Set(restoreLogIds);
  if (!drop.size && !restore.size) return result;
  await mutate((data) => {
    const state = ensureTfiberProofState(data);
    for (const logId of drop) {
      if (!state.pending[logId]) continue;
      delete state.pending[logId];
      result.pendingCleared += 1;
    }
    for (const log of data.logs || []) {
      if (!log) continue;
      if (restore.has(log.id) && removedByProofExpiry(log)) {
        log.removed = false;
        log.removedAt = null;
        log.removedReason = null;
        result.logsRestored += 1;
      }
      if ((drop.has(log.id) || restore.has(log.id)) && log.tfiberProofStatus !== 'PROOF_ATTACHED' && log.tfiberProofStatus !== 'ORDER_CREATED') {
        log.tfiberProofStatus = 'WAIVED';
        log.tfiberProofExpiresAt = null;
      }
    }
    state.events.push({ at: now.toISOString(), logId: null, userId: null, status: 'WAIVED', reason, actorId, ...result });
    return data;
  });
  return result;
}

/** Admin "pulse waive @rep": every open request for the rep dropped, every expiry-removed deal restored. */
async function waiveTfiberProofsForUser(userId, { waivedBy = null, now = new Date() } = {}) {
  if (!userId) return { pendingCleared: 0, logsRestored: 0 };
  const data = await readLeaderboard();
  const state = ensureTfiberProofState(data);
  const dropLogIds = Object.values(state.pending || {}).filter((p) => p?.userId === userId).map((p) => p.logId);
  const restoreLogIds = (data.logs || []).filter((l) => l?.userId === userId && removedByProofExpiry(l)).map((l) => l.id);
  return releaseTfiberProofs({ dropLogIds, restoreLogIds, reason: 'admin waive', actorId: waivedBy, now });
}

module.exports = {
  ensureTfiberProofState,
  pendingFromLog,
  recordTfiberProofAttempt,
  markTfiberProofResolved,
  selectPendingTfiberProof,
  selectRecentTfiberProofLog,
  selectAdoptablePending,
  recentScreenshotDeal,
  confirmScreenshotDealTyped,
  selectPendingForUser,
  latestPendingForUser,
  listOpenPending,
  collectDueTfiberProofActions,
  listProofRemovedLogs,
  releaseTfiberProofs,
  waiveTfiberProofsForUser,
};
