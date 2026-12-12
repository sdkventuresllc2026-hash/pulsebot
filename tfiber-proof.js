const TFIBER_PROOF_EXPIRATION_HOURS = 48;
const IMAGE_CONTENT_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp']);

function normalizeTmoOrderId(value) {
  const normalized = String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '');
  const match = normalized.match(/^TMO(20\d{2})(\d{2})(\d{2})([A-Z0-9]{5})$/);
  if (!match) return null;
  const month = Number(match[2]);
  const day = Number(match[3]);
  return month >= 1 && month <= 12 && day >= 1 && day <= 31 ? normalized : null;
}

function extractTmoOrderId(value) {
  const match = String(value || '').match(/\bTMO(?:-?[A-Z0-9]){13}\b/i);
  return normalizeTmoOrderId(match && match[0]);
}

// ponytail: pinned Kinetic channels — belt-and-braces for channels that may not be mapped to a
// market yet. Ohio crew channel (DLO / anthony mooch / ashton / Kolbee) sells Kinetic since 2026-08-24.
// Remove an id once its market carries isp=Kinetic.
const KINETIC_CHANNEL_IDS = new Set(['1535388250967904327']);

function looksLikeTfiberContext({ channelId, channelName, blitzName, marketName, marketId, marketIsp }) {
  if (channelId && KINETIC_CHANNEL_IDS.has(String(channelId))) return false;
  // An explicit ISP on the market wins over name-sniffing, both ways: a market set to "Kinetic"
  // never needs a TMO screenshot even if its channel is called "dayton"; a market set to
  // "T-Fiber" always does. (Ohio crews moved from T-Fiber to Kinetic in the same channel, 2026-08.)
  const isp = String(marketIsp || '').trim().toLowerCase();
  if (isp) return /\bt[-\s]?fiber\b|\bt[-\s]?mobile\b|\btmo\b/.test(isp);
  const haystack = [channelName, blitzName, marketName, marketId].filter(Boolean).join(' ').toLowerCase();
  return /\bt[-\s]?fiber\b|\bt[-\s]?mobile\b|\btmo\b|\bwilmington(?:-nc)?\b|\bjacksonville\b|\bgoldsboro\b|\bdayton\b/.test(haystack); // ohio removed: that channel sells Kinetic, no TMO proof
}

function requiresTfiberProof({ speeds, channelId, channelName, blitzName, marketName, marketId, marketIsp }) {
  return Array.isArray(speeds) && speeds.length > 0 && looksLikeTfiberContext({ channelId, channelName, blitzName, marketName, marketId, marketIsp });
}

function attachmentIsScreenshot(att) {
  const contentType = String(att?.contentType || '').toLowerCase();
  const name = String(att?.name || att?.filename || '').toLowerCase();
  if (IMAGE_CONTENT_TYPES.has(contentType)) return true;
  return /\.(png|jpe?g|webp)$/i.test(name);
}

function extractDiscordAttachments(message) {
  const values = Array.from(message?.attachments?.values?.() || []);
  return values.map((att) => ({
    id: att.id || null,
    name: att.name || null,
    contentType: att.contentType || null,
    url: att.url || null,
    proxyURL: att.proxyURL || null,
    size: att.size || null,
    isScreenshot: attachmentIsScreenshot(att),
  }));
}

function hasScreenshotAttachment(message) {
  return extractDiscordAttachments(message).some((att) => att.isScreenshot);
}

function proofExpiresAt(now = new Date()) {
  return new Date(now.getTime() + TFIBER_PROOF_EXPIRATION_HOURS * 60 * 60 * 1000);
}

function tfiberPlanForSpeed(speed) {
  if (speed === '5gig') return 'T-Fiber 5 Gig';
  if (speed === '2gig') return 'T-Fiber 2 Gig';
  if (speed === '1gig') return 'T-Fiber 1 Gig';
  if (speed === '500' || speed === '500mb') return 'T-Fiber 500 Mbps';
  if (speed === '300' || speed === '300mb') return 'T-Fiber 300 Mbps';
  if (speed === '200' || speed === '200mb') return 'T-Fiber 200 Mbps';
  return 'T-Fiber';
}

function buildTfiberProofPayload({ message, logEntry, speed, blitzName, marketIdentity, hasScreenshot, now = new Date() }) {
  const attachments = extractDiscordAttachments(message);
  const tmoOrderId = extractTmoOrderId(message?.content);
  return {
    idempotencyKey: `pulse-log:${logEntry.id}:tfiber-proof`,
    discordGuildId: message.guild?.id || null,
    discordChannelId: message.channel?.id || logEntry.channelId || null,
    discordMessageId: message.id || logEntry.sourceMessageId || null,
    discordUserId: message.author.id,
    discordNickname: logEntry.displayName || message.member?.displayName || message.author.username,
    tmoOrderId,
    tmoOrderIdSource: tmoOrderId ? 'MESSAGE_TEXT' : null,
    confidence: tmoOrderId ? 1 : null,
    hasScreenshot,
    attachments,
    rawText: message.content || null,
    plan: tfiberPlanForSpeed(speed),
    saleDate: logEntry.timestamp || now.toISOString(),
    marketId: marketIdentity?.marketId || null,
    marketName: marketIdentity?.marketName || blitzName || null,
    missingFields: hasScreenshot ? ['serviceAddress', 'contactInfo', 'installationDetails'] : ['screenshot'],
  };
}

function buildTfiberDmPayload({ message, pending, hasScreenshot }) {
  const attachments = extractDiscordAttachments(message);
  const tmoOrderId = extractTmoOrderId(message?.content) || pending.tmoOrderId || null;
  return {
    idempotencyKey: `pulse-log:${pending.logId}:tfiber-proof:${message.id}`,
    discordGuildId: pending.guildId || null,
    discordChannelId: pending.channelId || null,
    discordMessageId: message.id || null,
    discordUserId: message.author.id,
    discordNickname: pending.displayName || message.author.username,
    tmoOrderId,
    tmoOrderIdSource: tmoOrderId ? 'DM_TEXT_OR_PENDING' : null,
    confidence: tmoOrderId ? 1 : null,
    hasScreenshot,
    attachments,
    rawText: message.content || null,
    plan: pending.plan || tfiberPlanForSpeed(pending.speed),
    saleDate: pending.timestamp || null,
    marketId: pending.marketId || null,
    marketName: pending.marketName || pending.blitzName || null,
    missingFields: hasScreenshot ? ['serviceAddress', 'contactInfo', 'installationDetails'] : ['screenshot'],
  };
}

function formatTfiberProofLine(result) {
  if (!result) return null;
  const missing = Array.isArray(result.missingFields) ? result.missingFields : [];
  const missingContact = missing.some((field) => ['customerName', 'customerPhone', 'customerEmail'].includes(field));
  const missingAddress = missing.includes('serviceAddress');
  const missingInstall = missing.some((field) => ['installationDate', 'installationTimeWindow'].includes(field));
  const missingDetails = missingContact || missingAddress || missingInstall;
  // Danny 12/11: every "still needed" line says what to reply with. Contact wins over address, as before.
  const detailText = () => {
    const items = [
      missingContact ? "the customer's phone or email" : missingAddress ? 'the service address' : null,
      missingInstall ? 'the install date and time' : null,
    ].filter(Boolean);
    if (items.length === 1 && missingInstall) return 'Still needed: the install date and time. Reply to this with it, like Dec 21, 8 to 10 am.';
    return `Still needed: ${items.join(', and ')}. Reply to this with a screenshot that shows ${items.length > 1 ? 'them' : 'it'}.`;
  };
  if (result.status === 'ORDER_CREATED') {
    return missingDetails
      ? `Proof received. Saved to fibersales.co. ${detailText()}`
      : '-# Proof received. Saved to fibersales.co.';
  }
  if (result.status === 'PROOF_ATTACHED' || result.status === 'IDEMPOTENT_REPLAY') {
    return missingDetails
      ? `Proof received. Saved to fibersales.co. ${detailText()}`
      : '-# Proof received. Saved to fibersales.co.';
  }
  if (result.status === 'NEEDS_SCREENSHOT') return 'Proof needed. Reply to this with a screenshot from your T-Mobile order dashboard showing the TMO ID. Without it, this sale comes off the board after 48 hours.';
  if (result.status === 'UNLINKED_USER') return 'Proof held. Your Discord is not linked to fibersales.co yet. A manager will fix it.';
  if (result.status === 'NEEDS_REVIEW') return 'Proof needs review. Reply to this with the TMO order number or a clearer screenshot.';
  if (result.status === 'SYNC_DISABLED') return 'Proof saved in Pulse.';
  return `Proof status: ${result.message || result.status}.`;
}

const PROOF_NOT_IN = ['NEEDS_SCREENSHOT', 'NEEDS_REVIEW', 'UNLINKED_USER'];
/** ✅ only when the proof is really in (Danny 12/12, Rex: a ✅ next to "Proof needs review"). `shown` is the OS result,
 *  or, where Pulse only has what it showed (the speed buttons), the proof line itself. */
function proofIsIn(shown) {
  if (typeof shown === 'string') return !PROOF_NOT_IN.some((status) => shown === formatTfiberProofLine({ status }));
  return Boolean(shown) && shown.ok !== false && !PROOF_NOT_IN.includes(shown.status);
}

// ---- Reminder / admin text. Reps only ever post "1g", so the identifiers a reminder CAN name are
// the plan, the channel, the time posted, the TMO number if known, and a jump link to their post.
const DEFAULT_TZ = 'America/New_York';

function formatWhen(iso, tz = DEFAULT_TZ) {
  const d = new Date(iso || '');
  if (Number.isNaN(d.getTime())) return 'unknown time';
  return d.toLocaleString('en-US', { timeZone: tz, weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function pendingJumpLink(pending) {
  return pending?.guildId && pending?.channelId && pending?.messageId
    ? `https://discord.com/channels/${pending.guildId}/${pending.channelId}/${pending.messageId}`
    : null;
}

function pendingNeeds(pending) {
  return pending?.proofStatus === 'NEEDS_REVIEW'
    ? 'the T-Mobile order number (TMO…), plus a clearer screenshot if you have one'
    : 'a screenshot from your T-Mobile order dashboard showing the TMO ID';
}

function describePendingProof(pending, { tz } = {}) {
  const parts = [
    pending?.plan || tfiberPlanForSpeed(pending?.speed),
    pending?.channelId ? `<#${pending.channelId}>` : pending?.marketName || pending?.blitzName || null,
    `posted ${formatWhen(pending?.timestamp || pending?.createdAt, tz)}`,
    pending?.tmoOrderId ? `order ${pending.tmoOrderId}` : null,
  ].filter(Boolean);
  const link = pendingJumpLink(pending);
  return `${parts.join(' · ')}${link ? ` → ${link}` : ''}`;
}

/** One DM per rep listing EVERY open deal, so "which account?" is never a question. */
function formatTfiberReminderDm(type, pendings, { tz } = {}) {
  const list = (pendings || []).filter(Boolean);
  if (type === 'expired') {
    return `T-Fiber proof expired: ${describePendingProof(list[0], { tz })}. This deal is off the leaderboard until the screenshot comes in.`;
  }
  const many = list.length > 1;
  const header = type === 'final'
    ? `Final reminder: ${many ? `these ${list.length} T-Fiber deals expire` : 'this T-Fiber deal expires'} in about 4 hours.`
    : `T-Fiber proof needed for ${many ? `these ${list.length} deals` : 'this deal'}.`;
  const lines = list.map((p, i) => `${many ? `${i + 1}) ` : ''}${describePendingProof(p, { tz })} · needs ${pendingNeeds(p)} · expires ${formatWhen(p.expiresAt, tz)}`);
  return [header, ...lines, '', 'Reply here with the screenshot.'].join('\n');
}

/** Admin view (`pulse proofs`): everything open, grouped by rep, oldest first. */
function formatOpenProofsForAdmin(pendings, { tz, now = new Date() } = {}) {
  const list = (pendings || []).filter((p) => p && !p.reminders?.expiredAt);
  if (!list.length) return 'No open T-Fiber proof requests.';
  const byRep = new Map();
  for (const p of list) {
    const key = p.displayName || p.username || p.userId;
    byRep.set(key, [...(byRep.get(key) || []), p]);
  }
  const out = [`Open T-Fiber proof requests: ${list.length} across ${byRep.size} rep${byRep.size === 1 ? '' : 's'}`];
  for (const [rep, items] of [...byRep].sort((a, b) => b[1].length - a[1].length)) {
    out.push(`\n**${rep}** — ${items.length}`);
    for (const p of [...items].sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))) {
      const hoursLeft = Math.max(0, Math.round((Date.parse(p.expiresAt || '') - now.getTime()) / 36e5));
      out.push(`• ${describePendingProof(p, { tz })} — needs ${pendingNeeds(p)} · ${hoursLeft}h left`);
    }
  }
  return out.join('\n');
}

module.exports = {
  TFIBER_PROOF_EXPIRATION_HOURS,
  describePendingProof,
  formatTfiberReminderDm,
  formatOpenProofsForAdmin,
  normalizeTmoOrderId,
  extractTmoOrderId,
  looksLikeTfiberContext,
  requiresTfiberProof,
  extractDiscordAttachments,
  hasScreenshotAttachment,
  proofExpiresAt,
  buildTfiberProofPayload,
  buildTfiberDmPayload,
  formatTfiberProofLine,
  proofIsIn,
  tfiberPlanForSpeed,
};
