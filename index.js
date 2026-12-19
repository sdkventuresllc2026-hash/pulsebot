/**
 * Pulse — discord.js v14 bot (slash commands, local JSON DB)
 */

require('dotenv').config();
const fs = require('fs/promises');
const path = require('path');

const {
  Client,
  GatewayIntentBits,
  Partials,
  EmbedBuilder,
  AttachmentBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  PermissionsBitField,
  ChannelType,
} = require('discord.js');

const { SPEEDS, SPEED_LABELS, COLORS, GAMIFICATION_CONFIG, SLASH_HINTS, PULSE_BUILD } = require('./constants');

/** customId for the self-service real-name button + modal (see the interaction handler). */
const SET_NAME_ID = 'pulse:setname';

// Channel names are looked up by name in a few places. Centralised so a rename is one edit, and
// so the reliability audit has a single place to point at (R3). Overridable per deployment.
const WELCOME_CHANNEL = (process.env.WELCOME_CHANNEL || 'welcome').trim();
const MANAGEMENT_CHANNEL = (process.env.MANAGEMENT_CHANNEL || 'management').trim();
// Danny 2026-12-19: Friday 8 PM ET is the cutoff in fibersales.co. Pay is approved over the weekend; after that an edit
// in fibersales.co does not change the approved check, so anything urgent has to be texted to Danny before Monday.
const PAY_CUTOFF_REMINDERS = [
  { day: 5, hour: 9, text: "**Pay cutoff is tonight at 8 PM ET.** Make sure every expense, housing change and pay rate is right in fibersales.co. The org chart is what gets paid, so check your team on it today. Pay gets approved over the weekend, and once it is approved, changes in fibersales.co do not make that check. If something urgent comes up after 8, text Danny before Monday. Anything else goes on next week's check." },
];

/** The Set-My-Name button, attached directly to whatever message needs it. */
function setNameRow() {
  const { ActionRowBuilder: Row, ButtonBuilder: Btn, ButtonStyle: Style } = require('discord.js');
  return new Row().addComponents(
    new Btn().setCustomId(SET_NAME_ID).setLabel('Set My Name').setStyle(Style.Primary),
  );
}

/** Post to the manager review queue. Never throws — a failed notice must not break onboarding. */
/** Owner-only #pulse-log (2026-10-16): automatic updates (joins, matches, channel moves, access
 *  sync) and the "Who is?" prompts. Falls back to #management if the channel is missing. */
const PULSE_LOG_CHANNEL = (process.env.PULSE_LOG_CHANNEL || 'pulse-log').trim();
function pulseLogChannel(guild) {
  return guild?.channels?.cache?.find((c) => c.name === PULSE_LOG_CHANNEL && c.isTextBased?.())
    || guild?.channels?.cache?.find((c) => c.name === MANAGEMENT_CHANNEL && c.isTextBased?.());
}
async function notifyLog(guild, content) {
  try {
    const ch = pulseLogChannel(guild);
    if (!ch) return false;
    await ch.send({ content, allowedMentions: { parse: [] } });
    return true;
  } catch (err) {
    console.error('[Pulse] notifyLog failed:', err.message || err);
    return false;
  }
}

async function notifyManagement(guild, content) {
  try {
    const ch = guild?.channels?.cache?.find((c) => c.name === MANAGEMENT_CHANNEL && c.isTextBased?.());
    if (!ch) return false;
    await ch.send({ content, allowedMentions: { parse: [] } });
    return true;
  } catch (err) {
    console.error('[Pulse] notifyManagement failed:', err.message || err);
    return false;
  }
}
const {
  DATA_PATH,
  readLeaderboard,
  CORRUPT_CODE,
  mutate,
  appendSingleDealLog,
  appendMessageLogsBatch,
  backfillLogMarketTags,
} = require('./storage');
const { parseDealMessage, detectTextLogIntent, isQuickNaturalLog, looksLikeDealAttempt, missedReplyDue, MISSED_REPLY } = require('./deal-parser');
const { parseLeaderboardTextIntent, parseTextCommandIntent } = require('./leaderboard-text');
const {
  isApprovedDealChannel,
  resolveDealChannel,
  ensureDealChannelRegistered,
  isApprovedDealChannelId,
  channelNameMatchesDealRules,
  getApprovedChannelRules,
  listApprovedDealChannels,
  approveDealChannel,
  unapproveDealChannel,
  addMarket,
  updateMarket,
  changeMarketId,
  listMarkets,
  marketForChannel,
  connectChannelToMarket,
  removeChannelFromMarket,
  inferMarketForLog,
  approvedBlitzNameForChannel,
  channelApprovalDiagnostics,
  normalizeMarketId,
  isStoreCorrupt,
  ensureDefaultMarkets,
  deleteMarket,
  renameMarket,
  resolveMarket,
  getMarketById,
  APPROVED_CHANNELS_PATH,
} = require('./deal-channels');
const { liveCardForChat } = require('./archive-guard');
const { buildMarketAutocompleteChoices } = require('./market-autocomplete');
const {
  buildChannelAutocompleteChoices,
  resolveGuildTextChannel,
} = require('./channel-picker');
const { acquireProcessLock } = require('./process-lock');
const {
  buildPremiumDealConfirmation,
  SPEED_DISPLAY,
  buildDealHypeLine,
  selectHypeLine,
  PERSONAL_EVENTS,
  hypeTextsSimilar,
} = require('./premium-confirmation');
const {
  formatQuarterHeader,
  formatQuarterStatus,
  getSalesQuarter,
} = require('./day-quarters');
const {
  applyMarketChannelLock,
  assignRepToMarket,
  unassignRepFromMarkets,
  syncAllMarketChannelPermissions,
  ensureMarketRole,
  deleteMarketRole,
} = require('./market-access');
const {
  formatPhase3SpeedBreakdown,
  formatPhase3Leaderboard,
  formatPhase3Master,
  formatLeaderboard,
  salesCardInput,
  salesBoardMessage,
  resolveDateContext,
  asCard,
} = require('./leaderboard-format');
const { compactJoin } = require('./message-format');
const {
  ensureGamificationState,
  rememberLineId,
  markMilestoneOnce,
  deriveLeaderboardMovement,
  buildLeaderboardContext,
} = require('./gamification-engine');
const { postTfiberDiscordProof, postBlitzMove, postBlitzSeat, postRosterCheck, postBlitzLifecycle, kickCanvassSync } = require('./fiberSalesOsClient');
const accessSync = require('./access-sync');
const { replaceLiveBoard, boardFile } = require('./live-board');
const blitzSeat = require('./blitz-seat');
const doorBoard = require('./door-board');
const boardScope = require('./board-scope');

/** Owner sees every market on /master and /markets; everyone else sees their leaderboard group. */
function isOwnerViewer(userId, member) {
  if (isAdmin(userId)) return true;
  if (member?.permissions?.has?.(PermissionsBitField.Flags.Administrator)) return true;
  return Boolean(member?.roles?.cache?.some?.((r) => r.name === 'Owner'));
}

/** Cross-market boards follow the fibersales.co leaderboard rules (owner 2026-10-15). */
async function scopeLogsForViewer(logs, userId, member) {
  const scope = await boardScope.viewerScope(userId, isOwnerViewer(userId, member));
  return scope ? logs.filter(scope) : logs;
}
const { fetchAccessRoster, postOrderDetails, fetchBoardVersion, clearAccessRosterCache, fetchBoardCard } = require('./fiberSalesOsClient');

/** Discord follows the blitz board (owner 2026-10-15): put linked people into their blitz chat. */
async function seatFromBlitzBoard(guild) {
  const roster = await fetchAccessRoster();
  if (!roster.ok) return null;
  // Card = chat (owner 2026-12-01). Live: renames, new chats and trims run before the seat pass, adds after it.
  // One board pass at a time: two overlapping passes would create the same new chat twice.
  const board = BOARD_SYNC_MODE !== 'off' && roster.blitzes && !boardSyncBusy;
  if (board) boardSyncBusy = true;
  try {
    const done = board && BOARD_SYNC_MODE === 'live' ? await boardSyncBefore(guild, roster) : null;
    const out = await seatAfterBoard(guild, roster);
    if (board) await boardSyncAfter(guild, roster, done);
    if (board && BOARD_SYNC_MODE === 'live') await syncCrewTopics(guild).catch((err) => console.error(`[topic] ${err?.message || err}`));
    return out;
  } finally {
    if (board) boardSyncBusy = false;
  }
}

const boardSync = require('./board-sync');
const BOARD_SYNC_MODE = ['off', 'preview', 'live'].includes(String(process.env.PULSE_BOARD_SYNC || '').trim().toLowerCase())
  ? String(process.env.PULSE_BOARD_SYNC).trim().toLowerCase() : 'preview';
let boardSyncBusy = false;

async function boardSyncPlan(guild, roster) {
  const state = await boardSync.gatherBoardState(guild, roster, { botId: client.user.id, ...marketAccessOpts(), isExempt: (m) => isOwnerViewer(m.id, m) });
  const plan = boardSync.planBoardSync(state);
  // The card id is saved on the chat's market the first time its exact name matches, so a later card rename is found.
  for (const l of plan.links) updateMarket(l.marketId, { boardCardId: l.blitzId });
  for (const c of plan.carriers) { updateMarket(c.marketId, { isp: c.isp }); console.log(`[board-sync] ${c.marketId} carrier set to ${c.isp} from its blitz card`); }
  return plan;
}

/** Live only: renames, new chats, trims. Returns what was done plus failure lines. */
async function boardSyncBefore(guild, roster) {
  const plan = await boardSyncPlan(guild, roster);
  const done = { renames: [], creates: [], removes: [], adds: [], failed: [] };
  for (const r of plan.renames) {
    if (r.blocked) { done.renames.push(r); continue; }
    try {
      const lines = await renameMarketEverywhere(guild, { query: r.marketId, newName: r.to, by: 'blitz board', fromBoard: true });
      done.renames.push(r);
      done.failed.push(...lines.filter((l) => l.startsWith('⚠️')));
    } catch (err) { done.failed.push(`Could not rename #${r.chat}: ${err.message || err}`); }
  }
  for (const c of plan.creates) {
    try {
      const marketId = c.marketId || boardSync.uniqueMarketId(c.name, new Set(listMarkets().map((m) => m.marketId)));
      const { ch } = await openBlitzChat(guild, { marketName: c.name, marketId, isp: c.isp, by: 'blitz board' });
      updateMarket(marketId, { boardCardId: c.cardId });
      done.creates.push({ ...c, chat: ch.name });
    } catch (err) { done.failed.push(`Could not open #${c.chat}: ${err.message || err}`); }
  }
  const relock = new Set();
  const renamedTo = new Map(done.renames.filter((r) => !r.blocked).map((r) => [r.marketId, r.toChat]));
  for (const r0 of plan.removes) {
    const r = { ...r0, chat: renamedTo.get(r0.marketId) || r0.chat };
    try {
      // Same as /market manager-remove: change the record, then Discord roles follow it. Reps leave this market only.
      marketAssignments.removeRepMarketAssignment(r.userId, r.marketId);
      marketAssignments.removeManagerMarketAssignment(r.userId, r.marketId);
      await marketAssignments.reconcileMemberMarketRoles(guild, r.userId);
      relock.add(r.marketId);
      done.removes.push(r);
    } catch (err) { done.failed.push(`Could not remove ${realName(r.userId, r.userId)} from #${r.chat}: ${err.message || err}`); }
  }
  // Managers and hand adds can see a chat through their own channel permission, not the role. Re-lock the chat to
  // its record (what /market sync does) so a removed person really loses it.
  for (const marketId of relock) {
    const m = listMarkets().find((x) => x.marketId === marketId);
    for (const id of m?.channelIds || []) {
      const ch = guild.channels.cache.get(id);
      if (ch) await applyMarketChannelLock(ch, m, guild, client.user.id, marketAccessOpts()).catch((err) => done.failed.push(`Could not lock #${ch.name}: ${err.message || err}`));
    }
  }
  return done;
}

/** After the seat pass. Preview: post the plan once per change. Live: seat whoever the seat pass left out (managers on
 *  several cards), then post what was done. */
async function boardSyncAfter(guild, roster, done) {
  const plan = await boardSyncPlan(guild, roster);
  const personName = (id) => realName(id, guild.members.cache.get(id)?.displayName || id);
  if (!done) {
    const text = boardSync.formatBoardSync(plan, { personName, preview: true });
    if (text) console.log(`[board preview]\n${text}`); // every pass, logs only, so the plan can be read with railway logs
    const hash = require('crypto').createHash('sha1').update(text).digest('hex');
    const st = joinMatch.load();
    if (st.boardSyncHash === hash) return;
    st.boardSyncHash = hash; joinMatch.save(st);
    if (text) await notifyLog(guild, text);
    return;
  }
  for (const a of plan.adds) {
    if (!a.marketId) continue; // its chat could not be opened; reported above
    try {
      await blitzSeat.seatOne(guild, a.userId, a.marketId, a.manager, marketAccessOpts());
      done.adds.push(a);
    } catch (err) { done.failed.push(`Could not add ${personName(a.userId)} to #${a.chat}: ${err.message || err}`); }
  }
  const text = [boardSync.formatBoardSync(done, { personName, preview: false }), ...done.failed].filter(Boolean).join('\n');
  console.log(`[board] ${guild.name}: ${done.renames.length} renamed, ${done.creates.length} new, ${done.removes.length} removed, ${done.adds.length} added, ${done.failed.length} failed`);
  if (text) await notifyLog(guild, text.startsWith('Board sync') ? text.slice(0, 1990) : `Board sync\n${text}`.slice(0, 1990));
}

/** The add only seat pass (unchanged since 2026-10-15) plus its #pulse-log notes and onboarding DMs. */
async function seatAfterBoard(guild, roster) {
  const out = await blitzSeat.seatAll(guild, roster, marketAccessOpts());
  console.log(`[seat] ${guild.name}: ${out.seated} seated${out.missingChats.size ? `, no chat for: ${[...out.missingChats].join(', ')}` : ''}`);
  if (out.lines.length) await notifyLog(guild, ['💬 Market channels (from the fibersales.co blitz board)', ...out.lines].join('\n'));
  // Linked and working but on no blitz card = no chat, silently (2026-10-19). Say so once per person;
  // the flag clears when they get a card, so a later drop is reported again.
  const st = joinMatch.load(); st.noCard = st.noCard || {};
  const fresh = out.noCard.filter((p) => !st.noCard[p.discordUserId]);
  for (const id of Object.keys(st.noCard)) if (!out.noCard.some((p) => p.discordUserId === id)) delete st.noCard[id];
  for (const p of fresh) st.noCard[p.discordUserId] = new Date().toISOString();
  joinMatch.save(st);
  if (fresh.length) await notifyLog(guild, ['📋 On Discord but on no blitz card, so no market channel yet. Add them to a blitz on fibersales.co and the channel opens on its own.', ...fresh.map((p) => `• **${p.name}**`)].join('\n'));
  // One onboarding DM, the first time someone new (joined in the last 14 days) lands in a team channel.
  for (const s of out.seatedPeople) {
    if (!s.channelId || Date.now() - s.joinedAt > 14 * 86_400_000 || joinMatch.load().onboarded?.[s.userId]) continue;
    const member = guild.members.cache.get(s.userId);
    const text = joinMatch.onboardingDm({ name: realName(s.userId, member?.displayName), channelId: s.channelId, tfiber: s.tfiber });
    const ok = await member?.send({ content: text }).then(() => true).catch(() => false);
    const st2 = joinMatch.load(); st2.onboarded = st2.onboarded || {}; st2.onboarded[s.userId] = ok ? new Date().toISOString() : 'failed'; joinMatch.save(st2);
  }
  return out;
}

const joinMatch = require('./join-match');
const { realName, tidy } = require('./real-names');
const { postDiscordLink } = require('./fiberSalesOsClient');

/** Link a member to an exact OS person, then name, access and market channel follow. */
async function linkMemberToPerson(guild, member, person, matchedBy) {
  const linked = await postDiscordLink({ discordUserId: member.id, person, matchedBy });
  if (!linked.ok || !linked.linked) return { ok: false, reason: linked.reason || linked.message || 'not linked' };
  await member.setNickname(buildNickname(linked.name, null), 'Matched to fibersales.co').catch(() => null);
  await accessSync.reconcileOne(guild, member.id).catch(() => null);
  await seatFromBlitzBoard(guild).catch(() => null);
  return { ok: true, name: linked.name };
}

/** Personal invites for everyone not on Discord yet (every 3 min; cheap when nothing changed). */
async function runInviteMint(guild) {
  const roster = await fetchAccessRoster();
  if (!roster.ok) return;
  const out = await joinMatch.mintPass(guild, roster, { welcomeChannelName: WELCOME_CHANNEL });
  if (out.minted || out.retired) console.log(`[join] ${guild.name}: +${out.minted} invites, -${out.retired} retired`);
}

/** "Who is @x?" in #management with a pick-list, for members still unknown after 10 minutes. */
async function askWhoIs(guild, memberId, roster) {
  const { ActionRowBuilder, StringSelectMenuBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
  const ch = pulseLogChannel(guild);
  const m = guild.members.cache.get(memberId) || (await guild.members.fetch(memberId).catch(() => null));
  const hints = m ? [m.displayName, m.user.username, m.user.globalName].filter(Boolean) : [];
  const options = joinMatch.pickerOptions(roster, hints);
  if (!ch) return false;
  const rows = [];
  if (options.length) rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`${joinMatch.WHOIS_ID}${memberId}`).setPlaceholder('Pick who this is (best guesses first)').addOptions(options)));
  rows.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`${joinMatch.WHOIS_TYPE_ID}${memberId}`).setLabel('Not listed? Type their name').setStyle(ButtonStyle.Secondary)));
  const msg = await ch.send({
    content: `❓ **Who is <@${memberId}>?** They joined Discord but aren't matched to anyone on fibersales.co yet. Pick them (or type their name) and they're set up: name, access, market channel.`,
    components: rows,
    allowedMentions: { parse: [] },
  });
  const st = joinMatch.load(); st.messages = st.messages || {}; st.messages[memberId] = `${ch.id}:${msg.id}`; joinMatch.save(st);
  return true;
}

/** After a match: turn the #management prompt into the answer, wherever the match came from. */
async function closeWhoIs(guild, memberId, text, { onlyIfOpen = false } = {}) {
  const ref = String((joinMatch.load().messages || {})[memberId] || '');
  // "channelId:messageId" since #pulse-log; a bare id is an older prompt in #management.
  const [chId, id] = ref.includes(':') ? ref.split(':') : [null, ref];
  const ch = chId ? guild.channels.cache.get(chId) : guild.channels.cache.find((c) => c.name === MANAGEMENT_CHANNEL && c.isTextBased?.());
  const msg = id && ch ? await ch.messages.fetch(id).catch(() => null) : null;
  if (msg && !(onlyIfOpen && !msg.content.startsWith('❓'))) await msg.edit({ content: text, components: [], allowedMentions: { parse: [] } }).catch(() => null);
}

const WELCOME_DM = '**Welcome to FiberSales.**\nTap Set My Name and enter your full name. Your channel opens right after.';

/** How long a welcome DM gets to be answered before the #pulse-log prompt (2026-10-16). */
const DM_ANSWER_MS = 24 * 60 * 60 * 1000;

async function runWhoIsPass(guild) {
  const roster = await fetchAccessRoster();
  if (!roster.ok) return;
  const store = joinMatch.load();
  const memberRole = guild.roles.cache.find((r) => r.name === 'Member');
  const linkedIds = new Set((roster.active || []).concat(roster.inactive || []).map((p) => p.discordUserId).filter(Boolean));
  // A prompt stays open after the person is matched another way (personal link, name match): close it
  // so #pulse-log never shows an open "Who is?" for someone already set up (Baylan, Jafet 2026-10-17).
  for (const id of Object.keys(store.messages || {})) {
    if (!linkedIds.has(id) || (store.closed || {})[id]) continue;
    const p = (roster.active || []).concat(roster.inactive || []).find((x) => x.discordUserId === id);
    await closeWhoIs(guild, id, `✅ <@${id}> is **${p?.human || p?.name}**. Matched.`, { onlyIfOpen: true }).catch(() => null);
    const st = joinMatch.load(); st.closed = st.closed || {}; st.closed[id] = new Date().toISOString(); joinMatch.save(st);
  }
  // Access sync just fetched every member; reuse that list (a second full fetch right after gets rate-limited).
  const list = guild.members.cache.size > 1 ? guild.members.cache : await guild.members.fetch();
  const members = [...list.values()].map((m) => ({
    id: m.id, isBot: m.user.bot, joinedAt: m.joinedTimestamp || 0,
    hasMember: Boolean(memberRole && m.roles.cache.has(memberRole.id)),
    protected: m.roles.cache.some((r) => ['Owner', 'Manager', 'Pulse', 'Bot'].includes(r.name)),
  }));
  // Asked before prompts were saved (old pick-list, 2026-10-16) = ask again with the fixed one.
  const asked = Object.fromEntries(Object.entries(store.asked).filter(([id]) => (store.messages || {})[id]));
  for (const m of joinMatch.whoToAsk(members, linkedIds, asked, Date.now())) {
    const st0 = joinMatch.load(); st0.dmed = st0.dmed || {};
    if (!st0.dmed[m.id]) {
      const user = list.get(m.id)?.user;
      const ok = user ? await user.send({
        content: WELCOME_DM,
        components: [setNameRow()],
      }).then(() => true).catch(() => false) : false;
      st0.dmed[m.id] = ok ? new Date().toISOString() : 'failed';
      joinMatch.save(st0);
      if (ok) continue;
    } else if (st0.dmed[m.id] !== 'failed' && Date.now() - Date.parse(st0.dmed[m.id]) < DM_ANSWER_MS) continue;
    // Re-read before saving: askWhoIs just stored the prompt id, and saving the copy loaded above
    // erased it, so every pass re-asked the same person (J_sales13 every 15 min, 2026-10-16).
    if (await askWhoIs(guild, m.id, roster).catch((err) => { console.error(`[whois] ask ${m.id}: ${err?.message || err}`); return false; })) {
      const st = joinMatch.load(); st.asked[m.id] = new Date().toISOString(); joinMatch.save(st);
    }
  }
}
const {
  requiresTfiberProof,
  extractDiscordAttachments,
  hasScreenshotAttachment,
  buildTfiberProofPayload,
  buildTfiberDmPayload,
  formatTfiberProofLine,
  proofIsIn,
  extractTmoOrderId,
  describePendingProof,
  formatTfiberReminderDm,
  formatOpenProofsForAdmin,
  tfiberPlanForSpeed,
} = require('./tfiber-proof');
const { speedFromPlan, speedInText, isUpgrade, parseInstallTime } = require('./deal-details');
const {
  DEFAULT_WINDOW_MS: TFIBER_CHANNEL_PROOF_WINDOW_MS,
  createTfiberProofBuffer,
  messageWithBufferedProof,
} = require('./tfiber-proof-buffer');
// A bare screenshot may prove a "1g" typed earlier this shift with no screenshot yet; never one from an earlier shift.
const TFIBER_PENDING_ADOPT_WINDOW_MS = 6 * 60 * 60 * 1000;
const {
  enrichTfiberProofPayload,
  orderIdsInPost,
} = require('./tfiber-proof-extraction');
const {
  recordTfiberProofAttempt,
  markTfiberProofResolved,
  selectPendingForUser,
  selectRecentTfiberProofLog,
  selectAdoptablePending,
  recentScreenshotDeal,
  confirmScreenshotDealTyped,
  ensureTfiberProofState,
  pendingFromLog,
  collectDueTfiberProofActions,
  listOpenPending,
  listProofRemovedLogs,
  releaseTfiberProofs,
  waiveTfiberProofsForUser,
} = require('./tfiber-proof-store');
const {
  createTimestampedBackup,
  appendActionLog,
  collectStartupHealth,
  formatHealthReport,
  buildAdminStatusSnapshot,
  runStartupMaintenance,
} = require('./ops-safety');
const {
  getTimeZone,
  filterToday,
  filterByWeekId,
  filterWeeklyByCalendarWeek,
  filterByCalendarMonth,
  filterYesterday,
  filterPreviousWeek,
  filterPreviousMonth,
  blitzFromChannelName,
  aggregateUsers,
  primaryBlitz,
  formatSpeedBreakdown,
  currentStreakDays,
  bestDayEver,
  rankUser,
  aggregateTeamWeekly,
  fmtDateInTz,
  getWeekWindow,
} = require('./stats');

const token = process.env.DISCORD_TOKEN;

/** Prevent double replies (messageCreate twice, slash + text, or second bot token). */
const recentLogReplies = new Set();
const logReplyClaims = new Set();

/** Only dedupe the same Discord message/interaction — not repeat speeds (reps catch up in bursts). */
function logReplyKeys({ messageId, interactionId }) {
  const keys = [];
  if (messageId) keys.push(`msg:${messageId}`);
  if (interactionId) keys.push(`int:${interactionId}`);
  return keys;
}

function tryClaimLogReply(keys) {
  if (!keys.length) return true;
  if (keys.some((k) => logReplyClaims.has(k))) return false;
  for (const k of keys) {
    logReplyClaims.add(k);
    setTimeout(() => logReplyClaims.delete(k), 180_000);
  }
  return true;
}

const tfiberChannelProofBuffer = createTfiberProofBuffer();
// Bare screenshot still being read, per rep + chat. A speed typed right behind it waits for the read
// (Danny 12/11, Isaac Greene: a reposted screenshot + "2g" 3 s later logged the same order twice).
const tfiberShotsInFlight = new Map();

function channelNeedsTfiberProofContext(channel, marketIdentity = null, blitzName = null) {
  const identity = marketIdentity || marketIdentityForChannel(channel);
  return requiresTfiberProof({
    speeds: ['1gig'],
    channelId: channel?.id,
    channelName: channel?.name,
    blitzName,
    marketName: identity?.marketName,
    marketId: identity?.marketId,
    marketIsp: identity?.isp,
  });
}

function rememberTfiberChannelScreenshot(message, channel, { onUnclaimed = null } = {}) {
  const attachments = extractDiscordAttachments(message).filter((att) => att.isScreenshot);
  if (!attachments.length) return null;
  return tfiberChannelProofBuffer.remember({
    messageId: message.id,
    userId: message.author.id,
    channelId: channel.id,
    createdTimestamp: message.createdTimestamp,
    content: message.content || '',
    attachments,
  }, { onUnclaimed });
}

/**
 * ✅ on the screenshot itself whenever a typed deal ("1 gig" + screenshot, or a screenshot posted right before the
 * text) got its proof saved. Owner 2026-10-20: 40 of 62 screenshots had only a reply, no ✅, because this path never
 * reacted. Nothing to react to while the proof is not in: needs a screenshot, needs review, or the rep is not linked.
 */
async function reactProofScreenshot(channel, message, proofMessage, result) {
  if (!proofIsIn(result)) return;
  const shotId = proofMessage?.pulseBufferedProofMessageId || (hasScreenshotAttachment(message) ? message.id : null);
  if (!shotId) return;
  const target = shotId === message.id ? message : await channel.messages.fetch(shotId).catch(() => null);
  await target?.react('✅').catch(() => {});
}

function proofMessageForTfiberLog(message, channel) {
  if (hasScreenshotAttachment(message)) return message;
  const selection = tfiberChannelProofBuffer.consume({
    userId: message.author.id,
    channelId: channel.id,
    nowMs: message.createdTimestamp || Date.now(),
    excludeMessageId: message.id,
  });
  if (!selection.entry) return message;
  return messageWithBufferedProof(message, selection.entry);
}
const adminIds = (process.env.ADMIN_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
// Read through the validated config layer, never process.env directly. A null here means
// 'refuse', never 'skip the tier' — skipping is what erased manager access from every market.
const pulseConfig = require('./pulse-config');
const { authorizeMarketCommand, auditLine, assessScopeReadiness } = require('./command-policy');
const marketAssignments = require('./market-assignments');

function isAdmin(userId) {
  return adminIds.includes(userId);
}

function canUseAdminCommands(interaction) {
  if (isAdmin(interaction.user.id)) return true;
  if (interaction.memberPermissions?.has(PermissionsBitField.Flags.Administrator)) return true;
  const mgrRole = pulseConfig.managerRoleId();
  if (mgrRole && interaction.member?.roles?.cache?.has(mgrRole)) return true;
  return false;
}

/**
 * Owner tier — deliberately does NOT accept the manager role.
 *
 * Everything a manager needs day to day (markets, channels, rep assignment) goes through
 * canUseAdminCommands. These two are different in kind: /reset-weekly archives the competition
 * week for EVERY market at once, and the CSV export dumps every rep's full deal history. Owner
 * decision 2026-07-28: managers get the day-to-day commands, not these.
 */
function canUseOwnerCommands(interaction) {
  if (isAdmin(interaction.user.id)) return true;
  if (interaction.memberPermissions?.has(PermissionsBitField.Flags.Administrator)) return true;
  return false;
}

function marketAccessOpts() {
  return { managerRoleId: pulseConfig.managerRoleId() || undefined };
}

function canUseAdminMember(userId, member) {
  if (isAdmin(userId)) return true;
  if (member?.permissions?.has(PermissionsBitField.Flags.Administrator)) return true;
  const mgrRole2 = pulseConfig.managerRoleId();
  if (mgrRole2 && member?.roles?.cache?.has(mgrRole2)) return true;
  return false;
}

async function denyAdmin(interaction) {
  if (interaction.deferred || interaction.replied) return;
  await interaction.reply({ content: 'Permission denied. Administrators only.', ephemeral: true });
}

async function safeDeferEphemeral(interaction) {
  if (interaction.deferred || interaction.replied) return false;
  await interaction.deferReply({ ephemeral: true });
  return true;
}

async function safeAppendActionLog(entry) {
  try {
    await appendActionLog(entry);
  } catch (err) {
    console.error('[Pulse][ActionLogError]', err.message || err);
  }
}

function buildRowsForLogs(logs, allLogsForStreak) {
  const aggs = aggregateUsers(logs);
  return aggs.map((u) => ({
    ...u,
    streakDays: currentStreakDays(allLogsForStreak, u.userId),
    blitz: primaryBlitz(u),
  }));
}

function applyBlitzFilter(rows, blitzFilter) {
  if (!blitzFilter) return rows;
  const q = blitzFilter.toLowerCase();
  return rows.filter((r) => r.blitz.toLowerCase().includes(q));
}

function logsForTimeframe(data, timeframe) {
  const logs = activeDealLogs(data);
  if (timeframe === 'today') return filterToday(logs, getTimeZone());
  if (timeframe === 'weekly') return filterByWeekId(logs, data.metadata.weekId);
  return logs;
}

function activeDealLogs(data) {
  return (data.logs || [])
    .filter((l) => l && !l.removed && !l.removedAt && !l.deletedAt && !l.voidedAt)
    .map((l) => ({ ...l, speed: l.correctedSpeed || l.speed }))
    .filter((l) => SPEEDS.includes(l.speed));
}

function approvedDealLogs(logs) {
  return logs.filter((l) =>
    isApprovedDealChannel({
      id: l.channelId || '',
      name: l.channelName || l.blitzName || '',
    }),
  );
}

function titleCaseBlitzName(name) {
  const cleaned = String(name || 'Unknown Blitz')
    .replace(/[^\w\s-]/g, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return 'Unknown Blitz';
  return cleaned
    .split(' ')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function currentBlitzName(interaction) {
  return approvedBlitzNameForChannel(interaction.channel) || blitzFromChannelName(interaction.channel?.name);
}

function marketIdentityForChannel(channel) {
  const market = marketForChannel(channel);
  if (market) {
    return {
      marketId: market.marketId,
      marketName: market.marketName,
      isp: market.isp || null,
      assigned: true,
    };
  }
  return {
    marketId: null,
    marketName: 'Unassigned',
    assigned: false,
  };
}

function inferMarketIdentityForLog(log) {
  return inferMarketForLog(log);
}

function logsForCurrentMarketChannel(logs, channel) {
  const market = marketForChannel(channel);
  if (market) {
    return logs.filter((log) => inferMarketIdentityForLog(log).marketId === market.marketId);
  }
  const blitzName = approvedBlitzNameForChannel(channel) || blitzFromChannelName(channel?.name);
  return logs.filter((log) => {
    if (log.channelId && channel?.id && log.channelId === channel.id) return true;
    return titleCaseBlitzName(log.blitzName || log.channelName) === titleCaseBlitzName(blitzName);
  });
}

function logsForCurrentMarket(logs, interaction) {
  return logsForCurrentMarketChannel(logs, interaction.channel);
}

function aggregateMarkets(logs) {
  const byMarket = new Map();
  for (const log of logs) {
    const market = inferMarketIdentityForLog(log);
    const key = market.marketId || 'unassigned';
    if (!byMarket.has(key)) {
      byMarket.set(key, {
        marketId: market.marketId,
        marketName: market.marketName,
        total: 0,
      });
    }
    byMarket.get(key).total += 1;
  }
  return [...byMarket.values()].sort((a, b) => b.total - a.total || a.marketName.localeCompare(b.marketName));
}

function isPhase3ApprovedChannel(interaction) {
  return isApprovedDealChannel(interaction.channel);
}

/** Slash command outside a crew chat (Danny 12/11): one or two short lines, privately. kind 'board' or 'log'. */
async function replyOutsideBlitz(interaction, kind = 'board') {
  // A slash command must be answered within 3 seconds: no crew chat in time = the first sentence only.
  const chatId = await Promise.race([yourCrewChatId(interaction.user.id), new Promise((resolve) => setTimeout(resolve, 1500, null))]);
  await interaction.reply({ content: boards.wrongChannelReply(kind, chatId), ephemeral: true });
}

const wrongChannelReplies = new Map(); // typed words: one wrong channel reply per person per 10 minutes

/** One person's records from the roster: their Discord ids, their newest card, and whether they manage. */
function crewPersonOf(active, userId) {
  const mine = (active || []).filter((r) => r.discordUserId && String(r.discordUserId) === String(userId));
  if (!mine.length) return null;
  const humans = new Set(mine.map((r) => r.human).filter(Boolean));
  const rows = (active || []).filter((r) => mine.includes(r) || (r.human && humans.has(r.human)));
  return { ids: [...new Set(rows.map((r) => r.discordUserId).filter(Boolean).map(String))], crew: rows.find((r) => r.blitz)?.blitz || null, manager: rows.some((r) => r.kind === 'manager') };
}

/** The person's crew chat id (their one crew, boards.crewFor), or null when Pulse does not know their crew. */
async function yourCrewChatId(userId) {
  const roster = await fetchAccessRoster().catch(() => null);
  if (!roster?.ok) return null;
  const person = crewPersonOf(roster.active, userId);
  if (!person) return null;
  const data = await readLeaderboard().catch(() => null);
  const crew = boards.crewFor(person, crewOpts(roster, data ? approvedDealLogs(activeDealLogs(data)) : []));
  return crew ? crewChatId(crew, roster.blitzes) : null;
}

const isBoardsTestChannel = (channel) => Boolean(channel?.id) && channel.id === boards.boardsTestChannelId();

/** The blitz card a chat follows: its saved boardCardId, else the card with the chat's market name. */
function cardForChat(channel, cards) {
  const market = marketForChannel(channel);
  if (!market) return null;
  return (cards || []).find((c) => market.boardCardId && String(c.id) === String(market.boardCardId))
    || (cards || []).find((c) => c.name === market.marketName) || null;
}

/** Master (Danny 12/11): in a crew chat it shows that chat's own org, whoever types it. In the boards test channel it
 *  keeps the viewer's own scope. */
async function scopeLogsForMasterChat(logs, channel, viewer = {}) {
  if (isBoardsTestChannel(channel)) return scopeLogsForViewer(logs, viewer.id, viewer.member);
  const roster = await fetchAccessRoster().catch(() => null);
  if (!roster?.ok) return [];
  const groups = boards.boardGroups();
  const scope = boardScope.chatScope(cardForChat(channel, roster.blitzes), boardScope.boardsById(roster), (b) => boards.groupOfBoard(b, groups)?.key || b);
  return logs.filter(scope);
}

function logChannelRejectionDiagnostics(source, channel, actorId) {
  const diag = channelApprovalDiagnostics(channel);
  console.warn(
    '[Pulse][ChannelRejected]',
    JSON.stringify({
      source,
      actorId,
      channelId: diag.channelId,
      channelName: diag.channelName,
      idApproved: diag.idApproved,
      idDisabled: diag.idDisabled,
      matchedByName: diag.matchedByName,
      nameSubstringFallbackEnabled: diag.nameSubstringFallbackEnabled,
      matchedNameSubstrings: diag.matchedNameSubstrings,
      approvedChannels: diag.approvedChannels,
      envControls: diag.envControls,
      controlFiles: {
        dataPath: DATA_PATH,
        approvedChannelsPath: APPROVED_CHANNELS_PATH,
      },
    }),
  );
}

async function backupAndLogAction({
  action,
  actorId,
  actorName,
  targetFilePath,
  details = {},
}) {
  let backup = {
    ok: false,
    reason: 'backup_not_attempted',
    sourcePath: targetFilePath,
    backupPath: null,
  };
  try {
    backup = await createTimestampedBackup(targetFilePath, action);
  } catch (err) {
    backup = {
      ok: false,
      reason: 'backup_error',
      sourcePath: targetFilePath,
      backupPath: null,
    };
    console.error(`[Pulse][BackupError] ${action}:`, err.message || err);
  }
  await safeAppendActionLog({
    action,
    actorId,
    actorName: actorName || 'Unknown',
    backup: backup.ok ? backup.backupPath : null,
    backupStatus: backup.ok ? 'created' : backup.reason,
    details,
  });
  if (!backup.ok) {
    console.warn(`[Pulse][BackupWarning] ${action} backup skipped: ${backup.reason}`);
  }
  return backup;
}

function logMatchesCurrentBlitz(log, interaction) {
  const channel = interaction.channel;
  const blitzName = currentBlitzName(interaction);
  if (log.channelId && channel?.id && log.channelId === channel.id) return true;
  return titleCaseBlitzName(log.blitzName || log.channelName) === titleCaseBlitzName(blitzName);
}

function filterPhase3Timeframe(logs, timeframe, data) {
  if (timeframe === 'daily') return filterToday(logs, getTimeZone());
  if (timeframe === 'yesterday') return filterYesterday(logs, getTimeZone());
  if (timeframe === 'weekly') return filterWeeklyByCalendarWeek(logs, getTimeZone());
  if (timeframe === 'lastweek') return filterPreviousWeek(logs, getTimeZone());
  if (timeframe === 'monthly') return filterByCalendarMonth(logs, getTimeZone());
  if (timeframe === 'lastmonth') return filterPreviousMonth(logs, getTimeZone());
  return logs;
}

const LEADERBOARD_PERIOD_LABELS = {
  daily: 'Today',
  yesterday: 'Yesterday',
  weekly: 'This Week',
  lastweek: 'Last Week',
  monthly: 'This Month',
  lastmonth: 'Last Month',
  alltime: 'All-Time',
};

function phase3PeriodLabel(timeframe) {
  return LEADERBOARD_PERIOD_LABELS[timeframe] || 'All-Time';
}

function speedCountsForLogs(logs) {
  const speeds = {};
  for (const log of logs) {
    speeds[log.speed] = (speeds[log.speed] || 0) + 1;
  }
  return speeds;
}

function phase3Rows(logs) {
  const byUser = new Map();

  for (const log of logs) {
    if (!byUser.has(log.userId)) {
      byUser.set(log.userId, {
        userId: log.userId,
        displayName: log.displayName || log.username || 'Unknown Rep',
        username: log.username || '',
        total: 0,
        firstLoggedAt: log.timestamp || '',
        speeds: {},
        blitzCounts: {},
        marketCounts: {},
      });
    }

    const row = byUser.get(log.userId);
    row.total += 1;
    row.speeds[log.speed] = (row.speeds[log.speed] || 0) + 1;
    if (!row.firstLoggedAt || String(log.timestamp || '').localeCompare(String(row.firstLoggedAt)) < 0) {
      row.firstLoggedAt = log.timestamp || row.firstLoggedAt;
    }

    const blitzName = titleCaseBlitzName(log.blitzName || log.channelName);
    row.blitzCounts[blitzName] = (row.blitzCounts[blitzName] || 0) + 1;
    const marketName = inferMarketIdentityForLog(log).marketName || 'Unassigned';
    row.marketCounts[marketName] = (row.marketCounts[marketName] || 0) + 1;
    row.market = Object.entries(row.marketCounts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] || marketName;
    if (marketName !== 'Unassigned' && String(log.timestamp || '').localeCompare(String(row.latestAt || '')) >= 0) { row.latestAt = log.timestamp || ''; row.latestMarket = marketName; }
    row.displayName = log.displayName || row.displayName;
    row.username = log.username || row.username;
  }

  return [...byUser.values()].sort(
    (a, b) =>
      b.total - a.total ||
      String(a.firstLoggedAt || '').localeCompare(String(b.firstLoggedAt || '')) ||
      String(a.displayName || '').localeCompare(String(b.displayName || ''), undefined, { sensitivity: 'base' }),
  );
}

/** Sales boards leave Danny off, the same rule as the door boards (boardsExclude): Owner role or the owner's name. */
function withoutOwner(rows, guild) {
  if (!guild) return rows;
  const skip = boardsExclude(guild);
  return rows.filter((r) => !skip({ discordUserId: r.userId, name: r.displayName || r.username || '' }));
}

/** Map a deal log to its blitz card name (Danny 12/11): channel id, then its market, then the market's boardCardId,
 *  then that card's name in roster.blitzes. Never by market id (Michigan's id trap). */
function cardOfLogFor(cards) {
  const byChannel = new Map();
  for (const m of listMarkets()) {
    const card = m.boardCardId ? (cards || []).find((c) => String(c.id) === String(m.boardCardId)) : null;
    if (card) for (const id of m.channelIds || []) byChannel.set(String(id), card.name);
  }
  return (log) => byChannel.get(String(log?.channelId || '')) || null;
}

/** boards.crewFor / withCrews options. logs: every active, approved deal log; a sale waiting on proof counts too. */
const crewOpts = (roster, logs) => ({ cards: roster.blitzes || [], logs, cardOfLog: cardOfLogFor(roster.blitzes), now: Date.now() });

/** Each person shows their one crew (Danny 12/11, boards.crewFor), the same town as every other board and #wins.
 *  Someone the roster has no crew for keeps the chat of their latest sale. allLogs: every active approved log. */
function withBlitzTowns(rows, roster, allLogs) {
  const crewOf = new Map();
  if (roster?.ok) {
    for (const p of boards.withCrews(boards.buildPeople(roster.active), crewOpts(roster, allLogs))) {
      for (const id of p.ids) if (p.crew) crewOf.set(String(id), p.crew);
    }
  }
  return rows.map((row) => { const town = crewOf.get(String(row.userId)) || row.latestMarket; return town ? { ...row, market: town } : row; });
}

function withCompetitionRanks(rows) {
  let previousTotal = null;
  let previousRank = 0;
  return rows.map((row, idx) => {
    const rank = row.total === previousTotal ? previousRank : idx + 1;
    previousTotal = row.total;
    previousRank = rank;
    return { ...row, rank };
  });
}

function competitionRankForUser(rows, userId) {
  return withCompetitionRanks(rows).find((row) => row.userId === userId)?.rank || null;
}

async function handlePhase3Leaderboard(interaction, { timeframe, label }) {
  if (!isPhase3ApprovedChannel(interaction)) {
    logChannelRejectionDiagnostics(`/${interaction.commandName}`, interaction.channel, interaction.user.id);
    await replyOutsideBlitz(interaction);
    return;
  }

  await interaction.deferReply();
  const data = await readLeaderboard();
  const allLogs = approvedDealLogs(activeDealLogs(data));
  const scopedLogs = logsForCurrentMarket(allLogs, interaction);
  const logs = filterPhase3Timeframe(scopedLogs, timeframe, data);
  const market = marketForChannel(interaction.channel);
  const heading = market?.marketName || titleCaseBlitzName(currentBlitzName(interaction));
  const tz = boardsCrewTz(heading); // picture and text fallback use the crew's own clock
  const showQuarter = timeframe === 'daily';

  const board = { scope: 'market', period: timeframe, rows: withoutOwner(phase3Rows(logs), interaction.guild), total: logs.length, market: heading, tz, quarterLine: showQuarter ? formatQuarterHeader(localHour(new Date(), tz)) : null };
  const png = await fetchBoardCard(salesCardInput(board)).catch(() => null);
  const sent = await interaction.editReply({ content: '', ...salesBoardMessage(formatLeaderboard(board), png, boardFile(timeframe, 'market')) });
  await replaceLiveBoard(interaction.channel, sent, client.user?.id, undefined, boardFile(timeframe, 'market')).catch(() => {});
}

async function handlePhase3Master(interaction, period = 'alltime') {
  if (!isPhase3ApprovedChannel(interaction) && !isBoardsTestChannel(interaction.channel)) {
    logChannelRejectionDiagnostics(`/${interaction.commandName}`, interaction.channel, interaction.user.id);
    await replyOutsideBlitz(interaction);
    return;
  }

  const periodMap = {
    week: 'weekly', weekly: 'weekly',
    month: 'monthly', monthly: 'monthly',
    'last-week': 'lastweek', lastweek: 'lastweek',
    'last-month': 'lastmonth', lastmonth: 'lastmonth',
    daily: 'daily', today: 'daily',
    yesterday: 'yesterday',
    alltime: 'alltime',
  };
  const timeframe = periodMap[period] || period || 'alltime';

  await interaction.deferReply();
  const data = await readLeaderboard();
  const allLogs = await scopeLogsForMasterChat(approvedDealLogs(activeDealLogs(data)), interaction.channel, { id: interaction.user.id, member: interaction.member });
  const logs = filterPhase3Timeframe(allLogs, timeframe, data);
  const hour = localHour(new Date(), getTimeZone());
  const showQuarter = timeframe === 'daily';

  const roster = await fetchAccessRoster().catch(() => null);
  const board = { scope: 'master', period: timeframe, rows: withBlitzTowns(withoutOwner(phase3Rows(logs), interaction.guild), roster, approvedDealLogs(activeDealLogs(data))), total: logs.length };
  const png = await fetchBoardCard(salesCardInput(board)).catch(() => null);
  const sent = await interaction.editReply({ content: '', ...salesBoardMessage(formatLeaderboard(board), png, boardFile(timeframe, 'master')) });
  // Latest live board only (Danny 2026-12-09): the new today board replaces Pulse's previous one in this chat.
  await replaceLiveBoard(interaction.channel, sent, client.user?.id, undefined, boardFile(timeframe, 'master')).catch(() => {});
}

async function handleQuarter(interaction) {
  await interaction.deferReply();
  const hour = localHour(new Date(), getTimeZone());
  await interaction.editReply({
    content: '',
    embeds: [asCard(formatQuarterStatus(hour))],
  });
}

function buildMarketsBoardContent(data, scope = null) {
  const all = approvedDealLogs(activeDealLogs(data));
  const logs = scope ? all.filter(scope) : all;
  const today = filterToday(logs, getTimeZone());
  const week = filterByWeekId(logs, data.metadata.weekId);
  const todayRows = aggregateMarkets(today);
  const weekRows = aggregateMarkets(week);
  const weekMap = new Map(weekRows.map((r) => [r.marketId || `name:${r.marketName}`, r]));
  const todayMap = new Map(todayRows.map((r) => [r.marketId || `name:${r.marketName}`, r]));
  const keys = new Set([...weekMap.keys(), ...todayMap.keys()]);
  const rows = [...keys]
    .map((k) => {
      const w = weekMap.get(k);
      const t = todayMap.get(k);
      return {
        marketName: w?.marketName || t?.marketName || 'Unassigned',
        week: w?.total || 0,
        today: t?.total || 0,
      };
    })
    .sort((a, b) => b.week - a.week || b.today - a.today || a.marketName.localeCompare(b.marketName));

  const lines = ['🏆 **Markets · This Week**', ''];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    lines.push(`${i + 1}. ${r.marketName} · ${r.week} this week · ${r.today} today`);
  }
  if (!rows.length) lines.push('No deals logged this week yet.');
  lines.push('', `**${week.length} deals** this week · ${today.length} today${scope ? '' : ' · all markets'}`);
  return lines.join('\n'); // keep the blank lines: a line right under a list folds into it
}

function buildMyDealsContent(channel, userId, data, displayName) {
  const allLogs = approvedDealLogs(activeDealLogs(data));
  const userLogs = allLogs.filter((log) => log.userId === userId);
  const marketLogs = logsForCurrentMarketChannel(allLogs, channel);
  const userMarketLogs = marketLogs.filter((log) => log.userId === userId);
  const todayUserLogs = filterPhase3Timeframe(userLogs, 'daily', data);
  const weekUserLogs = filterPhase3Timeframe(userLogs, 'weekly', data);
  const marketRank = competitionRankForUser(phase3Rows(marketLogs), userId);
  const overallRank = competitionRankForUser(phase3Rows(allLogs), userId);
  const market = marketForChannel(channel);
  const marketName = market?.marketName || titleCaseBlitzName(approvedBlitzNameForChannel(channel) || blitzFromChannelName(channel?.name));
  const speedMix = formatPhase3SpeedBreakdown(speedCountsForLogs(userMarketLogs));

  return compactJoin([
    `**Your deals${displayName ? ` · ${realName(userId, displayName)}` : ''}**`,
    `Today ${todayUserLogs.length} · Week ${weekUserLogs.length} · ${marketName} ${userMarketLogs.length} · All time ${userLogs.length}`,
    speedMix === '-' ? null : `Mix: ${speedMix}`,
    marketRank
      ? `Rank: #${marketRank} in ${marketName}${overallRank ? ` · #${overallRank} overall` : ''}`
      : `No rank in ${marketName} yet. Log a deal to get on the board.`,
  ]);
}

async function buildTextLeaderboardContent(channel, intent, data, viewer = {}) {
  if (intent.cmd === 'master') {
    const period = intent.period || 'alltime';
    const timeframe = period === 'week' ? 'weekly' : period;
    const allLogs = await scopeLogsForMasterChat(approvedDealLogs(activeDealLogs(data)), channel, viewer);
    const logs = filterPhase3Timeframe(allLogs, timeframe, data);
    const roster = await fetchAccessRoster().catch(() => null);
    const board = { scope: 'master', period: timeframe, rows: withBlitzTowns(withoutOwner(phase3Rows(logs), channel?.guild), roster, approvedDealLogs(activeDealLogs(data))), total: logs.length };
    return { text: formatLeaderboard(board), card: salesCardInput(board), file: boardFile(timeframe, 'master') };
  }

  if (intent.cmd === 'blitz') {
    const timeframe = intent.timeframe || 'daily';
    const allLogs = approvedDealLogs(activeDealLogs(data));
    const dealCh = resolveDealChannel(channel) || channel;
    const scopedLogs = logsForCurrentMarketChannel(allLogs, dealCh);
    const logs = filterPhase3Timeframe(scopedLogs, timeframe, data);
    const market = marketForChannel(dealCh);
    const heading =
      market?.marketName ||
      titleCaseBlitzName(approvedBlitzNameForChannel(dealCh) || blitzFromChannelName(dealCh?.name));
    const tz = boardsCrewTz(heading);
    const board = { scope: 'market', period: timeframe, rows: withoutOwner(phase3Rows(logs), channel?.guild), total: logs.length, market: heading, tz,
      quarterLine: timeframe === 'daily' ? formatQuarterHeader(localHour(new Date(), tz)) : null };
    return { text: formatLeaderboard(board), card: salesCardInput(board), file: boardFile(timeframe, 'market') };
  }

  return null;
}

async function resolveDealChannelForMessage(message) {
  let ch = message.channel;
  if (!ch) return null;
  if (ch.partial) {
    ch = await ch.fetch().catch(() => ch);
  }
  if (typeof ch.isThread === 'function' && ch.isThread()) {
    if (ch.parent) return ch.parent;
    if (ch.parentId && message.guild) {
      const cached = message.guild.channels.cache.get(ch.parentId);
      if (cached) return cached;
      const fetched = await message.guild.channels.fetch(ch.parentId).catch(() => null);
      if (fetched) return fetched;
    }
  }
  return resolveDealChannel(ch) || ch;
}

function messageChannelIsDealApproved(message, dealChannel) {
  const reg = ensureDealChannelRegistered(dealChannel || message.channel, message.author.id);
  if (reg.ok) return true;
  if (isApprovedDealChannel(dealChannel || message.channel)) return true;
  if (isApprovedDealChannelId(message.channel?.id)) return true;
  if (isApprovedDealChannelId(message.channel?.parentId)) return true;
  if (isApprovedDealChannelId(dealChannel?.id)) return true;
  return false;
}

/** Plain-text twins of /mydeals, /remove-last, /markets and /quarter. */
async function handleTextCommand(message, intent) {
  const reply = (content) => message.reply({ content, allowedMentions: { parse: [] } }).catch(() => {});
  const replyCard = (text) => message.reply({ embeds: [asCard(text)], allowedMentions: { parse: [] } }).catch(() => {});
  try {
    if (intent.cmd === 'mydeals') {
      const data = await readLeaderboard();
      return replyCard(buildMyDealsContent(message.channel, message.author.id, data, message.member?.displayName || message.author.username));
    }
    if (intent.cmd === 'markets') {
      const data = await readLeaderboard();
      return replyCard(buildMarketsBoardContent(data, await boardScope.viewerScope(message.author.id, isOwnerViewer(message.author.id, message.member))));
    }
    if (intent.cmd === 'quarter') {
      return replyCard(formatQuarterStatus(localHour(new Date(), getTimeZone())));
    }
    if (intent.cmd === 'undo') {
      const removed = await removeLastDealForUser(
        message.author.id,
        message.member?.displayName || message.author.username,
        'text:undo',
      );
      if (!removed) return reply('Nothing to undo.');
      await safeAppendActionLog({
        action: 'remove-last.completed',
        actorId: message.author.id,
        actorName: message.member?.displayName || message.author.username,
        details: { removedLogId: removed.id, removedSpeed: removed.correctedSpeed || removed.speed, removedTimestamp: removed.timestamp, channelId: removed.channelId || null, via: 'text' },
      });
      return reply(`Removed your last deal, ${SPEED_DISPLAY[removed.correctedSpeed || removed.speed] || removed.speed}.`);
    }
  } catch (err) {
    console.error('[Pulse] Text command failed:', err.message || err);
    return reply('That did not work. Try again in a moment.');
  }
  return undefined;
}

async function handleTextLeaderboard(message, intent) {
  const started = Date.now();
  const resolvedCmd =
    intent.cmd === 'master' ? `master_${intent.period || 'alltime'}` : intent.timeframe || 'daily';
  const dealChannel = await resolveDealChannelForMessage(message);
  // Master too works only in crew chats, plus the boards test channel (Danny 12/11).
  const allowed = (intent.cmd === 'master' && isBoardsTestChannel(dealChannel || message.channel)) || messageChannelIsDealApproved(message, dealChannel);
  if (!allowed) {
    const mapped = marketForChannel(dealChannel || message.channel);
    console.warn(
      '[Pulse] Text leaderboard rejected',
      JSON.stringify({
        channelId: message.channel?.id,
        parentId: message.channel?.parentId,
        dealChannelId: dealChannel?.id,
        channelName: message.channel?.name,
        mappedMarket: mapped?.marketId || null,
      }),
    );
    if (missedReplyDue(wrongChannelReplies, message.author.id)) {
      await message.reply({ content: boards.wrongChannelReply('board', await yourCrewChatId(message.author.id)), allowedMentions: { parse: [] } }).catch(() => {});
    }
    return;
  }

  try {
    const data = await readLeaderboard();
    const built = await buildTextLeaderboardContent(dealChannel || message.channel, intent, data, { id: message.author.id, member: message.member });
    if (!built) return;
    const content = built.text;
    message.channel.sendTyping?.().catch(() => {}); // the picture takes a second or two to draw
    const png = await fetchBoardCard(built.card).catch(() => null); // null after 5 s or on any error: text card instead
    const sent = await message.channel.send({ ...salesBoardMessage(content, png, built.file), allowedMentions: { parse: [] } }).catch((err) => {
      console.error('[Pulse] Text leaderboard send failed:', err.stack || err.message || err);
      return null;
    });
    if (!sent) return;
    await message.delete().catch(() => {});
    await replaceLiveBoard(message.channel, sent, client.user?.id, undefined, built.file).catch(() => {}); // newest board of each kind only
    const rows = content.split('\n').filter((line) => /^\**\d+ /.test(line)).length;
    const totalMatch = content.match(/^(\d+) sales? from/m);
    const market = intent.cmd === 'master' ? '__master__' : marketForChannel(dealChannel || message.channel)?.marketName || '__unmapped__';
    console.info(
      `[leaderboard] cmd=${resolvedCmd} market=${market} user=${message.author.username} channel=${message.channel?.id} ms=${Date.now() - started} rows=${rows} total=${totalMatch ? totalMatch[1] : 0}`,
    );
  } catch (err) {
    console.error(
      `[leaderboard] cmd=${resolvedCmd} market=${intent.cmd === 'master' ? '__master__' : '__unknown__'} user=${message.author.username} channel=${message.channel?.id} ms=${Date.now() - started} rows=0 total=0`,
      err.stack || err.message || err,
    );
    await message.channel.send({ content: "Couldn't load that leaderboard. Try again in a moment." }).catch(() => {});
  }
}

async function handlePhase3MyDeals(interaction) {
  if (!isPhase3ApprovedChannel(interaction)) {
    logChannelRejectionDiagnostics(`/${interaction.commandName}`, interaction.channel, interaction.user.id);
    await replyOutsideBlitz(interaction);
    return;
  }

  await interaction.deferReply({ ephemeral: true });
  const data = await readLeaderboard();
  const displayName = interaction.member?.displayName || interaction.user.globalName || interaction.user.username;
  await interaction.editReply({
    content: '',
    embeds: [asCard(buildMyDealsContent(interaction.channel, interaction.user.id, data, displayName))],
  });
}

function optSlashString(interaction, name, maxLen) {
  const raw = interaction.options.getString(name);
  if (!raw) return null;
  const t = raw.trim();
  if (!t) return null;
  return t.slice(0, maxLen);
}

function buildLogConfirmationCtx({
  userId,
  displayName,
  blitzName,
  speeds,
  dataAfter,
  dataBefore,
  tz,
  hasCustomerOnFile,
}) {
  const todayAfter = filterToday(activeDealLogs(dataAfter), tz);
  const todayBefore = filterToday(activeDealLogs(dataBefore), tz);
  const dealsTodayAfter = todayAfter.filter((l) => l.userId === userId).length;
  const dealsTodayBefore = todayBefore.filter((l) => l.userId === userId).length;
  const rowsTodayAfter = buildRowsForLogs(todayAfter, dataAfter.logs);
  const rowsTodayBefore = buildRowsForLogs(todayBefore, dataBefore.logs);
  return {
    displayName,
    blitzName,
    speeds,
    userId,
    dealsTodayAfter,
    dealsTodayBefore,
    rankTodayAfter: rankUser(rowsTodayAfter, userId),
    rankTodayBefore: rankUser(rowsTodayBefore, userId),
    rowsTodayBefore,
    rowsTodayAfter,
    hasCustomerOnFile: !!hasCustomerOnFile,
  };
}

function mostRecentUserLog(data, userId) {
  const logs = activeDealLogs(data).filter((l) => l.userId === userId);
  if (!logs.length) return null;
  return logs.reduce((latest, current) =>
    String(current.timestamp || '').localeCompare(String(latest.timestamp || '')) > 0 ? current : latest,
  );
}

function selectPrimaryDealLine({ ctx, dataBefore, dataAfter, now, tz }) {
  try {
    const game = ensureGamificationState(dataAfter);
    const recentLineIds = game.recentLineIds || [];
    const userId = ctx.userId;
    const displayName = ctx.displayName;
    const dealAllBefore = activeDealLogs(dataBefore).filter((l) => l.userId === userId).length;
    const dealAllAfter = activeDealLogs(dataAfter).filter((l) => l.userId === userId).length;
    const bestBefore = bestDayEver(activeDealLogs(dataBefore), userId);
    const movement = deriveLeaderboardMovement({
      beforeRows: ctx.rowsTodayBefore || [],
      afterRows: ctx.rowsTodayAfter || [],
      userId,
    });
    const lastBefore = mostRecentUserLog(dataBefore, userId);
    const quietMs = GAMIFICATION_CONFIG.quietHoursForComeback * 60 * 60 * 1000;
    const comeback =
      lastBefore && Number.isFinite(Date.parse(lastBefore.timestamp))
        ? now.getTime() - Date.parse(lastBefore.timestamp) >= quietMs
        : false;
    const hour = localHour(now, tz);

    const eventOrder = [];
    // Every count from 2 to 10 (plus 15, 20) has a line. No "Took #1" (Danny 12/12).
    const COUNT_EVENTS = { 2: 'second_today', 3: 'hat_trick', 4: 'day_4', 5: 'five_day', 6: 'day_6', 7: 'day_7', 8: 'day_8', 9: 'day_9', 10: 'ten_day', 15: 'day_15', 20: 'day_20' };
    if (dealAllBefore === 0 && dealAllAfter > 0) eventOrder.push('first_ever');
    if (ctx.dealsTodayBefore === 0 && ctx.dealsTodayAfter > 0) eventOrder.push('first_today');
    if (COUNT_EVENTS[ctx.dealsTodayAfter]) eventOrder.push(COUNT_EVENTS[ctx.dealsTodayAfter]);
    if (ctx.dealsTodayAfter > bestBefore) eventOrder.push('personal_best');
    if (comeback) eventOrder.push('comeback');
    if (movement.enteredTop3) eventOrder.push('entered_top3');
    if (movement.passedRepName) eventOrder.push('passed_rep');
    if (movement.oneAwayFromFirst) eventOrder.push('one_away_first');
    if (hour >= GAMIFICATION_CONFIG.lateHourCutoff) eventOrder.push('late_night');
    if (hour <= GAMIFICATION_CONFIG.earlyHourCutoff) eventOrder.push('early_morning');
    eventOrder.push(getSalesQuarter(hour));
    eventOrder.push('fallback');

    for (const event of eventOrder) {
      const picked = selectHypeLine({
        event,
        recentLineIds,
        values: {
          rep: displayName,
          otherRep: movement.passedRepName || '',
          newRank: movement.movedUpTo || '',
          count: ctx.dealsTodayAfter,
          team: ctx.blitzName,
        },
      });
      if (picked?.text) return { ...picked, event };
    }
  } catch (err) {
    console.error('Primary hype selection failed:', err.message || err);
  }
  return null;
}

const REP_DAILY_MILESTONES = GAMIFICATION_CONFIG.dailyRepMilestones;
const REP_WEEKLY_MILESTONES = GAMIFICATION_CONFIG.weeklyRepMilestones;
const REP_ALLTIME_MILESTONES = GAMIFICATION_CONFIG.allTimeRepMilestones;
const TEAM_DAILY_MILESTONES = GAMIFICATION_CONFIG.teamDailyMilestones;
const TEAM_WEEKLY_MILESTONES = GAMIFICATION_CONFIG.teamWeeklyMilestones;

function localHour(date, timeZone) {
  const hour = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    hour12: false,
  }).formatToParts(date).find((p) => p.type === 'hour')?.value;
  return Number(hour);
}

function logDate(log) {
  return log.date || log.timestamp?.slice(0, 10);
}

function logMatchesBlitzContext(log, { channelId, blitzName }) {
  if (log.channelId && channelId && log.channelId === channelId) return true;
  return titleCaseBlitzName(log.blitzName || log.channelName) === titleCaseBlitzName(blitzName);
}

function dailyBlitzLogs(data, date, blitzCtx) {
  return activeDealLogs(data).filter((log) => logDate(log) === date && logMatchesBlitzContext(log, blitzCtx));
}

function dailyUserCount(data, date, userId) {
  return activeDealLogs(data).filter((log) => logDate(log) === date && log.userId === userId).length;
}

function milestoneKey(date, scope, id, count) {
  return `${date}:${scope}:${id}:${count}`;
}

function leadStatus(rows, userId) {
  const userRow = rows.find((row) => row.userId === userId);
  const userTotal = userRow?.total || 0;
  const topTotal = rows[0]?.total || 0;
  const leaders = rows.filter((row) => row.total === topTotal && topTotal > 0);
  return {
    userTotal,
    topTotal,
    isSoleLeader: leaders.length === 1 && leaders[0]?.userId === userId,
    isTiedLeader: leaders.length > 1 && leaders.some((row) => row.userId === userId),
  };
}

function weeklyUserCount(data, userId, weekId) {
  return activeDealLogs(data).filter((log) => log.userId === userId && log.weekId === weekId).length;
}

function allTimeUserCount(data, userId) {
  return activeDealLogs(data).filter((log) => log.userId === userId).length;
}

function weeklyTeamCount(data, blitzCtx, weekId) {
  return activeDealLogs(data).filter((log) => log.weekId === weekId && logMatchesBlitzContext(log, blitzCtx)).length;
}

function rememberLine(game, picked) {
  if (picked?.id) rememberLineId(game, picked.id);
}

function pickEventLine(game, event, values) {
  const picked = selectHypeLine({
    event,
    values,
    recentLineIds: game.recentLineIds || [],
  });
  if (!picked) return null;
  rememberLine(game, picked);
  return picked.text;
}

function eventFromMilestoneCount(count) {
  if (count >= 10) return 'ten_day';
  if (count >= 5) return 'five_day';
  if (count >= 3) return 'hat_trick';
  if (count === 2) return 'second_today';
  return 'first_today';
}

async function buildPhase4Messages({
  dataBefore,
  dataAfter,
  userId,
  displayName,
  blitzName,
  channelId,
  speeds,
  now,
  tz,
  primaryLineId = null,
  primaryEvent = null,
  suppressPersonalHype = false,
  confirmationHype = null,
}) {
  const date = fmtDateInTz(now, tz);
  const blitz = titleCaseBlitzName(blitzName);
  const blitzCtx = { channelId, blitzName };
  const messages = new Set();
  const nowHour = localHour(now, tz);
  const weekId = dataAfter.metadata.weekId;
  const skipPersonal = suppressPersonalHype || !!primaryLineId || !!confirmationHype;
  const skipEvent = (event) => skipPersonal && (event === primaryEvent || PERSONAL_EVENTS.has(event));

  const userBefore = dailyUserCount(dataBefore, date, userId);
  const userAfter = dailyUserCount(dataAfter, date, userId);
  const userWeekBefore = weeklyUserCount(dataBefore, userId, weekId);
  const userWeekAfter = weeklyUserCount(dataAfter, userId, weekId);
  const userAllBefore = allTimeUserCount(dataBefore, userId);
  const userAllAfter = allTimeUserCount(dataAfter, userId);
  const teamDailyBefore = dailyBlitzLogs(dataBefore, date, blitzCtx).length;
  const teamDailyAfter = dailyBlitzLogs(dataAfter, date, blitzCtx).length;
  const teamWeekBefore = weeklyTeamCount(dataBefore, blitzCtx, weekId);
  const teamWeekAfter = weeklyTeamCount(dataAfter, blitzCtx, weekId);

  const beforeRows = phase3Rows(dailyBlitzLogs(dataBefore, date, blitzCtx));
  const afterRows = phase3Rows(dailyBlitzLogs(dataAfter, date, blitzCtx));
  const movement = deriveLeaderboardMovement({ beforeRows, afterRows, userId });

  await mutate(async (data) => {
    const game = ensureGamificationState(data);
    if (primaryLineId) rememberLineId(game, primaryLineId);

    for (const count of REP_DAILY_MILESTONES) {
      if (userBefore < count && userAfter >= count) {
        const key = milestoneKey(date, 'rep.daily', userId, count);
        if (!markMilestoneOnce(game.dailyMilestones, key)) continue;
        if (!skipPersonal) {
          const event = count >= 10 ? 'ten_day' : count >= 5 ? 'five_day' : count >= 3 ? 'hat_trick' : count === 2 ? 'second_today' : 'first_today';
          const line = pickEventLine(game, event, { rep: displayName, count });
          if (line) messages.add(line);
        }
      }
    }

    for (const count of REP_WEEKLY_MILESTONES) {
      if (userWeekBefore < count && userWeekAfter >= count) {
        const key = milestoneKey(String(weekId), 'rep.weekly', userId, count);
        if (!markMilestoneOnce(game.weeklyMilestones, key)) continue;
        if (!skipEvent('weekly_milestone')) {
          const line = pickEventLine(game, 'weekly_milestone', { rep: displayName, count });
          if (line) messages.add(line);
        }
      }
    }

    for (const count of REP_ALLTIME_MILESTONES) {
      if (userAllBefore < count && userAllAfter >= count) {
        const key = milestoneKey('all', 'rep.alltime', userId, count);
        if (!markMilestoneOnce(game.allTimeMilestones, key)) continue;
        const event = count === 1 ? 'first_ever' : 'alltime_milestone';
        if (!skipEvent(event)) {
          const line = pickEventLine(game, event, { rep: displayName, count });
          if (line) messages.add(line);
        }
      }
    }

    for (const count of TEAM_DAILY_MILESTONES) {
      if (teamDailyBefore < count && teamDailyAfter >= count) {
        const key = milestoneKey(date, 'team.daily', channelId || blitz, count);
        if (!markMilestoneOnce(game.teamMilestones, key)) continue;
        const line = pickEventLine(game, count >= 50 ? 'team_milestone_high' : 'team_milestone', {
          team: blitz,
          count,
        });
        if (line) messages.add(line);
      }
    }

    for (const count of TEAM_WEEKLY_MILESTONES) {
      if (teamWeekBefore < count && teamWeekAfter >= count) {
        const key = milestoneKey(String(weekId), 'team.weekly', channelId || blitz, count);
        if (!markMilestoneOnce(game.teamMilestones, key)) continue;
        const line = pickEventLine(game, 'team_milestone', { team: blitz, count });
        if (line) messages.add(line);
      }
    }

    if (!skipPersonal) {
      if (movement.enteredTop3 && !skipEvent('entered_top3')) {
        messages.add(pickEventLine(game, 'entered_top3', { rep: displayName }) || '');
      } else if (movement.passedRepName && !skipEvent('passed_rep')) {
        messages.add(
          pickEventLine(game, 'passed_rep', { rep: displayName, newRank: movement.movedUpTo }) || '',
        );
      } else if (movement.oneAwayFromFirst && !skipEvent('one_away_first')) {
        messages.add(pickEventLine(game, 'one_away_first', { rep: displayName }) || '');
      }
    }

    if (!skipPersonal) {
      if (nowHour >= GAMIFICATION_CONFIG.lateHourCutoff && !skipEvent('late_night')) {
        messages.add(pickEventLine(game, 'late_night', { rep: displayName }) || '');
      } else if (nowHour <= GAMIFICATION_CONFIG.earlyHourCutoff && !skipEvent('early_morning')) {
        messages.add(pickEventLine(game, 'early_morning', { rep: displayName }) || '');
      }
    }

    return data;
  });

  return [...messages]
    .filter(Boolean)
    .filter((line) => !confirmationHype || !hypeTextsSimilar(line, confirmationHype))
    .slice(0, 1);
}

function buildDealLogConfirmationPayload({ ctx, dataBefore, dataAfter, now, tz }) {
  const movement = deriveLeaderboardMovement({
    beforeRows: ctx.rowsTodayBefore || [],
    afterRows: ctx.rowsTodayAfter || [],
    userId: ctx.userId,
  });
  const primary = selectPrimaryDealLine({ ctx, dataBefore, dataAfter, now, tz });
  const hypeLine = buildDealHypeLine({
    picked: primary,
    displayName: ctx.displayName,
    movement,
  });
  return {
    content: buildPremiumDealConfirmation({ ...ctx, hypeLine, pulseBuild: PULSE_BUILD }),
    primary,
    hypeLine,
  };
}

async function syncTfiberProofForLog({ message, logEntry, speed, blitzName, marketIdentity, now }) {
  if (!logEntry) return null;
  const hasScreenshot = hasScreenshotAttachment(message);
  let payload = buildTfiberProofPayload({
    message,
    logEntry,
    speed,
    blitzName,
    marketIdentity,
    hasScreenshot,
    now,
  });
  if (hasScreenshot) {
    payload = await enrichTfiberProofPayload(payload);
  }
  let result;
  try {
    result = await postTfiberDiscordProof(payload);
  } catch (err) {
    console.error('[Pulse][T-Fiber] OS sync failed:', err.message || err);
    result = { ok: false, status: hasScreenshot ? 'SYNC_FAILED' : 'NEEDS_SCREENSHOT', message: err.message || String(err) };
  }
  await recordTfiberProofAttempt({
    logEntry,
    guildId: message.guild?.id || null,
    channelId: message.channel?.id || null,
    blitzName,
    marketIdentity,
    result,
    now,
  });
  return result;
}

function appendTfiberProofLine(content, result) {
  const line = formatTfiberProofLine(result);
  return line ? `${content}\n${line}` : content;
}

async function submitTfiberProofForPending({ message, pending, hasScreenshot, enrichedPayload = null }) {
  let payload = enrichedPayload || buildTfiberDmPayload({ message, pending, hasScreenshot });
  if (hasScreenshot && !payload.extracted) {
    payload = await enrichTfiberProofPayload(payload);
  }
  let result;
  try {
    result = await postTfiberDiscordProof(payload);
  } catch (err) {
    console.error('[Pulse][T-Fiber] proof sync failed:', err.message || err);
    result = { ok: false, status: 'SYNC_FAILED', message: err.message || String(err) };
  }

  if (result.status === 'ORDER_CREATED' || result.status === 'PROOF_ATTACHED' || result.status === 'IDEMPOTENT_REPLAY') {
    await markTfiberProofResolved({ logId: pending.logId, result });
  } else {
    await recordTfiberProofAttempt({
      logEntry: {
        id: pending.logId,
        // keep the deal post reachable: without this a NEEDS_REVIEW re-record dropped messageId, and the next
        // proof could no longer fix the card in place (2026-10-29)
        sourceMessageId: pending.messageId || null,
        userId: pending.userId,
        displayName: pending.displayName,
        username: pending.username,
        speed: pending.speed,
        timestamp: pending.timestamp,
        channelId: pending.channelId,
        blitzName: pending.blitzName,
        marketId: pending.marketId,
        marketName: pending.marketName,
      },
      guildId: pending.guildId,
      channelId: pending.channelId,
      blitzName: pending.blitzName,
      marketIdentity: { marketId: pending.marketId, marketName: pending.marketName },
      result,
    });
  }

  return result;
}

async function submitStandaloneTfiberProofUpload({ message, channel, hasScreenshot, enrichedPayload = null }) {
  const marketIdentity = marketIdentityForChannel(channel);
  const blitzName = approvedBlitzNameForChannel(channel) || blitzFromChannelName(channel.name);
  const member = message.member ?? (message.guild ? await message.guild.members.fetch(message.author.id).catch(() => null) : null);
  const tmoOrderId = extractTmoOrderId(
    enrichedPayload?.tmoOrderId ||
    enrichedPayload?.extracted?.orderConfirmationNumber ||
    message.content,
  );
  if (!tmoOrderId) return null;

  const payload = {
    idempotencyKey: `tfiber-channel-upload:${message.guild?.id || 'unknown-guild'}:${channel.id}:${message.id}:${message.author.id}`,
    discordGuildId: message.guild?.id || null,
    discordChannelId: channel.id,
    discordMessageId: message.id,
    discordUserId: message.author.id,
    discordNickname: member?.displayName || message.author.globalName || message.author.username,
    tmoOrderId,
    tmoOrderIdSource: enrichedPayload?.tmoOrderIdSource || 'SCREENSHOT_OCR',
    confidence: enrichedPayload?.confidence ?? null,
    hasScreenshot,
    attachments: extractDiscordAttachments(message),
    rawText: message.content || null,
    plan: 'T-Fiber',
    saleDate: message.createdAt?.toISOString?.() || new Date().toISOString(),
    marketId: marketIdentity?.marketId || null,
    marketName: marketIdentity?.marketName || blitzName || null,
    extracted: enrichedPayload?.extracted || null,
    missingFields: enrichedPayload?.missingFields || undefined,
  };

  try {
    return await postTfiberDiscordProof(payload);
  } catch (err) {
    console.error('[Pulse][T-Fiber] standalone proof sync failed:', err.message || err);
    return { ok: false, status: 'SYNC_FAILED', message: err.message || String(err) };
  }
}

/** The rep message a post replies to; a reply to Pulse's deal card resolves to the "1g" that card answers. */
async function repliedRepMessageId(message, channel) {
  if (!message.reference?.messageId) return null;
  const ref = await channel.messages.fetch(message.reference.messageId).catch(() => null);
  if (!ref) return null;
  return ref.author?.id === client.user?.id ? (ref.reference?.messageId || null) : ref.id;
}

async function handleTfiberProofChannelUpload(message, channel) {
  const hasScreenshot = hasScreenshotAttachment(message);
  // No image but a TMO id in the text is a rep answering "what's the order number?" for a
  // screenshot the OS is already holding. Anything else with no image is not proof of anything.
  if (!hasScreenshot && !extractTmoOrderId(message.content)) return false;

  const marketIdentity = marketIdentityForChannel(channel);
  const blitzName = approvedBlitzNameForChannel(channel) || blitzFromChannelName(channel.name);
  let tmoOrderId = extractTmoOrderId(message.content);
  let enrichedPayload = null;
  if (!tmoOrderId) {
    enrichedPayload = await enrichTfiberProofPayload({
      rawText: message.content || null,
      attachments: extractDiscordAttachments(message),
      hasScreenshot,
    });
    tmoOrderId = extractTmoOrderId(enrichedPayload?.tmoOrderId || enrichedPayload?.extracted?.orderConfirmationNumber);
  }
  // ponytail: several deals in one post get a "post them one at a time" answer, not a split. Splitting needs a
  // per-order dedupe key in the bot log and the OS idempotency key (both are per message today).
  if (orderIdsInPost(enrichedPayload?.extracted).length > 1) {
    await message.reply({ content: "That post has more than one order in it. Post each deal's screenshot on its own so every deal counts.", allowedMentions: { parse: [] } }).catch(() => {});
    return true;
  }

  const selection = await selectPendingForUser(message.author.id, { tmoOrderId });
  // Only a TMO match takes the request outright. Otherwise: the deal post this replies to, or the rep's one request from
  // this shift still waiting on its first screenshot (owner 2026-10-29: a 17-hour-old "1g" had been swallowing new deals).
  let pending = selection.reason === 'matched_tmo' ? selection.pending : null;
  if (!pending) {
    const mine = (await listOpenPending().catch(() => [])).filter((item) => item.userId === message.author.id);
    pending = selectAdoptablePending(mine, {
      nowMs: message.createdTimestamp || Date.now(),
      maxAgeMs: TFIBER_PENDING_ADOPT_WINDOW_MS,
      replyToMessageId: await repliedRepMessageId(message, channel),
      channelId: channel.id,
    }).pending;
  }
  if (!pending) {
    const data = await readLeaderboard().catch(() => null);
    const recent = selectRecentTfiberProofLog(data?.logs || [], {
      userId: message.author.id,
      channelId: channel.id,
      messageTimestamp: message.createdTimestamp || Date.now(),
      windowMs: TFIBER_CHANNEL_PROOF_WINDOW_MS,
      guildId: message.guild?.id || null,
      marketIdentity,
      blitzName,
    });
    pending = recent.pending;
  }
  if (!pending) return handleUnclaimedScreenshot({ message, channel, hasScreenshot, tmoOrderId, enrichedPayload });

  const result = await submitTfiberProofForPending({
    message,
    pending,
    hasScreenshot,
    enrichedPayload: enrichedPayload
      ? {
          ...buildTfiberDmPayload({ message, pending, hasScreenshot }),
          tmoOrderId: enrichedPayload.tmoOrderId || tmoOrderId || null,
          tmoOrderIdSource: enrichedPayload.tmoOrderIdSource || (tmoOrderId ? 'SCREENSHOT_OCR' : null),
          confidence: enrichedPayload.confidence ?? null,
          extracted: enrichedPayload.extracted || null,
          missingFields: enrichedPayload.missingFields || undefined,
        }
      : null,
  });
  const proofLine = formatTfiberProofLine(result) || 'Proof received.';
  // Fixed the deal post in place: a ✅ on the screenshot is all the channel needs, once the proof is really in.
  if (await updateDealPostProofLine(pending, proofLine)) {
    if (proofIsIn(result)) await message.react('✅').catch(() => {});
    return true;
  }
  if (proofIsIn(result)) await message.react('✅').catch(() => {});
  await message.reply({ content: proofLine, allowedMentions: { parse: [] } }).catch(() => {});
  return true;
}

/**
 * A screenshot with no open deal waiting for it (owner 2026-10-19, "bulletproof" proof):
 *  - its TMO order already came in from Discord → the rest of that deal (contact, install part):
 *    fill the order, fix the original deal post, ✅ on the screenshot;
 *  - a TMO order Discord has never seen → a NEW deal, logged like typing the speed: the speed is read
 *    off the screenshot, else the rep taps it (1 Gig / 2 Gig / 300 Mbps);
 *  - no TMO id readable → a reply goes onto the deal it answers; a bare screenshot waits 2 minutes for its speed
 *    (Danny 12/11, Isaac Greene #cumming: it had been glued onto his earlier sale 5 s before his "1g"), and only
 *    if no speed claims it does it fill the rest of their latest deal (last 6 hours), or nothing.
 */
async function handleUnclaimedScreenshot({ message, channel, hasScreenshot, tmoOrderId, enrichedPayload }) {
  if (!enrichedPayload && hasScreenshot) {
    enrichedPayload = await enrichTfiberProofPayload({ rawText: message.content || null, attachments: extractDiscordAttachments(message), hasScreenshot, tmoOrderId });
  }
  const fixPost = async (det) => {
    if (det.sourceMessageId) await updateDealPostProofLine({ channelId: det.sourceChannelId || channel.id, messageId: det.sourceMessageId }, formatTfiberProofLine({ status: 'PROOF_ATTACHED', missingFields: det.missingFields }));
    await message.react('✅').catch(() => {});
    return true;
  };
  if (!tmoOrderId) {
    if (!hasScreenshot || !enrichedPayload?.extracted) return false;
    const replyToMessageId = await repliedRepMessageId(message, channel);
    const fill = async () => {
      const det = await postOrderDetails({ discordUserId: message.author.id, currentMessageId: message.id, replyToMessageId, extracted: enrichedPayload.extracted, asOf: message.createdAt?.toISOString?.() });
      return det?.found && det.sourceMessageId ? fixPost(det) : false;
    };
    if (replyToMessageId) return fill();
    // Held: a speed typed in the next 2 minutes takes this screenshot (proofMessageForTfiberLog), else fill() runs.
    // 'held' still lets "smelly 1g" with a screenshot get the missed deal reply, as before.
    return rememberTfiberChannelScreenshot(message, channel, { onUnclaimed: () => fill().catch(() => false) }) ? 'held' : false;
  }
  const result = await submitStandaloneTfiberProofUpload({ message, channel, hasScreenshot, enrichedPayload });
  if (!result) return false;
  const det = result.orderId ? await postOrderDetails({ discordUserId: message.author.id, currentMessageId: message.id, orderId: result.orderId }) : null;
  // 'existing' = this order already has its deal post, so a speed typed right behind it is not a new deal.
  if (det?.found && det.sourceMessageId) return (await fixPost(det)) && 'existing';
  const proofLine = formatTfiberProofLine(det?.found ? { ...result, missingFields: det.missingFields } : result) || 'Proof received.';
  const speed = speedFromPlan(enrichedPayload?.extracted?.planName);
  if (speed) {
    await logSingleDeal({ message, channel, speed, proofLine, proof: { ...result, tmoOrderId } });
    if (result.orderId) await postOrderDetails({ discordUserId: message.author.id, orderId: result.orderId, plan: tfiberPlanForSpeed(speed) });
    return true;
  }
  const answer = { content: `${proofLine}\nWhich speed was it? Tap it to log the deal.`, components: [speedButtons(message.id)], allowedMentions: { parse: [] } };
  const post = await findPulseAnswer(channel, message.id);
  await (post ? post.edit(answer) : message.reply(answer)).catch(() => {});
  return true;
}

const SPEED_BTN = 'pulse:speed:';
function speedButtons(messageId) {
  const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
  return new ActionRowBuilder().addComponents(
    [['1gig', '1 Gig'], ['2gig', '2 Gig'], ['5gig', '5 Gig'], ['300mb', '300 Mbps']].map(([key, label]) =>
      new ButtonBuilder().setCustomId(`${SPEED_BTN}${key}:${messageId}`).setLabel(label).setStyle(ButtonStyle.Secondary)),
  );
}

/** Pulse's answer to a rep's message, if it already posted one. */
async function findPulseAnswer(channel, messageId) {
  const after = await channel.messages.fetch({ after: messageId, limit: 15 }).catch(() => null);
  return after?.find((m) => m.author?.id === client.user?.id && m.reference?.messageId === messageId) || null;
}

/** One deal exactly like typing the speed: log, ✅ post, hype, boards. Edits Pulse's existing answer to
 *  this message instead of stacking a second one. (Screenshot-only posts, speed buttons, upgrades.) */
async function logSingleDeal({ message, channel, speed, proofLine = null, existingPost = null, proof = null }) {
  const member = message.member ?? (await message.guild.members.fetch(message.author.id).catch(() => null));
  const tz = getTimeZone();
  const now = new Date();
  const blitzName = approvedBlitzNameForChannel(channel) || blitzFromChannelName(channel.name);
  const marketIdentity = marketIdentityForChannel(channel);
  const userId = message.author.id;
  const displayName = member?.displayName || message.author.globalName || message.author.username;
  const appendResult = await appendSingleDealLog({
    userId, speed, channelId: channel.id, sourceMessageId: message.id,
    buildLogEntry: (data) => ({
      id: `${now.getTime()}_${userId}_0_${Math.random().toString(16).slice(2)}`, userId, displayName, username: message.author.username,
      speed, timestamp: now.toISOString(), date: fmtDateInTz(now, tz), channelId: channel.id, channelName: channel.name, blitzName,
      marketId: marketIdentity.marketId, marketName: marketIdentity.marketName, weekId: data.metadata.weekId,
      // Owner 2026-10-20 (Alex Lile, Hammond): a deal logged FROM a screenshot already has its proof. Without these
      // fields the next screenshot (a different order) was glued onto this deal by the recent-log fallback.
      ...(hasScreenshotAttachment(message) ? { tfiberFromScreenshot: true, tfiberProofStatus: proof?.status || 'PROOF_ATTACHED' } : {}),
      ...(proof ? { tfiberOsOrderId: proof.orderId || null, tfiberTmoOrderId: proof.tmoOrderId || null, tfiberProofId: proof.proofId || null } : {}),
    }),
  });
  if (appendResult.duplicateMessage) return false;
  const post = existingPost || (await findPulseAnswer(channel, message.id));
  // Same ✅ as every other proof path, and like them only when the proof is in (the speed buttons know only the line).
  if (appendResult?.ok && proofIsIn(proof || proofLine || '')) await message.react('✅').catch(() => {});
  return confirmSingleDealLog({
    appendResult, channel, userId, displayName, blitzName, speeds: [speed], now, tz, hasCustomerOnFile: false, extraConfirmationLine: proofLine,
    editConfirmation: (payload) => (post
      ? post.edit({ content: payload.content, components: [], allowedMentions: { parse: [] } })
      : message.reply({ content: payload.content, allowedMentions: { parse: [] } })),
  });
}

/** "8-10 am on the 21st", or a reply to the deal: the install time goes onto that order (owner 2026-10-19). */
async function handleTypedInstallTime(message, channel) {
  if (hasScreenshotAttachment(message) || extractTmoOrderId(message.content)) return false;
  const it = parseInstallTime(message.content, message.createdAt || new Date(), getTimeZone());
  if (!it?.date) return false;
  const replyTo = await repliedRepMessageId(message, channel);
  // Not a reply: only a full date + window counts, so chatter like "see you the 21st" never moves an order.
  if (!it.window && !replyTo) return false;
  const det = await postOrderDetails({ discordUserId: message.author.id, currentMessageId: message.id, replyToMessageId: replyTo, installDate: it.date, installWindow: it.window, asOf: message.createdAt?.toISOString?.() });
  if (!det?.found) return false;
  if (det.sourceMessageId) await updateDealPostProofLine({ channelId: det.sourceChannelId || channel.id, messageId: det.sourceMessageId }, formatTfiberProofLine({ status: 'PROOF_ATTACHED', missingFields: det.missingFields }));
  await message.react('✅').catch(() => {});
  return true;
}

/** An upgrade of an existing customer: T-Mobile gives no order number. Log it, flag it (owner 2026-10-19). */
async function handleUpgradeDeal(message, channel) {
  if (!isUpgrade(message.content)) return false;
  const speed = speedInText(message.content);
  if (!speed) return false;
  const ok = await logSingleDeal({ message, channel, speed, proofLine: '-# Upgrade logged. No TMO ID, so it goes to review.' });
  if (ok) await notifyLog(message.guild, `⚠ Upgrade with no TMO ID: **${realName(message.author.id, message.member?.displayName)}** · ${SPEED_DISPLAY[speed]} in <#${channel.id}>. Check it: ${message.url}`);
  return true;
}

async function handleTfiberProofDm(message) {
  const hasScreenshot = hasScreenshotAttachment(message);
  if (!hasScreenshot && !String(message.content || '').trim()) return false;

  const tmoOrderId = extractTmoOrderId(message.content);
  const selection = await selectPendingForUser(message.author.id, { tmoOrderId });
  const pending = selection.pending;
  if (!pending) {
    if (selection.reason === 'ambiguous' || selection.reason === 'duplicate_tmo_pending') {
      const mine = (await listOpenPending().catch(() => []))
        .filter((p) => p.userId === message.author.id)
        .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
      await message.reply({
        content: [
          `I found the screenshot, but you have ${selection.pendingCount} open T-Fiber proof requests:`,
          ...mine.map((p, i) => `${i + 1}) ${describePendingProof(p, { tz: getTimeZone() })}`),
          '',
          'Send the screenshot again with the T-Mobile order number (TMO…) in the same message so I attach it to the right deal.',
        ].join('\n'),
        allowedMentions: { parse: [] },
      }).catch(() => {});
      return true;
    }
    if (selection.reason === 'tmo_not_matched') {
      await message.reply({
        content: 'I found that T-Mobile order confirmation number, but it does not match your open T-Fiber proof requests. Check the number or log the 1G deal first, then send the screenshot with the confirmation number.',
        allowedMentions: { parse: [] },
      }).catch(() => {});
      return true;
    }
    if (hasScreenshot) {
      await message.reply({
        content: 'I found the screenshot, but I do not see a pending T-Fiber proof request for you. Log the 1G deal in the blitz channel first, then send the screenshot here.',
        allowedMentions: { parse: [] },
      }).catch(() => {});
      return true;
    }
    return false;
  }

  const result = await submitTfiberProofForPending({ message, pending, hasScreenshot });
  const proofLine = formatTfiberProofLine(result) || 'Proof received.';
  // DM: the rep still gets the answer here; the deal post in the channel is fixed too.
  await updateDealPostProofLine(pending, proofLine);
  await message.reply({ content: proofLine, allowedMentions: { parse: [] } }).catch(() => {});
  return true;
}

/**
 * Owner 2026-10-16: when proof comes in after the deal was logged, fix the deal post itself (swap
 * "Proof needed: ..." for the new proof line) instead of stacking a second message under it.
 * Finds Pulse's reply to the rep's original deal message. Returns false if it can't, so the
 * caller falls back to a normal reply.
 */
async function updateDealPostProofLine(pending, proofLine) {
  try {
    if (!pending?.channelId || !pending?.messageId || !proofLine) return false;
    const channel = await client.channels.fetch(pending.channelId).catch(() => null);
    if (!channel?.isTextBased?.()) return false;
    const after = await channel.messages.fetch({ after: pending.messageId, limit: 15 }).catch(() => null);
    const post = after?.find((m) => m.author?.id === client.user?.id && m.reference?.messageId === pending.messageId);
    if (!post) return false;
    const lines = String(post.content || '').split('\n').filter((l) => !/^(-# )?Proof (needed|received|held|needs review)/.test(l));
    await post.edit({ content: [...lines, proofLine].join('\n'), allowedMentions: { parse: [] } });
    return true;
  } catch (err) {
    console.error('[proof] could not update the deal post:', err?.message || err);
    return false;
  }
}

async function sendTfiberProofMessage(userId, channelId, content) {
  const user = userId ? await client.users.fetch(userId).catch(() => null) : null;
  const dmOk = user ? await user.send({ content, allowedMentions: { parse: [] } }).then(() => true).catch(() => false) : false;
  if (dmOk) return;
  const channel = channelId ? await client.channels.fetch(channelId).catch(() => null) : null;
  if (channel?.isTextBased?.()) {
    await channel.send({ content: `<@${userId}> ${content}`, allowedMentions: { users: [userId] } }).catch(() => {});
  }
}

/**
 * Proof rules can change after a deal is logged (a market flips to Kinetic, a channel gets pinned).
 * Re-check every open request and every expiry-removed deal against the CURRENT rule; anything
 * that no longer needs proof is dropped / put back in totals silently — no DMs, no channel posts.
 * Runs before expiries so a deal that stopped needing proof can never be removed for lacking it.
 */
async function reconcileTfiberProofRules() {
  const [open, removed] = await Promise.all([listOpenPending().catch(() => []), listProofRemovedLogs().catch(() => [])]);
  if (!open.length && !removed.length) return null;
  const verdict = new Map(); // channelId → still needs proof?
  const stillNeeds = async (channelId) => {
    if (!channelId) return true; // no channel on record → leave it alone
    if (!verdict.has(channelId)) {
      const channel = await client.channels.fetch(channelId).catch(() => null);
      verdict.set(channelId, channel ? channelNeedsTfiberProofContext(channel) : true);
    }
    return verdict.get(channelId);
  };
  const dropLogIds = [];
  for (const p of open) if (p.logId && !(await stillNeeds(p.channelId))) dropLogIds.push(p.logId);
  const restoreLogIds = [];
  for (const log of removed) if (!(await stillNeeds(log.channelId))) restoreLogIds.push(log.id);
  if (!dropLogIds.length && !restoreLogIds.length) return null;
  const result = await releaseTfiberProofs({ dropLogIds, restoreLogIds, reason: 'channel no longer requires T-Fiber proof' });
  console.log(`[Pulse][T-Fiber] rule reconcile: dropped ${result.pendingCleared} open request(s), restored ${result.logsRestored} deal(s) to totals`);
  return result;
}

async function runTfiberProofMaintenance() {
  await reconcileTfiberProofRules().catch((err) => console.error('[Pulse][T-Fiber] proof reconcile failed:', err.message || err));
  const actions = await collectDueTfiberProofActions().catch((err) => {
    console.error('[Pulse][T-Fiber] proof maintenance failed:', err.message || err);
    return [];
  });
  if (!actions.length) return;
  const tz = getTimeZone();
  // Expiries are per deal (it's about that log being removed). Reminders are ONE DM per rep that
  // lists every open deal with a jump link — never a generic "upload the screenshot" a rep can't place.
  const reminderByUser = new Map();
  for (const action of actions) {
    const pending = action.pending;
    if (!pending?.userId) continue;
    if (action.type === 'expired') {
      await sendTfiberProofMessage(pending.userId, pending.channelId, formatTfiberReminderDm('expired', [pending], { tz }));
      continue;
    }
    const prev = reminderByUser.get(pending.userId);
    reminderByUser.set(pending.userId, { type: prev?.type === 'final' || action.type === 'final' ? 'final' : action.type, channelId: pending.channelId });
  }
  if (!reminderByUser.size) return;
  const open = await listOpenPending().catch(() => []);
  for (const [userId, info] of reminderByUser) {
    const mine = open.filter((p) => p.userId === userId).sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    if (!mine.length) continue;
    await sendTfiberProofMessage(userId, info.channelId, formatTfiberReminderDm(info.type, mine, { tz }));
  }
}

/** Milestone tracking only — deal logs never get a second channel message. */
async function recordGamificationAfterLog(ctx) {
  try {
    await buildPhase4Messages(ctx);
  } catch (err) {
    console.error('Gamification state update failed (log already saved):', err.message || err);
  }
}

function parseTextAdminCommand(content) {
  const text = String(content || '').trim();
  const approve = text.match(/^(?:pulse\s+)?(?:approve|add)\s+(?:blitz|channel)(?:\s+(.+))?$/i);
  if (approve) return { action: 'approve', blitzName: approve[1]?.trim() || null };

  const remove = text.match(/^(?:pulse\s+)?(?:remove|delete|unapprove)\s+(?:blitz|channel)$/i);
  if (remove) return { action: 'remove' };

  const list = text.match(/^(?:pulse\s+)?(?:list|show)\s+(?:blitzes|channels|deal channels)$/i);
  if (list) return { action: 'list' };

  const proofs = text.match(/^(?:pulse\s+)?(?:proofs|open proofs|proof requests)$/i);
  if (proofs) return { action: 'proofs' };

  // "pulse waive @rep" — drop every open T-Fiber proof request for that rep and put back any
  // deal the 48h expiry removed. For reps whose market is not T-Fiber (Kinetic Ohio crews logged
  // "1g" in a channel the bot still treated as T-Fiber).
  const waive = text.match(/^(?:pulse\s+)?(?:proofs?\s+)?waive\s+(?:<@!?(\d+)>|(\d{15,25}))\s*$/i);
  if (waive) return { action: 'waive', userId: waive[1] || waive[2] };

  return null;
}

async function handleTextAdminCommand(message) {
  const parsed = parseTextAdminCommand(message.content);
  if (!parsed) return false;

  const member = message.member ?? (await message.guild.members.fetch(message.author.id).catch(() => null));
  if (!canUseAdminMember(message.author.id, member)) {
    await message.reply({ content: 'Permission denied. Administrators only.', allowedMentions: { parse: [] } }).catch(() => {});
    return true;
  }

  if (!message.channel || !('name' in message.channel) || !message.channel.name) {
    await message.reply({ content: 'Use this inside a server text channel.', allowedMentions: { parse: [] } }).catch(() => {});
    return true;
  }

  if (parsed.action === 'approve') {
    const blitzName = channelBlitzName(message.channel, parsed.blitzName);
    const result = approveDealChannel(message.channel, message.author.id, blitzName);
    await message.reply({
      content: [
        result.alreadyApproved ? 'Blitz channel already approved.' : 'Blitz channel approved.',
        `Channel: <#${result.channel.id}>`,
        `Blitz: ${result.channel.blitzName}`,
      ].join('\n'),
      allowedMentions: { parse: [] },
    }).catch(() => {});
    return true;
  }

  if (parsed.action === 'remove') {
    await backupAndLogAction({
      action: 'admin-remove-channel',
      actorId: message.author.id,
      actorName: member?.displayName || message.author.username,
      targetFilePath: APPROVED_CHANNELS_PATH,
      details: { source: 'text-command', channelId: message.channel.id },
    });
    unapproveDealChannel(message.channel.id);
    const marketRemoval = removeChannelFromMarket(message.channel.id);
    await safeAppendActionLog({
      action: 'admin-remove-channel.completed',
      actorId: message.author.id,
      actorName: member?.displayName || message.author.username,
      details: { source: 'text-command', channelId: message.channel.id, marketRemoved: marketRemoval.removed },
    });
    await message.reply({
      content: [
        `Removed <#${message.channel.id}> from approved deal channels.`,
        marketRemoval.removed ? `Removed market mapping from ${marketRemoval.market.marketName}.` : null,
      ].filter(Boolean).join('\n'),
      allowedMentions: { parse: [] },
    }).catch(() => {});
    return true;
  }

  if (parsed.action === 'list') {
    const channels = approvedChannelsForGuild(message.guild);
    await message.reply({
      content: channels.length
        ? ['Approved deal channels:', ...channels.map((c) => `• <#${c.id}> — ${c.blitzName}`)].join('\n')
        : 'No approved deal channels yet. Type `approve blitz Your Blitz Name` in a deal channel.',
      allowedMentions: { parse: [] },
    }).catch(() => {});
    return true;
  }

  if (parsed.action === 'proofs') {
    const open = await listOpenPending().catch(() => []);
    const content = formatOpenProofsForAdmin(open, { tz: getTimeZone() });
    // Discord caps a message at 2000 chars; the list is oldest-first per rep so a cut loses the newest.
    await message.reply({
      content: content.length > 1900 ? `${content.slice(0, 1900)}\n…(truncated — clear some and run again)` : content,
      allowedMentions: { parse: [] },
    }).catch(() => {});
    return true;
  }

  if (parsed.action === 'waive') {
    const result = await waiveTfiberProofsForUser(parsed.userId, { waivedBy: message.author.id }).catch((err) => ({ error: err.message || String(err) }));
    const content = result.error
      ? `Could not waive: ${result.error}`
      : `Waived T-Fiber proofs for <@${parsed.userId}>: cleared ${result.pendingCleared} open request(s) · restored ${result.logsRestored} removed deal(s) to Pulse totals.`;
    await message.reply({ content, allowedMentions: { parse: [] } }).catch(() => {});
    return true;
  }

  return false;
}

async function confirmSingleDealLog({
  appendResult,
  channel,
  userId,
  displayName,
  blitzName,
  speeds,
  now,
  tz,
  hasCustomerOnFile,
  editConfirmation,
  extraConfirmationLine = null,
}) {
  if (!appendResult?.ok) return false;
  const ctx = buildLogConfirmationCtx({
    userId,
    displayName,
    blitzName,
    speeds,
    dataAfter: appendResult.data,
    dataBefore: appendResult.dataBefore,
    tz,
    hasCustomerOnFile,
  });
  const { content, primary, hypeLine } = buildDealLogConfirmationPayload({
    ctx,
    dataBefore: appendResult.dataBefore,
    dataAfter: appendResult.data,
    now,
    tz,
  });

  await editConfirmation({
    content: extraConfirmationLine ? `${content}\n${extraConfirmationLine}` : content,
    embeds: [],
    components: [],
  });
  await recordGamificationAfterLog({
    dataBefore: appendResult.dataBefore,
    dataAfter: appendResult.data,
    userId,
    displayName,
    blitzName,
    channelId: channel?.id || null,
    speeds,
    now,
    tz,
    primaryLineId: primary?.id || null,
    primaryEvent: primary?.event || null,
    suppressPersonalHype: true,
    confirmationHype: hypeLine,
  });
  return true;
}

async function handleLog(interaction) {
  if (!interaction.guild) {
    await interaction.reply({ content: 'Pulse commands only work in a server.', ephemeral: true });
    return;
  }

  if (!isApprovedDealChannel(interaction.channel)) {
    logChannelRejectionDiagnostics('/log', interaction.channel, interaction.user.id);
    await replyOutsideBlitz(interaction, 'log');
    return;
  }

  const speed = interaction.options.getString('speed', true);
  if (!SPEEDS.includes(speed)) {
    await interaction.reply({ content: 'Invalid speed.', ephemeral: true });
    return;
  }

  await interaction.deferReply();

  const tz = getTimeZone();
  const now = new Date();
  const channel = interaction.channel;
  const blitzName = approvedBlitzNameForChannel(channel) || blitzFromChannelName(channel?.name);
  const marketIdentity = marketIdentityForChannel(channel);
  if (!marketIdentity.assigned) {
    console.warn(
      '[Pulse][UnassignedMarket] deal log allowed without market mapping',
      JSON.stringify({ channelId: channel?.id || null, channelName: channel?.name || null, userId: interaction.user.id }),
    );
  }

  const member = interaction.member;
  const displayName = member?.displayName || interaction.user.globalName || interaction.user.username;

  const customerName = optSlashString(interaction, 'customer_name', 100);
  const customerPhone = optSlashString(interaction, 'customer_phone', 40);
  const customerAddress = optSlashString(interaction, 'customer_address', 300);

  const userId = interaction.user.id;

  const buildLogEntry = (data) => ({
    id: `${now.getTime()}_${userId}_${Math.random().toString(16).slice(2)}`,
    userId,
    displayName,
    username: interaction.user.username,
    speed,
    timestamp: now.toISOString(),
    date: fmtDateInTz(now, tz),
    channelId: channel?.id || null,
    channelName: channel?.name || null,
    blitzName,
    marketId: marketIdentity.marketId,
    marketName: marketIdentity.marketName,
    weekId: data.metadata.weekId,
    ...(customerName && { customerName }),
    ...(customerPhone && { customerPhone }),
    ...(customerAddress && { customerAddress }),
  });

  const hasCustomerOnFile = !!(customerName || customerPhone || customerAddress);
  const replyKeys = logReplyKeys({ interactionId: interaction.id });
  if (!tryClaimLogReply(replyKeys)) {
    await interaction.editReply({
      content: '_Already handled (same command)._',
      embeds: [],
      components: [],
    });
    return;
  }

  const appendResult = await appendSingleDealLog({
    userId,
    speed,
    channelId: channel?.id || null,
    buildLogEntry,
  });

  let tfiberProofLine = null;
  if (requiresTfiberProof({ speeds: [speed], channelName: channel?.name, blitzName, marketName: marketIdentity.marketName, marketId: marketIdentity.marketId, marketIsp: marketIdentity.isp, channelId: channel?.id })) {
    const result = await syncTfiberProofForLog({
      message: {
        id: interaction.id,
        content: '',
        attachments: new Map(),
        guild: interaction.guild,
        channel,
        author: interaction.user,
        member,
      },
      logEntry: appendResult.logEntry,
      speed,
      blitzName,
      marketIdentity,
      now,
    });
    tfiberProofLine = formatTfiberProofLine(result);
  }

  await confirmSingleDealLog({
    appendResult,
    channel,
    userId,
    displayName,
    blitzName,
    speeds: [speed],
    now,
    tz,
    hasCustomerOnFile,
    extraConfirmationLine: tfiberProofLine,
    editConfirmation: (payload) => interaction.editReply(payload),
  });
}

async function handleShare(interaction) {
  await interaction.deferReply();
  const data = await readLeaderboard();
  const uid = interaction.user.id;
  const logs = activeDealLogs(data);
  const weekLogs = filterByWeekId(logs, data.metadata.weekId).filter((l) => l.userId === uid);
  const agg = aggregateUsers(weekLogs)[0];

  const displayName = interaction.member?.displayName || interaction.user.globalName || interaction.user.username;
  const total = agg?.total || 0;
  const speeds = agg?.speeds || {};
  const rowsWeek = buildRowsForLogs(filterByWeekId(logs, data.metadata.weekId), logs);
  const r = rankUser(rowsWeek, uid);

  const team = agg ? primaryBlitz(agg) : '—';

  const embed = new EmbedBuilder()
    .setColor(0x111111)
    .setTitle('This week')
    .setDescription(
      [
        `**${realName(uid, displayName)}**`,
        `${total} deal${total === 1 ? '' : 's'}`,
        '',
        '**Speed Breakdown**',
        formatSpeedBreakdown(speeds),
        '',
        `**Rank:** ${r ? `#${r} This Week` : '—'}`,
        `**Team:** ${team}`,
      ].join('\n'),
    );

  await interaction.editReply({ embeds: [embed] });
}

/**
 * Remove a rep's most recent deal log. Shared by /remove-last and the plain-text "undo" so the two
 * paths can never drift — they must back up and audit identically, because this deletes real data.
 * @returns {Promise<object|null>} the removed log, or null if they had nothing to undo.
 */
async function removeLastDealForUser(userId, actorName, via) {
  await backupAndLogAction({
    action: 'remove-last',
    actorId: userId,
    actorName,
    targetFilePath: DATA_PATH,
    details: { command: via },
  });
  let removed = null;
  await mutate(async (d) => {
    for (let i = d.logs.length - 1; i >= 0; i--) {
      if (d.logs[i].userId === userId) {
        removed = d.logs[i];
        d.logs.splice(i, 1);
        break;
      }
    }
    return d;
  });
  return removed;
}

async function handleUndo(interaction) {
  await interaction.deferReply();
  const uid = interaction.user.id;

  const removedLog = await removeLastDealForUser(
    uid,
    interaction.member?.displayName || interaction.user.username,
    '/remove-last',
  );

  if (!removedLog) {
    await interaction.deleteReply().catch(() => {});
    await interaction.followUp({ content: 'Nothing to undo.', ephemeral: true });
    return;
  }

  await safeAppendActionLog({
    action: 'remove-last.completed',
    actorId: uid,
    actorName: interaction.member?.displayName || interaction.user.username,
    details: {
      removedLogId: removedLog.id,
      removedSpeed: removedLog.correctedSpeed || removedLog.speed,
      removedTimestamp: removedLog.timestamp,
      channelId: removedLog.channelId || null,
    },
  });

  await interaction.editReply({
    content: `Removed your last deal, ${SPEED_DISPLAY[removedLog.speed] || removedLog.speed}.`,
    embeds: [],
  });
}

function csvEscape(v) {
  const s = String(v ?? '');
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function optionChannelOrCurrent(interaction) {
  return interaction.options.getChannel('channel') || interaction.channel;
}

function safeGetOption(interaction, getter, name) {
  try {
    return getter.call(interaction.options, name);
  } catch {
    return null;
  }
}

async function marketCreateChannel(interaction) {
  const picked = safeGetOption(interaction, interaction.options.getChannel, 'channel');
  if (picked) return picked;

  const ref =
    safeGetOption(interaction, interaction.options.getString, 'channel') ||
    safeGetOption(interaction, interaction.options.getString, 'channel_ref');
  if (ref) {
    const resolved = await resolveGuildTextChannel(interaction.guild, ref);
    if (!resolved) {
      const err = new Error(`I could not find one text channel matching \`${ref}\`. Try the exact channel name like \`goldsboro\`, a channel mention, or the raw channel ID.`);
      err.code = 'CHANNEL_NOT_FOUND';
      throw err;
    }
    return resolved;
  }

  return interaction.channel;
}

function channelBlitzName(channel, fallback) {
  return approvedBlitzNameForChannel(channel) || String(fallback || '').trim() || titleCaseBlitzName(blitzFromChannelName(channel?.name));
}

function approvedChannelsForGuild(guild) {
  const byId = new Map();
  for (const channel of guild?.channels?.cache?.values?.() || []) {
    if (channel && typeof channel.name === 'string' && isApprovedDealChannel(channel)) {
      byId.set(channel.id, {
        id: channel.id,
        name: channel.name,
        blitzName: channelBlitzName(channel),
        active: true,
      });
    }
  }
  for (const channel of listApprovedDealChannels()) {
    if (!byId.has(channel.id)) {
      byId.set(channel.id, {
        id: channel.id,
        name: channel.name,
        blitzName: channel.blitzName || titleCaseBlitzName(channel.name),
        active: false,
      });
    }
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function adminCsvAttachment(data) {
  const header = ['timestamp', 'rep name', 'discord user ID', 'speed tier', 'blitz name', 'channel name'].join(',');
  const lines = activeDealLogs(data).map((l) =>
    [
      l.timestamp,
      csvEscape(l.displayName || l.username || 'Unknown'),
      l.userId,
      l.speed,
      csvEscape(l.blitzName || l.channelName || ''),
      csvEscape(l.channelName || ''),
    ].join(','),
  );
  const csv = [header, ...lines].join('\n');
  return new AttachmentBuilder(Buffer.from(csv, 'utf8'), { name: `pulse_deals_${Date.now()}.csv` });
}

async function handleAdminAddChannel(interaction) {
  if (!canUseAdminCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }
  await interaction.deferReply({ ephemeral: true });

  const channel = optionChannelOrCurrent(interaction);
  if (!channel || !channel.id || typeof channel.name !== 'string') {
    await interaction.editReply({ content: 'Pick a text channel or run this inside one.' });
    return;
  }

  const blitzName = channelBlitzName(channel, interaction.options.getString('blitz_name'));
  const registered = ensureDealChannelRegistered(channel, interaction.user.id);
  const result = approveDealChannel(channel, interaction.user.id, blitzName);

  await interaction.editReply({
    content: [
      result.alreadyApproved ? 'Deal channel already approved.' : 'Deal channel approved.',
      `Channel: <#${result.channel.id}>`,
      `Blitz: ${result.channel.blitzName}`,
      registered.ok && registered.market
        ? `Linked to market **${registered.market.marketName}** (\`${registered.market.marketId}\`).`
        : null,
    ]
      .filter(Boolean)
      .join('\n'),
  });
}

async function handleCorrection(interaction) {
  await interaction.deferReply({ ephemeral: true });
  const uid = interaction.user.id;
  const speed = interaction.options.getString('speed', true);
  if (!SPEEDS.includes(speed)) {
    await interaction.editReply({ content: 'Invalid speed.' });
    return;
  }

  let correctedLog = null;
  await mutate(async (d) => {
    for (let i = d.logs.length - 1; i >= 0; i -= 1) {
      const log = d.logs[i];
      if (log.userId !== uid) continue;
      if (log.removed || log.removedAt || log.deletedAt || log.voidedAt) continue;
      correctedLog = { ...log, previousSpeed: log.correctedSpeed || log.speed };
      d.logs[i] = {
        ...log,
        originalSpeed: log.originalSpeed || log.speed,
        correctedSpeed: speed,
        speed,
        correctedAt: new Date().toISOString(),
        correctedBy: uid,
      };
      break;
    }
    return d;
  });

  if (!correctedLog) {
    await interaction.editReply({ content: 'No deal found to correct.' });
    return;
  }

  await interaction.editReply({
    content: `Corrected last deal: ${SPEED_LABELS[correctedLog.previousSpeed] || correctedLog.previousSpeed} → ${SPEED_LABELS[speed] || speed}.`,
  });
}

async function handleAdminRemoveChannel(interaction) {
  if (!canUseAdminCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }

  const channel = optionChannelOrCurrent(interaction);
  if (!channel || !channel.id || typeof channel.name !== 'string') {
    await interaction.reply({ content: 'Pick a text channel or run this inside one.', ephemeral: true });
    return;
  }

  const promptId = `admin_remove:${channel.id}:${Date.now()}`;
  const components = [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`${promptId}:yes`).setLabel('Remove').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`${promptId}:no`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
    ),
  ];

  await interaction.reply({
    content: `Remove <#${channel.id}> from approved deal channels?`,
    components,
    ephemeral: true,
  });

  const promptMessage = await interaction.fetchReply();
  let processed = false;
  try {
    const button = await promptMessage.awaitMessageComponent({
      componentType: ComponentType.Button,
      time: 30000,
      filter: async (i) => {
        if (!i.customId.startsWith(promptId)) return false;
        if (canUseAdminCommands(i)) return true;
        await i.reply({ content: 'Permission denied. Administrators only.', ephemeral: true }).catch(() => {});
        return false;
      },
    });
    if (processed) return;
    processed = true;

    if (button.customId.endsWith(':no')) {
      await button.update({ content: 'Remove cancelled.', components: [] }).catch(() => {});
      return;
    }

    await button.deferUpdate().catch(() => {});
    await backupAndLogAction({
      action: 'admin-remove-channel',
      actorId: interaction.user.id,
      actorName: interaction.member?.displayName || interaction.user.username,
      targetFilePath: APPROVED_CHANNELS_PATH,
      details: { source: '/admin remove-channel', channelId: channel.id },
    });
    const removed = unapproveDealChannel(channel.id);
    const marketRemoval = removeChannelFromMarket(channel.id);
    await safeAppendActionLog({
      action: 'admin-remove-channel.completed',
      actorId: interaction.user.id,
      actorName: interaction.member?.displayName || interaction.user.username,
      details: {
        source: '/admin remove-channel',
        channelId: channel.id,
        removed,
        marketRemoved: marketRemoval.removed,
      },
    });
    await interaction.editReply({
      content: [
        removed ? `Removed <#${channel.id}> from approved deal channels.` : `<#${channel.id}> was not approved.`,
        marketRemoval.removed ? `Removed market mapping from ${marketRemoval.market.marketName}.` : null,
      ].filter(Boolean).join('\n'),
      components: [],
    }).catch(() => {});
  } catch {
    if (!processed) {
      await promptMessage.edit({ content: 'Remove confirmation expired.', components: [] }).catch(() => {});
    }
  }
}

async function handleAdminListChannels(interaction) {
  if (!canUseAdminCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }
  await interaction.deferReply({ ephemeral: true });

  const channels = approvedChannelsForGuild(interaction.guild);
  await interaction.editReply({
    content: channels.length
      ? ['Approved deal channels:', ...channels.map((c) => `• <#${c.id}> — ${c.blitzName}`)].join('\n')
      : 'No approved deal channels found. Use /admin add-channel.',
  });
}

async function handleAdminAddMarket(interaction) {
  if (!canUseAdminCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }
  await interaction.deferReply({ ephemeral: true });
  try {
    const marketName = interaction.options.getString('market_name', true);
    const marketIdRaw = interaction.options.getString('market_id');
    const isp = interaction.options.getString('isp');
    const result = addMarket({
      marketName,
      marketId: marketIdRaw,
      isp,
      createdBy: interaction.user.id,
    });
    let roleNote = '';
    try {
      const roleId = await ensureMarketRole(interaction.guild, result.market);
      roleNote = `Role: <@&${roleId}>`;
    } catch (err) {
      roleNote = `Role: not created (${err.message || err}). Bot needs **Manage Roles**.`;
    }
    await interaction.editReply({
      content: [
        result.alreadyExists ? 'Market updated.' : 'Market created.',
        `Market: ${result.market.marketName}`,
        `Market ID: ${result.market.marketId}`,
        `ISP: ${result.market.isp || '—'}`,
        roleNote,
        '_Use `/admin assign-rep` so reps only see this market’s channels._',
      ].join('\n'),
    });
  } catch (err) {
    await interaction.editReply({ content: `Could not add market: ${err.message || err}` });
  }
}

async function handleAdminListMarkets(interaction) {
  if (!canUseAdminCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }
  await interaction.deferReply({ ephemeral: true });
  const bootstrapped = ensureDefaultMarkets(interaction.user.id);
  const markets = listMarkets();
  if (!markets.length) {
    await interaction.editReply({ content: 'No markets configured yet. Use /admin add-market.' });
    return;
  }
  await interaction.editReply({
    content: [
      bootstrapped.length ? `_Auto-registered ${bootstrapped.length} market(s) from *-deals channels._` : null,
      'Markets',
      '',
      ...markets.map((m) => {
        const channels = (m.channelIds || []).map((id) => `<#${id}>`).join(', ') || 'No channels';
        const role = m.roleId ? `<@&${m.roleId}>` : '—';
        const reps = Array.isArray(m.repUserIds) ? m.repUserIds.length : 0;
        return `• ${m.marketName} (${m.marketId})\n  Role: ${role} · Reps: ${reps}\n  Channels: ${channels}`;
      }),
    ]
      .filter(Boolean)
      .join('\n'),
  });
}

async function handleAdminEditMarket(interaction) {
  if (!canUseAdminCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }
  await interaction.deferReply({ ephemeral: true });
  const marketQuery = interaction.options.getString('market_id', true);
  const marketName = interaction.options.getString('market_name');
  const isp = interaction.options.getString('isp');
  if (!marketName && isp == null) {
    await interaction.editReply({ content: 'Provide **market_name** and/or **isp** to update.' });
    return;
  }
  try {
    const market = renameMarket(marketQuery, { marketName, isp });
    await interaction.editReply({
      content: [
        `Updated **${market.marketName}** (\`${market.marketId}\`).`,
        `ISP: ${market.isp || '—'}`,
      ].join('\n'),
    });
  } catch (err) {
    const msg = err.code === 'MARKET_NOT_FOUND' ? err.message : `Could not edit market: ${err.message || err}`;
    await interaction.editReply({ content: msg });
  }
}

async function handleAdminDeleteMarket(interaction) {
  if (!canUseAdminCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }
  if (!(await safeDeferEphemeral(interaction))) return;
  const marketQuery = interaction.options.getString('market_id', true);
  const removeRole = interaction.options.getBoolean('delete_discord_role') ?? false;
  try {
    const { market } = deleteMarket(marketQuery);
    let roleNote = 'Discord role left in place.';
    if (removeRole) {
      try {
        const removed = await deleteMarketRole(interaction.guild, market);
        roleNote = removed
          ? `Removed Discord role for **${market.marketName}**.`
          : 'No Discord role on file for this market.';
      } catch (err) {
        roleNote = `Could not remove Discord role: ${err.message || err}`;
      }
    }
    await interaction.editReply({
      content: [
        `Deleted market **${market.marketName}** (\`${market.marketId}\`).`,
        'Channel mappings for this market were cleared.',
        roleNote,
        '_Reps still holding the old role will not see locked channels until you unassign or re-assign._',
      ].join('\n'),
    });
  } catch (err) {
    const msg = err.code === 'MARKET_NOT_FOUND' ? err.message : `Could not delete market: ${err.message || err}`;
    await interaction.editReply({ content: msg });
  }
}

async function handleAdminConnectChannel(interaction) {
  if (!canUseAdminCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }
  await interaction.deferReply({ ephemeral: true });
  const channel = optionChannelOrCurrent(interaction);
  const marketId = interaction.options.getString('market_id', true);
  try {
    const result = connectChannelToMarket({
      channel,
      marketId,
      connectedBy: interaction.user.id,
    });
    let lockNote = '';
    try {
      const lock = await applyMarketChannelLock(
        channel,
        result.market,
        interaction.guild,
        client.user.id,
        marketAccessOpts(),
      );
      lockNote = lock.ok
        ? `Channel locked to <@&${lock.roleId}> (reps without this role cannot see it).`
        : 'Channel lock failed.';
    } catch (err) {
      lockNote = `Channel lock failed: ${err.message || err}. Bot needs **Manage Channels** + **Manage Roles**.`;
    }
    await interaction.editReply({
      content: [
        `Connected <#${channel.id}> to ${result.market.marketName} (${result.market.marketId}).`,
        result.removedFrom ? `Removed old mapping from: ${result.removedFrom}` : null,
        lockNote,
      ].filter(Boolean).join('\n'),
    });
  } catch (err) {
    const msg =
      err.code === 'MARKET_NOT_FOUND' ? err.message : `Could not connect channel: ${err.message || err}`;
    await interaction.editReply({ content: msg });
  }
}

// ---------------------------------------------------------------------------------------------
// /market — the whole market workflow in one discoverable command.
// ---------------------------------------------------------------------------------------------

/** Nickname format, owner decision 2026-07-28: "Real Name (Handle)" so the member list is
 *  searchable by real name while the leaderboard keeps the name people actually go by. */
// Real name only, so tags match the boards (Danny 12/11; replaces the July "Name (Handle)" format).
function buildNickname(realName, _handle) {
  return tidy(realName).slice(0, 32); // Discord hard limit.
}

/** /market create — market + role + channel mapping + channel lock, in one step.
 *  This replaces the /admin add-market -> add-channel -> connect-channel sequence that nobody
 *  could discover, and it is the single thing the owner named as the hardest part of the bot. */
async function handleMarketCreate(interaction) {
  if (!canUseAdminCommands(interaction)) return denyAdmin(interaction);
  await interaction.deferReply({ ephemeral: true });
  const marketName = interaction.options.getString('name', true);
  const isp = interaction.options.getString('isp');
  const explicitId = interaction.options.getString('id');
  const city = interaction.options.getString('city');
  const state = interaction.options.getString('state');
  const done = [];
  try {
    const channel = await marketCreateChannel(interaction);
    // An explicit id wins. It is immutable once deal logs carry it, so deriving it from a display
    // name is how "new-york" became the permanent id of an Ohio market.
    const { market } = addMarket({ marketName, marketId: explicitId || null, isp, createdBy: interaction.user.id });
    done.push(`Market **${market.marketName}** (\`${market.marketId}\`)`);

    // Location + the Palmetto future-mapping fields. Left null so the separate Palmetto
    // integration has somewhere to write, without blocking the market on ids nobody has yet.
    updateMarket(market.marketId, {
      ...(city ? { city } : {}),
      ...(state ? { state } : {}),
      sourceSystem: 'palmetto',
      externalMarketId: null,
      externalMarketName: null,
      lastImportedAt: null,
    });
    if (city || state) done.push(`Location ${[city, state].filter(Boolean).join(', ')}`);

    try { done.push(`Role <@&${await ensureMarketRole(interaction.guild, market)}>`); }
    catch (err) { done.push(`⚠ Role not created — ${err.message || err} (bot needs **Manage Roles**)`); }

    if (channel) {
      connectChannelToMarket({ channel, marketId: market.marketId, connectedBy: interaction.user.id });
      done.push(`Channel <#${channel.id}> connected`);
      try {
        await applyMarketChannelLock(channel, market, interaction.guild, client.user.id, marketAccessOpts());
        done.push('Channel locked to this market only');
      } catch (err) { done.push(`⚠ Lock failed — ${err.message || err}`); }
    }
    await interaction.editReply({
      content: [`✅ ${done.join('\n✅ ').replace(/✅ ⚠/g, '⚠')}`, '', `Now add people: \`/market add rep:@them name:"Their Name" market:${market.marketName}\``].join('\n'),
    });
  } catch (err) {
    await interaction.editReply({ content: `Could not create the market: ${err.message || err}\n${done.length ? `Completed before failing:\n${done.join('\n')}` : ''}` });
  }
}

/** Put a hand-added person on the card their new chat follows. Returns the line to show (cardSeatText). */
async function seatOnMarketCard(marketId, discordUserId) {
  const m = getMarketById(marketId);
  if (!m?.boardCardId) return boardSync.cardSeatText(null);
  return boardSync.cardSeatText(await postBlitzSeat({ blitzId: m.boardCardId, discordUserId }), m.marketName);
}

/** /market add — the one that actually saves time: real name + market access in a single step.
 *  Setting the nickname HERE is the whole point. Assigning a role is something Discord already
 *  does natively; capturing who the cryptic username belongs to is what it cannot do, and skipping
 *  it is how the server ended up full of handles like dboy1011 that nobody could identify. */
async function handleMarketAdd(interaction) {
  if (!canUseAdminCommands(interaction)) return denyAdmin(interaction);
  if (!(await safeDeferEphemeral(interaction))) return;
  const user = interaction.options.getUser('rep', true);
  const realName = interaction.options.getString('name', true).trim();
  const marketId = interaction.options.getString('market', true);
  const handle = interaction.options.getString('handle');
  const lines = [];
  let nicknameSet = false;
  try {
    const member = await interaction.guild.members.fetch(user.id);
    const nickname = buildNickname(realName, handle);
    try {
      await member.setNickname(nickname, `Added to a market by ${interaction.user.tag}`);
      nicknameSet = true;
      lines.push(`Name set to **${nickname}**`);
    } catch {
      // Discord refuses if their top role outranks the bot (managers) or they own the server.
      lines.push(`⚠ Could not set their nickname to **${nickname}** — their role outranks Pulse. Set it by hand.`);
    }
    // Write the ASSIGNMENT RECORD first — it is the authority. Reps are exclusive to one market;
    // reconciliation then makes the member's Discord roles match the record exactly, which also
    // strips any market role that was added by hand without a corresponding assignment.
    marketAssignments.assignRepMarket(user.id, marketId);
    const { market, roleId } = await assignRepToMarket(interaction.guild, user.id, marketId, marketAccessOpts());
    const recon = await marketAssignments.reconcileMemberMarketRoles(interaction.guild, user.id).catch(() => null);
    if (recon?.remove?.length) lines.push(`Removed ${recon.remove.length} market role(s) with no assignment on record`);
    console.log(auditLine({ actorId: interaction.user.id, action: 'market.add.applied', marketId, targetUserId: user.id, result: 'OK', detail: `nickname=${nicknameSet}` }));
    lines.push(`Added to **${market.marketName}** (<@&${roleId}>)`);
    // Access sync (2026-10-15): a market add is a manager vouching for them; make sure the OS agrees
    // and the Member role follows, instead of a second manual step.
    const access = await accessSync.reconcileOne(interaction.guild, user.id).catch(() => null);
    if (access?.action === 'grant' || access?.action === 'link_and_grant') lines.push('Member role granted (matches the org chart)');
    else if (access?.reason === 'unknown to the OS') lines.push('⚠ Not on the org chart yet: approve them in fibersales.co and the team channels open automatically');
    // Card = chat (2026-12-03): a hand add onto a card's chat goes on the card too, or board sync takes them back out.
    const cardText = await seatOnMarketCard(market.marketId, user.id);
    lines.push(cardText);
    // Hand moves show in #pulse-log too (2026-10-19: Ben Foran landed in Virginia with no trace).
    await notifyLog(interaction.guild, `✋ **${realName}** added to the ${market.marketName} channel by hand (/market add by ${interaction.member?.displayName || interaction.user.username}). ${cardText}`);
    lines.push('They can see that market\'s channel only.');
    await interaction.editReply({ content: `✅ <@${user.id}>\n• ${lines.join('\n• ')}` });
  } catch (err) {
    await interaction.editReply({ content: `Could not add them: ${err.message || err}${lines.length ? `\n\nDone before failing:\n• ${lines.join('\n• ')}` : ''}` });
  }
}

/** /market rename — fix a stale market NAME without touching its id.
 *  The id is what historical deal logs are stamped with, so changing it would orphan them; the
 *  name is only ever a label. Renaming "New York" to "Ashtabula" therefore also corrects every
 *  past leaderboard line for that market, because those deals were only ever mislabelled. */
/** /market rename — a crew moved but keeps its chat. One command: market name, city/state, ISP,
 *  the channel name, the role name, a note in the chat, and the blitz on fibersales.co/blitzes.
 *  Past deals stay attached (market id never changes). Owner decision 2026-09-09. */
async function handleMarketRename(interaction) {
  if (!canUseAdminCommands(interaction)) return denyAdmin(interaction);
  await interaction.deferReply({ ephemeral: true });
  const opt = (k) => (interaction.options.getString(k) || '').trim();
  const isp = interaction.options.getString('isp'); // null = leave as is
  if (!opt('name') && !isp && !opt('city') && !opt('state')) return interaction.editReply({ content: 'Give a new name, a city and state, an isp, or any of those.' });
  try {
    const lines = await renameMarketEverywhere(interaction.guild, { query: interaction.options.getString('market', true), newName: opt('name'), isp, city: opt('city'), state: opt('state'), by: interaction.user.tag });
    await interaction.editReply({ content: lines.join('\n') });
  } catch (err) {
    await interaction.editReply({ content: `Could not rename: ${err.message || err}` });
  }
}

/** The whole move in one place (also run by owner-approved one-time moves): market record, chat name,
 *  the chat topic's location, role name, a note in the chat, and the blitz on fibersales.co.
 *  fromBoard: the blitz board renamed the card, so the chat follows it. No note in the chat, and no blitz move sent
 *  back to fibersales.co (the card already has the new name; sending the old one could rename a different card). */
async function renameMarketEverywhere(guild, { query, newName = '', isp = null, city = '', state = '', by = 'Pulse', fromBoard = false }) {
  {
    const { market: m, previousName } = renameMarket(query, {
      marketName: newName || null,
      ...(isp ? { isp } : {}),
      ...(city ? { city } : {}),
      ...(state ? { state } : {}),
    });
    const location = [m.city, m.state].filter(Boolean).join(', ');
    const lines = [];
    if (newName) lines.push(`✅ **${previousName}** is now **${m.marketName}**. Past deals stay attached.`);
    if (city || state) lines.push(`📍 ${location}`);
    if (isp) lines.push(`✅ Sells **${m.isp}**${/t[-\s]?fiber|t[-\s]?mobile|tmo/i.test(m.isp || '') ? '. Every deal needs a TMO screenshot.' : '. No T-Fiber screenshot requests.'}`);

    for (const channelId of m.channelIds || []) {
      const channel = guild.channels.cache.get(channelId) || (await guild.channels.fetch(channelId).catch(() => null));
      if (!channel) continue;
      if (newName) {
        const slug = m.marketName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        const prefix = (channel.name.match(/^[^a-z0-9]*/i) || [''])[0]; // keep the emoji the channel already has
        const nextName = `${prefix}${slug}`;
        if (channel.name !== nextName) {
          const renamed = await channel.setName(nextName, `/market rename by ${by}`).then(() => true).catch((err) => { lines.push(`⚠️ Could not rename #${channel.name}: ${err.message || err}`); return false; });
          if (renamed) lines.push(`✅ Chat is now #${nextName}. Same history, same people.`);
        }
      }
      // Topics read "City, ST · Carrier. Log a deal ..." (2026-10-16): keep the location part current.
      if (location && channel.topic?.includes(' · ') && !channel.topic.startsWith(`${location} ·`)) {
        await channel.setTopic(channel.topic.replace(/^[^·]+·/, `${location} ·`)).catch(() => null);
      }
      if (newName && !fromBoard) await channel.send({ content: `Now knocking ${m.marketName}${location ? ` (${location})` : ''}.` }).catch(() => null);
    }
    if (newName && m.roleId) {
      const role = guild.roles.cache.get(m.roleId) || (await guild.roles.fetch(m.roleId).catch(() => null));
      // Keep a prefix like "Pulse · " on the role name.
      if (role && !role.name.endsWith(m.marketName)) await role.setName(role.name.includes(previousName) ? role.name.replace(previousName, m.marketName) : m.marketName, `/market rename by ${by}`).catch((err) => lines.push(`⚠️ Could not rename the role: ${err.message || err}`));
    }

    if (fromBoard) return lines;
    const os = await postBlitzMove({ market: previousName, name: newName || null, location: location || null });
    if (os.ok && os.moved) lines.push(`✅ fibersales.co/blitzes updated: **${os.blitz?.name}**${os.blitz?.location ? ` · ${os.blitz.location}` : ''}.`);
    else if (os.ok) lines.push(`ℹ️ No blitz named **${previousName}** on fibersales.co/blitzes. Edit it there if one exists.`);
    else if (!os.disabled) lines.push(`⚠️ fibersales.co not updated (${os.message}). Edit the blitz on /blitzes.`);
    return lines;
  }
}

/** Owner-approved crew move, run once per data volume (Baton Rouge crew to Slidell, 2026-10-19). Result goes to #pulse-log. */
async function moveOnce(key, query, opts) {
  const st = joinMatch.load();
  if (st.moved?.[key]) return;
  const guild = client.guilds.cache.get(process.env.GUILD_ID) || client.guilds.cache.first();
  if (!guild) return;
  const lines = await renameMarketEverywhere(guild, { query, ...opts, by: 'owner request' });
  const st2 = joinMatch.load(); st2.moved = { ...(st2.moved || {}), [key]: new Date().toISOString() }; joinMatch.save(st2);
  await notifyLog(guild, ['🚚 Crew moved', ...lines].join('\n'));
}

/** Owner-approved new blitz chat, run once per data volume (2026-11-09: Asheboro + St. Charles). Same result as
 *  /market create run in a fresh channel: market (name = blitz card name), role, channel under BLITZES locked to the
 *  role from the first second (never inherits the category). An existing exact-name market's old chat is reopened
 *  instead (history kept). The 15-min seat pass then puts everyone on the card into it. */
/** Owner 2026-11-20, once per data volume: #jacksonville-nc was still filed under the old Michigan market, so its board said
 *  "Michigan" and the Jacksonville NC market had no chat. Move the chat to Jacksonville NC and lock it to that crew. */
async function connectChannelOnce(key, channelId, marketId) {
  const st = joinMatch.load();
  if (st.moved?.[key]) return;
  const guild = client.guilds.cache.get(process.env.GUILD_ID) || client.guilds.cache.first();
  if (!guild) return;
  const ch = guild.channels.cache.get(channelId) || (await guild.channels.fetch(channelId).catch(() => null));
  if (!ch) return notifyLog(guild, `⚠️ Chat move ${key}: channel not found, nothing changed.`);
  const { market, removedFrom } = connectChannelToMarket({ channel: ch, marketId, connectedBy: 'owner request' });
  const lock = await applyMarketChannelLock(ch, market, guild, client.user.id, marketAccessOpts()).catch((err) => ({ ok: false, err }));
  const st2 = joinMatch.load(); st2.moved = { ...(st2.moved || {}), [key]: new Date().toISOString() }; joinMatch.save(st2);
  await seatFromBlitzBoard(guild).catch(() => null);
  await notifyLog(guild, [`🔗 #${ch.name} now belongs to **${market.marketName}**${removedFrom ? ` (was ${removedFrom})` : ''}.`, lock?.ok ? 'Locked to the crew role.' : `⚠️ Lock failed: ${lock?.err?.message || 'unknown'}`].join(' '));
}

/** Owner 2026-12-09: Michigan gives up the old "jacksonville" id so DLO's chat can be #jacksonville. Once; refuses if the
 *  market was renamed or the new id is taken, and says so in #pulse-log. */
async function changeMarketIdOnce(key, oldId, newId, expectName) {
  const st = joinMatch.load();
  if (st.moved?.[key]) return;
  const guild = client.guilds.cache.get(process.env.GUILD_ID) || client.guilds.cache.first();
  if (!guild) return;
  const res = changeMarketId(oldId, newId, expectName);
  const st2 = joinMatch.load(); st2.moved = { ...(st2.moved || {}), [key]: new Date().toISOString() }; joinMatch.save(st2);
  await notifyLog(guild, res.ok ? `🔁 ${expectName} market id is now \`${newId}\` (was \`${oldId}\`). People, chats and deals stay the same.` : `⚠️ ${expectName} market id not changed: ${res.reason}.`);
}

async function createMarketOnce(key, { marketName, city, state, isp = 'T-Fiber' }) {
  const st = joinMatch.load();
  if (st.moved?.[key]) return;
  const guild = client.guilds.cache.get(process.env.GUILD_ID) || client.guilds.cache.first();
  if (!guild) return;
  const { lines } = await openBlitzChat(guild, { marketName, city, state, isp, by: 'owner request' });
  const st2 = joinMatch.load(); st2.moved = { ...(st2.moved || {}), [key]: new Date().toISOString() }; joinMatch.save(st2);
  await seatFromBlitzBoard(guild).catch((err) => lines.push(`⚠️ Seat pass failed: ${err.message || err}`));
  await notifyLog(guild, ['🆕 New blitz chat', ...lines].join('\n'));
}

/** Market + role + a chat under BLITZES locked to the role from the first second (createMarketOnce and the board
 *  sync). marketId given = that market (the board passes its own); else an exact-name market is reused. A market
 *  whose old chat still exists gets it reopened, history kept. The topic is always crewTopic(). */
async function openBlitzChat(guild, { marketName, marketId = null, city = null, state = null, isp = null, by }) {
  await guild.channels.fetch().catch(() => null);
  const F = PermissionsBitField.Flags;
  const blitzes = guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && /^blitzes$/i.test(c.name));
  let market;
  if (marketId) market = listMarkets().find((m) => m.marketId === marketId) || addMarket({ marketName, marketId, isp, createdBy: by }).market;
  else {
    const found = resolveMarket(marketName);
    market = found && found.matchedBy !== 'fuzzy' ? found.market : addMarket({ marketName, isp, createdBy: by }).market;
  }
  updateMarket(market.marketId, { marketName, active: true, ...(isp ? { isp } : {}), ...(city ? { city } : {}), ...(state ? { state } : {}) });
  await ensureMarketRole(guild, resolveMarket(market.marketId).market);
  const location = [city, state].filter(Boolean).join(', ');
  const where = location ? ` (${location})` : '';
  const topic = boardSync.crewTopic({ city, state }, requiresTfiberProof({ speeds: ['1gig'], marketName, marketId: market.marketId, marketIsp: isp || market.isp }));
  const lines = [];
  let ch = null;
  for (const id of resolveMarket(market.marketId).market.channelIds || []) {
    ch = guild.channels.cache.get(id) || (await guild.channels.fetch(id).catch(() => null));
    if (ch) break;
  }
  if (ch) {
    if (blitzes && ch.parentId !== blitzes.id) await ch.setParent(blitzes.id, { lockPermissions: false, reason: `reopened for ${marketName} (${by})` });
    lines.push(`✅ Reopened #${ch.name} for **${marketName}**${where}, history kept.`);
  } else {
    ch = await guild.channels.create({
      name: normalizeMarketId(marketName), type: ChannelType.GuildText, parent: blitzes?.id, topic,
      permissionOverwrites: [
        { id: guild.roles.everyone.id, deny: [F.ViewChannel] },
        { id: client.user.id, allow: [F.ViewChannel, F.SendMessages, F.ReadMessageHistory, F.ManageChannels, F.ManageRoles, F.ManageMessages] },
      ],
      reason: `New blitz ${marketName} (${by})`,
    });
    connectChannelToMarket({ channel: ch, marketId: market.marketId, connectedBy: by });
    lines.push(`✅ Created #${ch.name} for **${marketName}**${where}.`);
  }
  await applyMarketChannelLock(ch, resolveMarket(market.marketId).market, guild, client.user.id, marketAccessOpts());
  // Always written: a reopened chat still carried its "Archived <date>." topic (#birmingham, Danny 12/11).
  if ((ch.topic || '') !== topic) await ch.setTopic(topic).catch(() => null);
  return { market: resolveMarket(market.marketId).market, ch, lines };
}

/** Every crew chat under BLITZES carries crewTopic(); set only when it differs (Discord allows 2 topic edits per
 *  10 minutes). Chats under ARCHIVE are never touched. (Danny 12/11) */
async function syncCrewTopics(guild) {
  const blitzes = guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && /^blitzes$/i.test(c.name));
  if (!blitzes) return;
  for (const m of listMarkets()) {
    for (const id of m.channelIds || []) {
      const ch = guild.channels.cache.get(id);
      if (!ch || ch.parentId !== blitzes.id || typeof ch.setTopic !== 'function') continue;
      const topic = boardSync.crewTopic(m, channelNeedsTfiberProofContext(ch));
      if ((ch.topic || '') !== topic) await ch.setTopic(topic, 'crew chat topic').catch((err) => console.error(`[topic] #${ch.name}: ${err?.message || err}`));
    }
  }
}

const MOVE_BTN = 'pulse:move:';

/** The chat side of an archived card: its channel(s) go under ARCHIVE with an "Archived <date>." topic.
 *  Roles and members untouched (same as #pampa 10/28, #grand-rapids 10/15). */
async function archiveMarketChat(guild, { name, location, why }, activeCards = null) {
  const resolved = resolveMarket(name);
  if (!resolved) return []; // no Discord market for this card (Pennsylvania, Grand Rapids Team 2): nothing to move
  const archive = guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && /^archive$/i.test(c.name));
  const stamp = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });
  const lines = [];
  for (const id of resolved.market.channelIds || []) {
    const ch = guild.channels.cache.get(id) || (await guild.channels.fetch(id).catch(() => null));
    if (!ch) continue;
    if (!archive) { lines.push(`⚠️ No ARCHIVE category, #${ch.name} left where it is.`); continue; }
    if (ch.parentId === archive.id) continue; // already there (moved by hand earlier): stay silent
    const liveCard = liveCardForChat({ channelName: ch.name, channelId: ch.id, archivingMarketId: resolved.market.marketId, markets: listMarkets(), activeCards });
    if (liveCard) { lines.push(`⚠️ Kept #${ch.name} where it is: the **${liveCard}** card is still active (it was also filed under ${name}).`); continue; }
    const ok = await ch.setParent(archive.id, { lockPermissions: false, reason: `blitz lifecycle: ${why}` }).then(() => true)
      .catch((err) => { lines.push(`⚠️ Could not move #${ch.name}: ${err.message || err}`); return false; });
    if (!ok) continue;
    await ch.setTopic(`Archived ${stamp}. ${String(ch.topic || '').split('. ')[0] || location || name}.`).catch(() => null);
    lines.push(`📦 **${name}**${location ? ` (${location})` : ''} archived: ${why}. #${ch.name} is under ARCHIVE, history and people untouched.`);
  }
  return lines;
}

/** Daily blitz lifecycle (owner 2026-10-29). The OS judges every card against its own carrier's orders and
 *  archives the ones that are over; this is the Discord half. Archived card -> chat under ARCHIVE. Ended but
 *  still selling -> one line for the owner. Crew clearly selling in another city -> a one-tap rename button,
 *  never automatic (the owner declined and then asked for the same move on consecutive days). Once per ET day:
 *  at boot, else the first tick after 9 AM ET. Results go to #pulse-log. */
async function runBlitzLifecycle(trigger) {
  const et = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const day = et.toISOString().slice(0, 10);
  const st = joinMatch.load();
  if (st.lifecycleDay === day) return;
  if (trigger !== 'boot' && et.getHours() !== 9) return;
  const guild = client.guilds.cache.get(process.env.GUILD_ID) || client.guilds.cache.first();
  if (!guild) return;
  const out = await postBlitzLifecycle();
  if (!out.ok) { if (!out.disabled) console.error(`[lifecycle] ${out.message || 'failed'}`); return; }
  st.lifecycleDay = day; st.lifecycle = st.lifecycle || { proposed: {} }; joinMatch.save(st);
  const lines = [];
  for (const v of out.verdicts) {
    if (v.kind === 'archive') lines.push(...(await archiveMarketChat(guild, v, out.activeCards)));
    else if (v.kind === 'extend') lines.push(`⏳ **${v.name}** ended ${v.endDate} but the crew sold ${v.soldAfter} since. Extend it on fibersales.co/blitzes, or it archives on ${v.archivesOn} if they stop selling.`);
  }
  if (lines.length) await notifyLog(guild, ['🗂️ Blitz lifecycle', ...lines].join('\n'));
  const ch = pulseLogChannel(guild);
  for (const v of out.verdicts.filter((x) => x.kind === 'move')) {
    const key = `${v.name}>${v.city}, ${v.state}`;
    if (Date.now() - Date.parse(st.lifecycle.proposed[key] || 0) < 7 * 86400000) continue; // asked this week already
    st.lifecycle.proposed[key] = new Date().toISOString(); joinMatch.save(st);
    if (!ch) continue;
    await ch.send({
      content: `🚚 **${v.name}** crew sold ${v.n} of ${v.total} this week in **${v.city}, ${v.state}**, not ${v.location || 'its card location'}.`,
      components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`${MOVE_BTN}${v.name}|${v.city}|${v.state}`).setLabel(`Move ${v.name} to ${v.city}, ${v.state}`).setStyle(ButtonStyle.Primary))],
      allowedMentions: { parse: [] },
    }).catch((err) => console.error('[lifecycle] propose:', err.message || err));
  }
  console.log(`[lifecycle] ${trigger}: ${out.verdicts.length} verdicts, ${out.archived} archived`);
}

/** /market cleanup — retire markets whose channel is gone.
 *  A market with no resolvable channel cannot receive deals, but it still clutters autocomplete
 *  and /market list, which is what made "which market do I pick?" hard. Safe to delete: logs carry
 *  their own marketName, so history keeps its label (see inferMarketForLog). Previews by default. */
async function handleMarketCleanup(interaction) {
  if (!canUseAdminCommands(interaction)) return denyAdmin(interaction);
  await interaction.deferReply({ ephemeral: true });
  const confirm = interaction.options.getBoolean('confirm') ?? false;

  const dead = [];
  const live = [];
  for (const m of listMarkets()) {
    const ids = m.channelIds || [];
    const resolvable = ids.filter((id) => interaction.guild.channels.cache.get(id));
    (resolvable.length ? live : dead).push({ m, had: ids.length });
  }

  if (!dead.length) {
    return interaction.editReply({ content: `Nothing to clean up — all ${live.length} market(s) have a live channel.` });
  }
  const list = dead.map((d) => `• **${d.m.marketName}** (\`${d.m.marketId}\`)${d.had ? ` — channel gone` : ' — never had a channel'}`).join('\n');
  if (!confirm) {
    return interaction.editReply({
      content: [`Would delete **${dead.length}** market(s) with no live channel:`, list, '',
        `Keeping: ${live.map((l) => `**${l.m.marketName}**`).join(', ')}`, '',
        'Run again with `confirm:true` to delete. Past deals keep their market name either way.'].join('\n'),
    });
  }
  const done = [], failed = [];
  for (const d of dead) {
    try { deleteMarket(d.m.marketId); done.push(d.m.marketName); }
    catch (err) { failed.push(`${d.m.marketName} (${err.message || err})`); }
  }
  await interaction.editReply({
    content: [`✅ Deleted ${done.length} dead market(s): ${done.join(', ')}`,
      failed.length ? `⚠ Failed: ${failed.join('; ')}` : '',
      `Still live: ${live.map((l) => `**${l.m.marketName}**`).join(', ')}`].filter(Boolean).join('\n'),
  });
}

/**
 * Single authorization gate for every /market subcommand.
 *
 * Per-subcommand tiers live in command-policy.js — `/market list` is a harmless read while
 * `/market cleanup` deletes market records, so one tier for the whole command was wrong.
 * Manager scope is checked against the ASSIGNMENT RECORD, never against the Discord roles the
 * caller happens to hold: roles are a mutable cache that can be hand-edited or left stale.
 */
/**
 * OWNER-only manager authority management. Keyed on immutable Discord user ids.
 * Guarded upstream by command-policy (tier OWNER) — these never run for a manager.
 */
async function handleManagerAuthority(interaction, sub) {
  await interaction.deferReply({ ephemeral: true });
  const user = interaction.options.getUser('user');
  const marketId = interaction.options.getString('market');
  const audit = (result, detail) => console.log(auditLine({
    actorId: interaction.user.id, action: `market.${sub}`, marketId, targetUserId: user?.id ?? null, result, detail,
  }));

  try {
    if (sub === 'manager-markets') {
      const markets = marketAssignments.getManagerMarkets(user.id);
      // Flag stale authority for the Owner: an assignment held by someone who has left, or who no
      // longer holds Manager, is inert but still on record and needs removing by hand.
      const m = await interaction.guild.members.fetch(user.id).catch(() => null);
      const mgrRole = pulseConfig.managerRoleId();
      const stale = !m
        ? '⚠ This user has **left the server** — their assignments are stale. Remove with `/market manager-remove`.'
        : (mgrRole && !m.roles.cache.has(mgrRole))
          ? '⚠ This user no longer holds the **Manager** role, so these assignments grant nothing.'
          : null;
      audit('OK', `${markets.length} market(s)${stale ? ' STALE' : ''}`);
      return interaction.editReply({
        content: markets.length
          ? [`<@${user.id}> \`${user.id}\` manages **${markets.length}** market(s):`, `• ${markets.join('\n• ')}`, stale].filter(Boolean).join('\n')
          : [`<@${user.id}> has **no** market assignments on record.`, stale].filter(Boolean).join('\n'),
      });
    }

    if (sub === 'manager-list') {
      const market = listMarkets().find((m) => m.marketId === normalizeMarketId(marketId) || m.marketName === marketId);
      if (!market) { audit('DENIED', 'unknown market'); return interaction.editReply({ content: `No market matches \`${marketId}\`.` }); }
      const ids = Array.isArray(market.managerUserIds) ? market.managerUserIds : [];
      const mgrRole = pulseConfig.managerRoleId();
      // Stale rows must be VISIBLE to the Owner — an assignment held by someone who left, or who
      // lost the Manager role, is exactly what needs cleaning up and is invisible otherwise.
      const rendered = [];
      for (const id of ids) {
        const m = await interaction.guild.members.fetch(id).catch(() => null);
        if (!m) rendered.push(`<@${id}> \`${id}\` — ⚠ **left the server** (stale)`);
        else if (mgrRole && !m.roles.cache.has(mgrRole)) rendered.push(`<@${id}> \`${id}\` — ⚠ no longer holds Manager (stale)`);
        else rendered.push(`<@${id}> \`${id}\``);
      }
      audit('OK', `${ids.length} manager(s)`);
      return interaction.editReply({
        content: ids.length
          ? `**${market.marketName}** is managed by:\n• ${rendered.join('\n• ')}`
          : `**${market.marketName}** has **no** managers assigned. Nobody can run scoped commands for it.`,
      });
    }

    // manager-remove must work when the target has LEFT or lost the Manager role — those are
    // precisely the assignments that need clearing. Requiring a resolvable member here would make
    // stale rows permanently unremovable.
    const member = await interaction.guild.members.fetch(user.id).catch(() => null);
    if (sub === 'manager-add') {
      if (!member) { audit('DENIED', 'not in guild'); return interaction.editReply({ content: `<@${user.id}> is not in this server.` }); }
      if (member.user.bot) { audit('DENIED', 'bot'); return interaction.editReply({ content: 'Bots cannot hold market authority.' }); }
    }

    const before = marketAssignments.getManagerMarkets(user.id);

    if (sub === 'manager-add') {
      // Authority without the Manager role is inert — they still could not reach a manager command.
      const mgrRole = pulseConfig.managerRoleId();
      if (mgrRole && member && !member.roles.cache.has(mgrRole)) {
        audit('DENIED', 'target lacks Manager role');
        return interaction.editReply({ content: `<@${user.id}> does not hold the **Manager** role, so this authority would do nothing. Give them Manager first.` });
      }
      if (before.includes(normalizeMarketId(marketId))) {
        audit('OK', 'idempotent');
        return interaction.editReply({ content: `Already assigned — <@${user.id}> manages **${marketId}**. No change.` });
      }
      const r = marketAssignments.addManagerMarketAssignment(user.id, marketId);
      // The record is the authority, but it is inert until Discord matches it. Reconcile here so
      // the manager can actually SEE the channel — otherwise the assignment silently grants
      // command scope with no visibility, which looks like a broken permission.
      const recon = await marketAssignments.reconcileMemberMarketRoles(interaction.guild, user.id).catch((e) => ({ error: e.message }));
      audit('OK', `before=${before.length} after=${r.markets.length}`);
      return interaction.editReply({
        content: [`✅ <@${user.id}> now manages **${r.marketName}**.`,
          `Before: ${before.length ? before.join(', ') : '(none)'}`,
          `After:  ${r.markets.join(', ')}`,
          recon?.error ? `⚠ Role sync failed (${recon.error}) — run \`/market sync\`.`
            : `Roles: +${recon.add?.length ?? 0} / -${recon.remove?.length ?? 0}`].join('\n'),
      });
    }

    if (sub === 'manager-remove') {
      const r = marketAssignments.removeManagerMarketAssignment(user.id, marketId);
      // Reconcile so the Discord role goes with the record. Without this the person keeps channel
      // visibility they are no longer authorised for, which is the worse half of the failure.
      const recon = await marketAssignments.reconcileMemberMarketRoles(interaction.guild, user.id).catch((e) => ({ error: e.message }));
      audit('OK', `before=${before.length} after=${r.remaining.length}`);
      return interaction.editReply({
        content: [`✅ Removed <@${user.id}> from **${r.marketName}**.`,
          `Before: ${before.length ? before.join(', ') : '(none)'}`,
          `After:  ${r.remaining.length ? r.remaining.join(', ') : '(none)'} — other markets untouched.`,
          recon?.error ? `⚠ Role sync failed (${recon.error}) — run \`/market sync\`.`
            : `Roles: +${recon.add?.length ?? 0} / -${recon.remove?.length ?? 0}`].join('\n'),
      });
    }
    return interaction.editReply({ content: 'Unknown manager subcommand.' });
  } catch (err) {
    audit('ERROR', String(err?.message || err).slice(0, 120));
    return interaction.editReply({ content: `Failed: ${err?.message || err}` }).catch(() => {});
  }
}

/**
 * /admin readiness — the gate before MANAGER_SCOPING_ENABLED=true.
 *
 * Deliberately a slash command rather than a script: assessScopeReadiness reads the market records,
 * which live on Railway's /data volume. Run anywhere else it reports on a stale local file and is
 * worse than useless, because it looks authoritative.
 */
async function handleAdminReadiness(interaction) {
  await interaction.deferReply({ ephemeral: true });
  const guild = interaction.guild;
  await guild.members.fetch().catch(() => null);

  const mgrRoleId = pulseConfig.managerRoleId();
  const mgrRole = mgrRoleId ? guild.roles.cache.get(mgrRoleId) : null;
  const guildMembers = new Map(
    guild.members.cache.map((m) => [m.id, { bot: m.user.bot, hasManagerRole: Boolean(mgrRole && m.roles.cache.has(mgrRole.id)) }]),
  );
  const markets = listMarkets();
  const scopingOn = pulseConfig.managerScopingEnabled();
  const r = assessScopeReadiness({
    guildMembers, markets,
    managerRoleIdValid: Boolean(mgrRole) && pulseConfig.isHealthy(),
    activated: scopingOn,   // after activation, one departed assignee warns instead of blocking
  });

  const tick = (ok) => (ok ? '✅' : '❌');
  const lines = [
    `**Scope readiness** — scoping is currently **${scopingOn ? 'ON' : 'OFF (Stage A hold)'}**`,
    '',
    `${tick(Boolean(mgrRole))} MANAGER_ROLE_ID valid${mgrRole ? ` — \`${mgrRole.name}\`` : ' — unresolved'}`,
    `${tick(pulseConfig.isHealthy())} configuration healthy`,
    `${tick(!isStoreCorrupt())} assignment store readable`,
    `${tick(r.assignedMarkets > 0)} markets with a manager: **${r.assignedMarkets}/${r.activeMarkets}**`,
    `${tick(!r.errors.some((e) => e.includes('no longer in the guild')))} every assignee is still in the server`,
    `${tick(!r.errors.some((e) => e.includes('is a bot')))} no bot holds authority`,
    '',
    ...markets.filter((m) => m.active !== false).map((m) => {
      const ids = m.managerUserIds || [];
      return `• \`${m.marketId}\` — ${ids.length ? ids.map((i) => `<@${i}>`).join(', ') : '**no manager**'}`;
    }),
  ];
  if (r.warnings.length) lines.push('', '**Warnings**', ...r.warnings.map((w) => `⚠ ${w}`));
  if (r.errors.length) lines.push('', '**Errors**', ...r.errors.map((e) => `✗ ${e}`));
  if (r.remediation?.length) lines.push('', '**Fix with**', ...r.remediation.map((c) => `\`${c}\``));
  lines.push('', r.ready
    ? '✅ **READY** — safe to set `MANAGER_SCOPING_ENABLED=true` in Railway.'
    : '❌ **NOT READY** — do not enable scoping yet.');

  await interaction.editReply({ content: lines.join('\n').slice(0, 1900), allowedMentions: { parse: [] } });
}

async function handleMarketRouter(interaction) {
  const sub = interaction.options.getSubcommand();
  const marketId = interaction.options.getString('market') ?? null;
  const isOwner = canUseOwnerCommands(interaction);
  const isManagerTier = canUseAdminCommands(interaction);

  const decision = authorizeMarketCommand({
    userId: interaction.user.id, isOwner, isManagerTier, subcommand: sub, marketId,
    scopingEnabled: pulseConfig.managerScopingEnabled(),
  });

  console.log(auditLine({
    actorId: interaction.user.id,
    action: `market.${sub}`,
    marketId,
    targetUserId: interaction.options.getUser?.('rep')?.id ?? null,
    result: decision.ok ? 'ALLOWED' : 'DENIED',
    detail: decision.ok ? decision.reason : decision.reason.slice(0, 120),
  }));

  if (!decision.ok) {
    const reply = { content: `🚫 ${decision.reason}`, ephemeral: true };
    return interaction.deferred || interaction.replied
      ? interaction.editReply(reply).catch(() => {})
      : interaction.reply(reply).catch(() => {});
  }

  if (sub.startsWith('manager-')) return handleManagerAuthority(interaction, sub);
  if (sub === 'create') return handleMarketCreate(interaction);
  if (sub === 'add') return handleMarketAdd(interaction);
  if (sub === 'rename') return handleMarketRename(interaction);
  if (sub === 'cleanup') return handleMarketCleanup(interaction);
  if (sub === 'remove') return handleAdminUnassignRep(interaction);
  if (sub === 'list') return handleAdminListMarkets(interaction);
  if (sub === 'status') return handleAdminMarketStatus(interaction);
  if (sub === 'sync') return handleAdminSyncPermissions(interaction);
  return interaction.reply({ content: 'Unknown /market subcommand.', ephemeral: true });
}

async function handleAdminAssignRep(interaction) {
  if (!canUseAdminCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }
  if (!(await safeDeferEphemeral(interaction))) return;
  const rep = interaction.options.getUser('rep', true);
  const marketId = interaction.options.getString('market_id', true);
  try {
    const { market, roleId } = await assignRepToMarket(
      interaction.guild,
      rep.id,
      marketId,
      marketAccessOpts(),
    );
    const cardText = await seatOnMarketCard(market.marketId, rep.id);
    await notifyLog(interaction.guild, `✋ <@${rep.id}> added to the ${market.marketName} channel by hand (by ${interaction.member?.displayName || interaction.user.username}). ${cardText}`);
    await interaction.editReply({
      content: [
        `Assigned <@${rep.id}> to **${market.marketName}**.`,
        `Role: <@&${roleId}>`,
        'They can only see channels locked to this market (other market channels are hidden).',
        '_Do not add reps to a generic role that can see all deal channels._',
      ].join('\n'),
    });
  } catch (err) {
    const msg =
      err.code === 'MARKET_NOT_FOUND' ? err.message : `Could not assign rep: ${err.message || err}`;
    await interaction.editReply({ content: msg });
  }
}

async function handleAdminUnassignRep(interaction) {
  if (!canUseAdminCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }
  if (!(await safeDeferEphemeral(interaction))) return;
  const rep = interaction.options.getUser('rep', true);
  try {
    const { removed } = await unassignRepFromMarkets(interaction.guild, rep.id);
    await interaction.editReply({
      content: removed.length
        ? `Removed <@${rep.id}> from ${removed.length} market role(s). They will no longer see locked market channels.`
        : `<@${rep.id}> had no Pulse market roles.`,
    });
  } catch (err) {
    await interaction.editReply({ content: `Could not unassign rep: ${err.message || err}` });
  }
}

async function handleAdminSyncPermissions(interaction) {
  if (!canUseAdminCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }
  if (!(await safeDeferEphemeral(interaction))) return;
  try {
    const results = await syncAllMarketChannelPermissions(
      interaction.guild,
      client.user.id,
      marketAccessOpts(),
    );
    await interaction.editReply({
      content: [
        '**Market channel permissions synced.**',
        `Locked **${results.ok}** channel(s).`,
        results.failed.length
          ? `Failed: ${results.failed.slice(0, 5).map((f) => f.channelId || f.marketId).join(', ')}${results.failed.length > 5 ? '…' : ''}`
          : null,
        '_Reps need `/admin assign-rep` — adding them to the server alone does not assign a market._',
      ]
        .filter(Boolean)
        .join('\n'),
    });
  } catch (err) {
    await interaction.editReply({ content: `Sync failed: ${err.message || err}` });
  }
}

async function handleAdminMarketStatus(interaction) {
  if (!canUseAdminCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }
  await interaction.deferReply({ ephemeral: true });
  const channel = optionChannelOrCurrent(interaction);
  const market = marketForChannel(channel);
  await interaction.editReply({
    content: [
      `Channel: <#${channel?.id || interaction.channelId}>`,
      market
        ? `Market: ${market.marketName} (${market.marketId})`
        : 'Market: Unassigned',
    ].join('\n'),
  });
}

async function handleMarkets(interaction) {
  await interaction.deferReply();
  const data = await readLeaderboard();
  const scope = await boardScope.viewerScope(interaction.user.id, isOwnerViewer(interaction.user.id, interaction.member));
  await interaction.editReply({ content: '', embeds: [asCard(buildMarketsBoardContent(data, scope))] });
}

async function handleAdminStatus(interaction) {
  if (!canUseAdminCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }
  await interaction.deferReply({ ephemeral: true });
  const data = await readLeaderboard();
  const approvedChannelsCount = approvedChannelsForGuild(interaction.guild).filter((c) => c.active).length;
  const snapshot = buildAdminStatusSnapshot(data, {
    approvedChannelsCount,
    tz: getTimeZone(),
  });

  await interaction.editReply({
    content: [
      'Pulse Bot Status',
      '',
      `Bot online: ${client.isReady() ? 'yes' : 'no'}`,
      `Current weekId: ${snapshot.weekId == null ? 'unknown' : snapshot.weekId}`,
      `Total logged deals: ${snapshot.totalDeals}`,
      `Today's deals: ${snapshot.todayDeals}`,
      `This week's deals: ${snapshot.weeklyDeals}`,
      `Approved blitz channels: ${snapshot.approvedChannelsCount}`,
      `Storage mode: ${snapshot.storageMode}`,
      `Last weekly reset: ${snapshot.lastWeeklyResetAt || 'not recorded'}`,
      `Timezone: ${snapshot.timezone}`,
    ].join('\n'),
  });
}

async function handleAdminStats(interaction) {
  if (!canUseAdminCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }
  await interaction.deferReply({ ephemeral: true });

  const data = await readLeaderboard();
  const logs = approvedDealLogs(activeDealLogs(data));
  const todayLogs = filterToday(logs, getTimeZone());
  const weekLogs = filterByWeekId(logs, data.metadata.weekId);
  const topRep = phase3Rows(todayLogs)[0];
  const blitzCounts = new Map();
  for (const log of todayLogs) {
    const blitz = titleCaseBlitzName(log.blitzName || log.channelName);
    blitzCounts.set(blitz, (blitzCounts.get(blitz) || 0) + 1);
  }
  const topBlitz = [...blitzCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];

  await interaction.editReply({
    content: [
      'Admin Stats',
      '',
      `Total deals today: ${todayLogs.length}`,
      `Total deals this week: ${weekLogs.length}`,
      `Total all-time deals: ${logs.length}`,
      `Active approved channels: ${approvedChannelsForGuild(interaction.guild).filter((c) => c.active).length}`,
      `Top rep today: ${topRep ? `${topRep.displayName} (${topRep.total})` : 'None'}`,
      `Top blitz today: ${topBlitz ? `${topBlitz[0]} (${topBlitz[1]})` : 'None'}`,
    ].join('\n'),
  });
}

async function handleAdminExportCsv(interaction) {
  if (!canUseOwnerCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }
  await interaction.deferReply({ ephemeral: true });

  const data = await readLeaderboard();
  await interaction.editReply({
    content: 'CSV export attached.',
    files: [adminCsvAttachment(data)],
  });
}

function resolveAdminSubcommand(interaction) {
  let sub = null;
  try {
    sub = interaction.options.getSubcommand(false);
  } catch {
    return null;
  }
  if (!sub) return null;
  const aliases = {
    assign_rep: 'assign-rep',
    unassign_rep: 'unassign-rep',
    sync_permissions: 'sync-permissions',
    delete_market: 'delete-market',
    edit_market: 'edit-market',
  };
  return aliases[sub] || sub;
}

async function handleAdmin(interaction) {
  const subcommand = resolveAdminSubcommand(interaction);
  console.log('[Pulse] /admin subcommand:', subcommand || '(none)');
  if (!subcommand) {
    return interaction.reply({
      content: 'Pick an admin action from the list (e.g. **assign-rep**, **sync-permissions**).',
      ephemeral: true,
    });
  }
  if (subcommand === 'add-market') return handleAdminAddMarket(interaction);
  if (subcommand === 'edit-market') return handleAdminEditMarket(interaction);
  if (subcommand === 'list-markets') return handleAdminListMarkets(interaction);
  if (subcommand === 'delete-market') return handleAdminDeleteMarket(interaction);
  if (subcommand === 'connect-channel') return handleAdminConnectChannel(interaction);
  if (subcommand === 'market-status') return handleAdminMarketStatus(interaction);
  if (subcommand === 'add-channel') return handleAdminAddChannel(interaction);
  if (subcommand === 'remove-channel') return handleAdminRemoveChannel(interaction);
  if (subcommand === 'list-channels') return handleAdminListChannels(interaction);
  if (subcommand === 'readiness') return handleAdminReadiness(interaction);
  if (subcommand === 'status') return handleAdminStatus(interaction);
  if (subcommand === 'stats') return handleAdminStats(interaction);
  if (subcommand === 'export-csv') return handleAdminExportCsv(interaction);
  if (subcommand === 'assign-rep') return handleAdminAssignRep(interaction);
  if (subcommand === 'unassign-rep') return handleAdminUnassignRep(interaction);
  if (subcommand === 'sync-permissions') return handleAdminSyncPermissions(interaction);
  console.warn('[Pulse] Unknown admin subcommand:', subcommand);
  return interaction.reply({
    content: `Unknown admin subcommand: \`${subcommand || 'none'}\`. Redeploy commands and restart the bot.`,
    ephemeral: true,
  });
}

async function handleExport(interaction) {
  if (!canUseOwnerCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }

  await interaction.deferReply();
  const data = await readLeaderboard();

  await interaction.editReply({
    content: 'CSV export attached.',
    files: [adminCsvAttachment(data)],
  });
}

async function handleApproveBlitz(interaction) {
  if (!canUseAdminCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }
  await interaction.deferReply({ ephemeral: true });

  if (!interaction.channel || !('name' in interaction.channel) || !interaction.channel.name) {
    await interaction.editReply({ content: 'Run this inside the blitz deal channel you want to approve.' });
    return;
  }

  const blitzName = titleCaseBlitzName(blitzFromChannelName(interaction.channel.name));
  const result = approveDealChannel(interaction.channel, interaction.user.id, blitzName);

  await interaction.editReply({
    content: [
      result.alreadyApproved ? 'Already approved.' : 'Blitz channel approved.',
      `Channel: <#${result.channel.id}>`,
      `Leaderboard: ${blitzName}`,
      '',
      'Reps can log deals here now. Leaderboards will use this channel automatically.',
    ].join('\n'),
  });
}

async function handleUnapproveBlitz(interaction) {
  if (!canUseAdminCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }
  await interaction.deferReply({ ephemeral: true });

  await backupAndLogAction({
    action: 'unapprove-blitz',
    actorId: interaction.user.id,
    actorName: interaction.member?.displayName || interaction.user.username,
    targetFilePath: APPROVED_CHANNELS_PATH,
    details: { source: 'legacy-unapprove', channelId: interaction.channelId },
  });
  const removed = unapproveDealChannel(interaction.channelId);
  const marketRemoval = removeChannelFromMarket(interaction.channelId);
  await safeAppendActionLog({
    action: 'unapprove-blitz.completed',
    actorId: interaction.user.id,
    actorName: interaction.member?.displayName || interaction.user.username,
    details: {
      source: 'legacy-unapprove',
      channelId: interaction.channelId,
      removed,
      marketRemoved: marketRemoval.removed,
    },
  });
  await interaction.editReply({
    content: [
      removed ? 'This channel is no longer an approved blitz channel.' : 'This channel was not approved.',
      marketRemoval.removed ? `Market mapping removed from ${marketRemoval.market.marketName}.` : null,
    ].filter(Boolean).join('\n'),
  });
}

async function handleBlitzChannels(interaction) {
  if (!canUseAdminCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }
  await interaction.deferReply({ ephemeral: true });

  const channels = approvedChannelsForGuild(interaction.guild);
  await interaction.editReply({
    content: channels.length
      ? ['Approved blitz channels:', ...channels.map((c) => `• <#${c.id}> — ${c.blitzName}`)].join('\n')
      : 'No approved blitz channels yet. Run /admin add-channel inside a deal channel.',
  });
}

async function handleResetWeekly(interaction) {
  if (!canUseOwnerCommands(interaction)) {
    await denyAdmin(interaction);
    return;
  }

  await interaction.deferReply();
  const archivePath = path.join(__dirname, 'leaderboard_archive.json');
  const tz = getTimeZone();

  await backupAndLogAction({
    action: 'reset-weekly',
    actorId: interaction.user.id,
    actorName: interaction.member?.displayName || interaction.user.username,
    targetFilePath: DATA_PATH,
    details: { command: '/reset-weekly' },
  });

  let archiveEntry = null;

  await mutate(async (d) => {
    const currentWeekId = d.metadata.weekId;
    const weekLogs = filterByWeekId(activeDealLogs(d), currentWeekId);
    const { startYmd, endYmdExclusive } = getWeekWindow(new Date(), tz);

    archiveEntry = {
      archivedAt: new Date().toISOString(),
      weekId: currentWeekId,
      calendarWeek: { startYmd, endYmdExclusive, timeZone: tz },
      totalsByUser: aggregateUsers(weekLogs).map((u) => ({
        userId: u.userId,
        displayName: u.displayName,
        username: u.username,
        total: u.total,
        speeds: u.speeds,
        primaryBlitz: primaryBlitz(u),
      })),
      totalsByTeam: Object.fromEntries([...aggregateTeamWeekly(weekLogs).entries()].sort((a, b) => b[1] - a[1])),
    };

    let existing = [];
    try {
      const raw = await fs.readFile(archivePath, 'utf8');
      const parsed = JSON.parse(raw);
      existing = Array.isArray(parsed) ? parsed : [];
    } catch {
      existing = [];
    }

    existing.push(archiveEntry);
    await fs.writeFile(archivePath, JSON.stringify(existing, null, 2), 'utf8');

    d.metadata.weekId = currentWeekId + 1;
    d.metadata.lastWeeklyResetAt = archiveEntry.archivedAt;
    d.metadata.lastWeeklyResetBy = interaction.user.id;
    d.weeklyArchive = Array.isArray(d.weeklyArchive) ? d.weeklyArchive : [];
    d.weeklyArchive.push({ weekId: currentWeekId, archivedAt: archiveEntry.archivedAt });

    return d;
  });

  await interaction.editReply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.primary)
        .setTitle('Weekly board reset')
        .setDescription(
          [
            `Archived **week id ${archiveEntry.weekId}** to \`leaderboard_archive.json\`.`,
            `New active **week id ${archiveEntry.weekId + 1}** — weekly leaderboards now start from this id.`,
            '',
            '_All-time logs stay in `leaderboard.json`. Weekly views filter by `weekId`._',
          ].join('\n'),
        ),
    ],
  });

  await safeAppendActionLog({
    action: 'reset-weekly.completed',
    actorId: interaction.user.id,
    actorName: interaction.member?.displayName || interaction.user.username,
    details: {
      previousWeekId: archiveEntry.weekId,
      newWeekId: archiveEntry.weekId + 1,
      archivePath,
      archivedAt: archiveEntry.archivedAt,
    },
  });
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
  ],
  partials: [Partials.Channel],
});

// discord.js renamed 'ready' -> 'clientReady' partway through v14 and warns if you listen to the
// old name. Listen for BOTH so the boot sequence can't depend on which version Railway installs,
// with a latch because both fire in the versions that emit both — running startup twice would
// double-sync market permissions and double-register handlers.
let bootstrapped = false;
let tfiberProofMaintenanceStarted = false;
const onClientReady = async () => {
  if (bootstrapped) return;
  bootstrapped = true;
  const readyAt = Date.now();
  await bootstrap();
  replayOct19Hammond().catch((err) => console.error('[replay] oct19:', err?.message || err));
  logOct20AlexLile300().catch((err) => console.error('[fix] oct20 alex:', err?.message || err));
  connectChannelOnce('nov20-jacksonville-nc', '1570120883211870280', 'jacksonville-nc').catch((err) => console.error('[move]', err?.message || err));
  changeMarketIdOnce('dec09-michigan-id', 'jacksonville', 'michigan', 'Michigan').catch((err) => console.error('[move]', err?.message || err));
  moveOnce('oct19-slidell', 'Baton Rouge', { newName: 'Slidell', city: 'Slidell', state: 'LA' }).catch((err) => console.error('[move]', err?.message || err));
  // Owner 2026-10-29: the Slidell crew sells in Pensacola, FL (22 of 28 orders this week); then the daily lifecycle.
  moveOnce('oct29-pensacola', 'Slidell', { newName: 'Pensacola', city: 'Pensacola', state: 'FL' }).catch((err) => console.error('[move]', err?.message || err))
    .then(() => runBlitzLifecycle('boot')).catch((err) => console.error('[lifecycle] boot:', err?.message || err));
  // Owner 2026-11-09: Pensacola is done; Alex's half of the crew moves to St. Cloud, FL (card already renamed in the OS).
  moveOnce('nov09-st-cloud', 'Pensacola', { newName: 'St. Cloud', city: 'St. Cloud', state: 'FL' }).catch((err) => console.error('[move]', err?.message || err))
    .then(() => createMarketOnce('nov09-asheboro', { marketName: 'Asheboro', city: 'Asheboro', state: 'NC' }))
    .then(() => createMarketOnce('nov09-st-charles', { marketName: 'St. Charles', city: 'St. Charles', state: 'IL' }))
    // Owner 2026-11-09: the Benson crew sells only in Greensboro; card + chat become Greensboro (Jadin + Jacob added on the card).
    .then(() => moveOnce('nov09-greensboro', 'Benson', { newName: 'Greensboro', city: 'Greensboro', state: 'NC' }))
    // Owner 2026-11-11: DLO's crew gets its own chat; card renamed "Jacksonville NC" so the old July Florida
    // "Jacksonville" chat (Caleb + Henry's crew) stays separate.
    .then(() => createMarketOnce('nov11-jacksonville-nc', { marketName: 'Jacksonville NC', city: 'Jacksonville', state: 'NC' }))
    // Owner 2026-11-29: Caleb's new Cumming, GA card (renamed from "Top bullyz" so the chat is #cumming).
    .then(() => createMarketOnce('nov29-cumming', { marketName: 'Cumming', city: 'Cumming', state: 'GA' }))
    .catch((err) => console.error('[create-market]', err?.message || err));
  replayOct24Outage(readyAt).catch((err) => console.error('[replay] oct24 outage:', err?.message || err));
  fixOct29CalebHead().catch((err) => console.error('[fix] oct29 caleb:', err?.message || err));
};

/** ponytail: one-time replay (owner 2026-10-25). 181c715 shipped a syntax error (line 1599); Railway booted it
 *  2026-10-24 21:14Z and the bot crash-looped until this fix, so every rep post in deal channels in that window was
 *  never seen. Feeds them through onMessage oldest-first, up to the moment this boot went ready (later posts arrive
 *  live). Nothing in the window was processed, so nothing double-logs. Runs once per data volume; delete after Nov 1. */
async function replayOct24Outage(readyAt) {
  const st = joinMatch.load();
  if (st.replayed?.oct24Outage) return;
  const from = Date.parse('2026-10-24T21:14:00Z');
  let n = 0;
  for (const guild of client.guilds.cache.values()) {
    await guild.channels.fetch().catch(() => null);
    for (const ch of guild.channels.cache.values()) {
      if (!ch.isTextBased?.() || ch.isThread?.() || !isApprovedDealChannel(ch)) continue;
      const msgs = [];
      let before;
      for (let i = 0; i < 5; i++) {
        const page = await ch.messages.fetch({ limit: 100, ...(before ? { before } : {}) }).catch(() => null);
        if (!page?.size) break;
        msgs.push(...page.values()); before = page.last().id;
        if (page.last().createdTimestamp < from) break;
      }
      const missed = msgs.filter((m) => !m.author.bot && m.createdTimestamp >= from && m.createdTimestamp < readyAt).sort((a, b) => a.createdTimestamp - b.createdTimestamp);
      for (const m of missed) { await onMessage(m); n++; }
    }
  }
  const st2 = joinMatch.load(); st2.replayed = { ...(st2.replayed || {}), oct24Outage: new Date().toISOString() }; joinMatch.save(st2);
  console.log(`[replay] oct24 outage done: ${n} messages`);
}

/** ponytail: one-time replay (owner 2026-10-19) of today's #hammond posts the old code skipped:
 *  screenshot-only deals (William, Gabriel, Hudson, Don), follow-up screenshots (Mark, Hudson),
 *  typed install times (Gabriel, William), J_sales13's upgrade. Runs once per data volume; delete after Oct 20. */
async function replayOct19Hammond() {
  const st = joinMatch.load();
  if (st.replayed?.oct19) return;
  const channel = await client.channels.fetch('1560397497011015721').catch(() => null);
  if (!channel) return;
  const ids = ['1561784388834824282', '1561803683354771649', '1561804052315246622', '1561804353596035204', '1561804409967485040',
    '1561804712670662777', '1561815914960257144', '1561816715124412437', '1561819394575700128'];
  for (const id of ids) {
    const m = await channel.messages.fetch(id).catch(() => null);
    if (m) await onMessage(m);
  }
  const st2 = joinMatch.load(); st2.replayed = { ...(st2.replayed || {}), oct19: new Date().toISOString() }; joinMatch.save(st2);
  console.log('[replay] oct19 hammond done');
}
/** ponytail: one-time (owner approved 2026-10-20). Alex Lile's 2nd screenshot (TMO2026101974X0Z, Fiber 300, 1006 Lovett
 *  St) was glued onto his 2 Gig deal by the old code, so it never counted. Logs that one 300 deal on its own screenshot,
 *  linked to the already-corrected OS order. logSingleDeal skips it if a deal already exists for that message. Delete
 *  after Oct 22. */
async function logOct20AlexLile300() {
  const st = joinMatch.load();
  if (st.fixed?.oct20AlexLile300) return;
  const channel = await client.channels.fetch('1560397497011015721').catch(() => null);
  const message = channel ? await channel.messages.fetch('1562132507003068608').catch(() => null) : null;
  if (!message) return;
  await logSingleDeal({ message, channel, speed: '300mb', proofLine: '-# Proof received. Saved to fibersales.co.', proof: { orderId: 'cmvgv958p000408kwwzb6l6ok', tmoOrderId: 'TMO2026101974X0Z', status: 'ORDER_CREATED' } });
  const st2 = joinMatch.load(); st2.fixed = { ...(st2.fixed || {}), oct20AlexLile300: new Date().toISOString() }; joinMatch.save(st2);
  console.log('[fix] oct20 Alex Lile 300 logged');
}

/** ponytail: one-time (owner 2026-10-29). Caleb Head's #michigan screenshot (TMO20261029ZWNI1, 502 W Woodall St,
 *  10:22 AM CT) was attached to his still-open 10/28 5:37 PM "1g" request; the "1g" he typed six seconds later became a
 *  second deal with no proof. Puts the proof on today's deal, gives last night's deal its true state back (no TMO on
 *  file, review open), and fixes today's deal card. Delete after Nov 5. */
async function fixOct29CalebHead() {
  const st = joinMatch.load();
  if (st.fixed?.oct29CalebHead) return;
  const TODAY = '1793287331449_373653162042720266_0_7977c41d7860f';
  const LAST_NIGHT = '1793227042841_373653162042720266_0_bc0c56e874c668';
  const ORDER = { status: 'ORDER_CREATED', orderId: 'cmvtoz3z4000008l5aexhshwf', tmoOrderId: 'TMO20261029ZWNI1', missingFields: ['installationDate', 'installationTimeWindow'] };
  let channelId = null;
  await mutate((data) => {
    const state = ensureTfiberProofState(data);
    const today = (data.logs || []).find((l) => l.id === TODAY);
    const lastNight = (data.logs || []).find((l) => l.id === LAST_NIGHT);
    if (!today || !lastNight) return data;
    channelId = today.channelId;
    Object.assign(today, { tfiberProofStatus: ORDER.status, tfiberOsOrderId: ORDER.orderId, tfiberTmoOrderId: ORDER.tmoOrderId, tfiberProofResolvedAt: new Date().toISOString(), tfiberProofExpiresAt: null });
    delete state.pending[TODAY];
    Object.assign(lastNight, { tfiberProofStatus: 'NEEDS_REVIEW', tfiberOsOrderId: null, tfiberTmoOrderId: null, tfiberProofId: null, tfiberProofResolvedAt: null });
    state.pending[LAST_NIGHT] = pendingFromLog({
      logEntry: { ...lastNight, sourceMessageId: '1565132399011176559' },
      guildId: process.env.GUILD_ID || null,
      channelId: lastNight.channelId,
      result: { status: 'NEEDS_REVIEW' },
      now: new Date(lastNight.timestamp),
    });
    return data;
  });
  if (channelId) await updateDealPostProofLine({ channelId, messageId: '1565385268192608338' }, formatTfiberProofLine(ORDER));
  const st2 = joinMatch.load(); st2.fixed = { ...(st2.fixed || {}), oct29CalebHead: new Date().toISOString() }; joinMatch.save(st2);
  console.log(`[fix] oct29 Caleb Head: ${channelId ? 'proof moved to today\'s deal' : 'logs not found, nothing changed'}`);
}
client.once('clientReady', onClientReady);
client.once('ready', onClientReady);

// ---------- Discord boards v1 (STANDARD.md, Danny 12/9): TEST ONLY ----------
// Every post below goes through boards.sendBoardPost, which posts to BOARDS_TEST_CHANNEL_ID and nowhere else. With that
// env var unset none of this runs. Crew chats, #leaderboard and #wins stay off until a later change after Danny approves.
const boards = require('./discord-boards');
const { fetchDoorsBetween } = require('./fiberSalesOsClient');

/** Danny never shows on a board (same rule as the door board): the Owner role, or the owner's names. */
/** Board people, tagged only when they are in the server now. The wins pass runs every minute, so it reads the cache
 *  (kept whole by member events and the 15 minute access fetch); a failed fetch also falls back to the cache. */
async function boardsPeople(guild, roster, logs, { fresh = true } = {}) {
  const members = fresh ? await guild.members.fetch().catch(() => guild.members.cache) : guild.members.cache;
  // One crew per person (Danny 12/11): crew door boards, company boards and #wins all read this crew.
  const people = boards.withCrews(boards.buildPeople(roster.active, boardsExclude(guild)), crewOpts(roster, logs));
  const gone = people.filter((p) => p.discordId && !members.has(p.discordId));
  if (gone.length) console.log(`[boards] tagged as plain names, not in the server: ${gone.map((p) => p.name).join(', ')}`);
  return boards.tagOnlyMembers(people, (id) => members.has(id));
}

function boardsExclude(guild) {
  const ownerIds = new Set(guild.members.cache.filter((m) => m.roles.cache.some((r) => r.name === 'Owner')).map((m) => m.id));
  return (p) => Boolean(p.discordUserId && ownerIds.has(p.discordUserId)) || /^(seungeon|danny)\b/i.test(p.name || '');
}

/** The crew's time zone from its market's state (Slidell, LA is Central). */
function boardsCrewTz(crew) {
  const found = resolveMarket(crew);
  return boards.tzForState(found && found.matchedBy !== 'fuzzy' ? found.market.state : null);
}

/** One snapshot: the roster (doors, crews, groups) and the deal log, read at the same moment. */
async function boardsSnapshot(guild) {
  const roster = await fetchAccessRoster(fetch, { fresh: true });
  if (!roster.ok) return { ok: false, why: `roster: ${roster.message || roster.status || 'failed'}` };
  const data = await readLeaderboard();
  const at = new Date();
  const logs = approvedDealLogs(activeDealLogs(data));
  return {
    ok: true, at, roster,
    fresh: doorBoard.syncIsFresh(roster.doorsSyncedAt, at.getTime()),
    people: await boardsPeople(guild, roster, logs),
    logs,
  };
}

const boardsTodaySales = (snap) => boards.salesByUser(snap.logs, fmtDateInTz(snap.at, getTimeZone()));

/** The chat that follows the crew's blitz card (card = chat, saved as boardCardId); else an exact market name match. */
function crewChatId(crew, cards) {
  const ids = new Set((cards || []).filter((c) => c.name === crew).map((c) => String(c.id)));
  const market = listMarkets().find((m) => m.boardCardId && ids.has(String(m.boardCardId)));
  if (market) return (market.channelIds || [])[0] || null;
  const found = resolveMarket(crew);
  return found && found.matchedBy !== 'fuzzy' ? (found.market.channelIds || [])[0] || null : null;
}

// `live`: the 9:45 PM post goes in each crew's own chat once BOARD_GROUPS_LIVE=1 (Danny 12/9); by hand it stays in the test channel.
async function postCrewBoards(guild, snap, { only = '', pingIds = [], live = false } = {}) {
  let n = 0;
  for (const post of boards.crewPosts(snap.people, boardsTodaySales(snap), snap.at, boardsCrewTz)) {
    if (only && post.crew.toLowerCase() !== only.toLowerCase()) continue;
    const channelId = live && boards.groupsLive() ? crewChatId(post.crew, snap.roster.blitzes) : null;
    if (live && boards.groupsLive() && !channelId) console.error(`[boards] crew board for ${post.crew}: no chat found, sent to the test channel`);
    if ((await boards.sendBoardCard(guild, { label: `crew board for ${post.crew} (would go in that crew chat)`, ...post }, fetchBoardCard, { pingIds, channelId, crewChat: Boolean(channelId) })).sent) n++;
  }
  return n;
}

// `live`: the scheduled posts. With BOARD_GROUPS_LIVE=1 they go to each group's own channel; by hand they stay in the test channel.
async function postCompanyBoards(guild, snap, { pingIds = [], live = false } = {}) {
  let n = 0;
  for (const post of boards.companyPosts(live ? boards.withGroupBoards(snap.people) : snap.people, boardsTodaySales(snap), snap.at)) {
    const label = `company board for ${boards.groupLabel(post.board, snap.roster.active)} (would go in that group's #leaderboard)`;
    const channelId = live ? boards.liveChannelFor(post.board, 'leaderboard') : null;
    if ((await boards.sendBoardCard(guild, { label, ...post }, fetchBoardCard, { pingIds, channelId })).sent) n++;
  }
  return n;
}

async function postMondayBoards(guild, snap, { pingIds = [], live = false } = {}) {
  const week = boards.lastWeek(boards.dayKey(snap.at));
  const doors = await fetchDoorsBetween(week.from, week.to);
  if (!doors.ok || !doors.syncedAt) {
    await boards.sendBoardPost(guild, { content: `No Monday board: the OS doors for ${week.from} to ${week.to} did not load (${doors.message || 'no fresh Canvass data'}).` });
    return 0;
  }
  let n = 0;
  for (const post of boards.mondayPosts(live ? boards.withGroupBoards(snap.people) : snap.people, doors.doors, boards.salesByUser(snap.logs, week.from, week.to), week)) {
    const label = `Monday most effective for ${boards.groupLabel(post.board, snap.roster.active)} (would go in that group's #leaderboard)`;
    const channelId = live ? boards.liveChannelFor(post.board, 'leaderboard') : null;
    if ((await boards.sendBoardCard(guild, { label, ...post }, fetchBoardCard, { pingIds, channelId })).sent) n++;
  }
  return n;
}

function welcomeButtonRow() {
  return new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(SET_NAME_ID).setLabel('Set my name').setStyle(ButtonStyle.Primary));
}

async function postWelcomePreview(guild) {
  const out = await boards.sendBoardCard(guild, {
    label: 'welcome (would be pinned in #welcome)', content: boards.WELCOME_TEXT, components: [welcomeButtonRow()],
    card: { kind: 'welcome' }, cardContent: boards.WELCOME_TEXT.split('\n').at(-1),
    alt: 'Welcome to FiberSales. One step: Set my name. Your team chat opens right after.',
  }, fetchBoardCard);
  return out.sent ? 1 : 0;
}

async function postWinsSamples(guild, userId) {
  let n = 0;
  for (const content of boards.winsSamples(`<@${userId}>`)) {
    if ((await boards.sendBoardPost(guild, { label: '#wins moment sample, made up counts', content, userIds: [userId] }, { pingIds: [userId] })).sent) n++;
  }
  return n;
}

/** Live #wins moments: one pass over today's on-board sales. State (counts, done, cap) lives in boards-state.json. */
async function runWinsPass(guild) {
  const roster = await fetchAccessRoster();
  if (!roster.ok) return;
  const data = await readLeaderboard();
  const st = boards.loadState();
  const logs = approvedDealLogs(activeDealLogs(data));
  const out = boards.winsPass({
    state: st.wins, today: fmtDateInTz(new Date(), getTimeZone()),
    people: boards.withGroupBoards(await boardsPeople(guild, roster, logs, { fresh: false })), logs,
  });
  boards.saveState({ ...boards.loadState(), wins: out.state }); // saved before posting: a failed send never posts twice
  for (const post of out.posts) {
    await boards.sendBoardPost(guild, { label: `#wins moment for ${boards.groupLabel(post.board, roster.active)} (would go in that group's #wins)`, ...post }, { channelId: boards.liveChannelFor(post.board, 'wins') })
      .catch((err) => console.error(`[boards] wins: ${err?.message || err}`));
  }
}

/** "pulse boards crew [name] | company | monday | welcome | wins | all": fire boards once, into the test channel. Staff only. */
async function handleBoardsCommand(message) {
  const m = String(message.content || '').trim().match(/^pulse\s+boards(?:\s+(crew|company|monday|welcome|wins|all))?(?:\s+(.+))?$/i);
  if (!m) return false;
  const member = message.member ?? (await message.guild.members.fetch(message.author.id).catch(() => null));
  if (!canUseAdminMember(message.author.id, member)) {
    await message.reply({ content: 'Permission denied. Administrators only.', allowedMentions: { parse: [] } }).catch(() => {});
    return true;
  }
  const reply = (content) => message.reply({ content, allowedMentions: { parse: [] } }).catch(() => {});
  if (!boards.boardsTestChannelId()) { await reply('Boards are off: BOARDS_TEST_CHANNEL_ID is not set on Railway.'); return true; }
  const kind = (m[1] || '').toLowerCase();
  if (!kind) { await reply('Use: pulse boards crew [crew name], company, monday, welcome, wins or all. Posts go to the test channel only.'); return true; }
  const guild = message.guild, pingIds = [message.author.id];
  let n = 0;
  if (kind === 'welcome' || kind === 'all') n += await postWelcomePreview(guild);
  if (kind === 'wins' || kind === 'all') n += await postWinsSamples(guild, message.author.id);
  if (['crew', 'company', 'monday', 'all'].includes(kind)) {
    const snap = await boardsSnapshot(guild);
    if (!snap.ok) { await reply(`Could not read the OS: ${snap.why}`); return true; }
    if (kind === 'crew' || kind === 'all') n += await postCrewBoards(guild, snap, { only: kind === 'crew' ? (m[2] || '').trim() : '', pingIds });
    if (kind === 'company' || kind === 'all') n += await postCompanyBoards(guild, snap, { pingIds });
    if (kind === 'monday' || kind === 'all') n += await postMondayBoards(guild, snap, { pingIds });
  }
  await reply(`Posted ${n} test post${n === 1 ? '' : 's'} to <#${boards.boardsTestChannelId()}>.`);
  return true;
}

async function bootstrap() {
  const appId = process.env.CLIENT_ID || client.application?.id || 'unknown';
  console.log(
    `Pulse online as ${client.user.tag} (pid ${process.pid}) · build ${PULSE_BUILD} · app ${appId} · ONE reply per log`,
  );
  const host = process.env.RAILWAY_ENVIRONMENT
    ? `Railway (${process.env.RAILWAY_SERVICE_NAME || 'pulse'})`
    : 'local';
  const dataDir = require('./paths').getPulseDataDir();
  console.log(`[Pulse] Host: ${host} · data dir: ${dataDir}`);
  if (!process.env.RAILWAY_ENVIRONMENT) {
    console.log('[Pulse] Production should run on Railway only — stop local npm start to avoid duplicate replies.');
  }
  const boot = ensureDefaultMarkets('startup');
  if (boot.length) {
    console.log(`[Pulse] Auto-registered markets: ${boot.map((m) => m.marketId).join(', ')}`);
  }
  // Validate configuration against the LIVE guild before touching a single permission.
  //
  // This is the gate that would have prevented the manager-access outage: MANAGER_ROLE_ID was
  // undefined on Railway, both consumers read it as "tier does not exist", and the incomplete
  // desired state was written to every market channel on every restart. Now an invalid config
  // marks the process unhealthy and BLOCKS permission reconciliation, so a bad config can never
  // silently rewrite access.
  const configReport = await pulseConfig.validateAgainstGuild(client.guilds.cache.first() ?? null);
  pulseConfig.markHealth(configReport);
  console.log(pulseConfig.formatReport(configReport));
  if (!configReport.ok) {
    console.error('[Pulse] UNHEALTHY — configuration invalid. Channel permission reconciliation is DISABLED');
    console.error('[Pulse] until it is fixed, so an incomplete desired state cannot be written to market channels.');
  }

  // Fail loud, before anything can write. readLeaderboard throws PULSE_DATA_CORRUPT rather than
  // replacing an unreadable file with an empty one, so this is the last moment we can stop while
  // the real data is still on disk and recoverable.
  try {
    await readLeaderboard();
  } catch (err) {
    if (err?.code === CORRUPT_CODE) {
      // The one case worth dying for: the file exists but is unparseable. Continuing would let the
      // next write replace real history with an empty file.
      console.error(`\n[Pulse] REFUSING TO START — leaderboard data is unreadable.\n${err.message}\n`);
      process.exit(1);
    }
    // Anything else (volume not mounted yet, transient EACCES, ENOSPC) must NOT take the bot down.
    // Rethrowing here surfaced as an unhandled rejection inside the ready handler and killed the
    // process — a far worse outcome than a noisy log, since deal logging stops for everyone.
    console.error(`[Pulse] Startup leaderboard read failed (continuing): ${err?.message || err}`);
  }

  if (!tfiberProofMaintenanceStarted) {
    tfiberProofMaintenanceStarted = true;
    runTfiberProofMaintenance();
    setInterval(runTfiberProofMaintenance, 15 * 60 * 1000).unref?.();
    // Access follows the org chart (owner 2026-10-15): Member role reconciled against the OS every
    // 15 minutes. Approve in the OS → Member within 15 min (instantly after "Set My Name"); mark
    // inactive → access gone within 15 min. Unknown people are never touched.
    const runAccessSync = async () => {
      for (const guild of client.guilds.cache.values()) {
        try {
          const out = await accessSync.reconcileAccess(guild);
          await seatFromBlitzBoard(guild).catch((err) => console.error(`[seat] ${guild.name}: ${err?.message || err}`));
          await runWhoIsPass(guild).catch((err) => console.error(`[whois] ${guild.name}: ${err?.message || err}`));
          const roles = await accessSync.syncBoardRoles(guild).catch((err) => console.error(`[board roles] ${guild.name}: ${err?.message || err}`));
          if (roles) console.log(`[board roles] ${guild.name}: +${roles.added} −${roles.removed}`);
          if (!out) continue;
          console.log(`[access] ${guild.name}: +${out.granted} −${out.stripped} (linked ${out.linked}), ${out.skipped} unchanged`);
          if (out.lines.length) await notifyLog(guild, ['🔐 Access sync (org chart → Discord)', ...out.lines].join('\n'));
        } catch (err) {
          console.error(`[access] ${guild.name}: ${err?.message || err}`);
        }
      }
    };
    runAccessSync();
    setInterval(runAccessSync, 15 * 60 * 1000).unref?.();
    // Card = chat, instantly (owner 2026-12-01): a card or seat change in the OS reaches Discord within a minute, not 15.
    let boardVersion = null;
    const runBoardWatch = async () => {
      const v = await fetchBoardVersion();
      if (!v || v === boardVersion) return;
      const first = boardVersion === null;
      boardVersion = v;
      if (first) return; // startup already ran the full pass above
      clearAccessRosterCache();
      for (const guild of client.guilds.cache.values()) await seatFromBlitzBoard(guild).catch((err) => console.error(`[board] ${guild.name}: ${err?.message || err}`));
    };
    setInterval(() => runBoardWatch().catch(() => null), 60 * 1000).unref?.();
    // Personal invites (2026-10-15): a few minutes after approval, fibersales.co/discord has one.
    const runMint = () => { for (const g of client.guilds.cache.values()) runInviteMint(g).catch((err) => console.error(`[join] ${err?.message || err}`)); };
    runMint();
    setInterval(runMint, 3 * 60 * 1000).unref?.();

    // Weekly roster check (owner 2026-10-15): Monday 9:00 ET, the OS compares the T-Mobile export to
    // the blitz board, auto-adds sellers who are on no blitz, and we post the rest for the leads.
    let lastRosterCheckDay = '';
    const runRosterCheck = async () => {
      const et = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
      const day = et.toISOString().slice(0, 10);
      if (et.getDay() !== 1 || et.getHours() !== 9 || lastRosterCheckDay === day) return;
      lastRosterCheckDay = day;
      const out = await postRosterCheck();
      if (!out.ok) { console.error(`[roster-check] ${out.message || out.status || 'failed'}`); return; }
      console.log(`[roster-check] added ${out.added}, text ${out.text ? out.text.length + ' chars' : 'empty'}`);
      for (const guild of client.guilds.cache.values()) {
        if (out.text) await notifyManagement(guild, out.text);
      }
    };
    setInterval(runRosterCheck, 5 * 60 * 1000).unref?.();
    // Near-live doors (owner 2026-11-16): start the Canvass sync hourly noon to 7 PM ET and at 8:10 PM (door-board.js).
    const canvassKicked = new Set();
    const runCanvassKick = async () => {
      const et = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
      const slot = doorBoard.canvassSyncSlot({ day: et.toISOString().slice(0, 10), hour: et.getHours(), minute: et.getMinutes() }, canvassKicked);
      if (!slot) return;
      canvassKicked.add(slot);
      const out = await kickCanvassSync();
      if (!out.ok && !out.disabled) console.error(`[doors] canvass kick ${slot}: ${out.message}`);
      else if (out.ok) console.log(`[doors] canvass sync started (${slot})`);
    };
    setInterval(() => runCanvassKick().catch((err) => console.error(`[doors] ${err?.message || err}`)), 5 * 60 * 1000).unref?.();
    // Crew door board (owner 2026-11-12): 8:30 PM ET, each blitz chat gets its crew's Canvass doors for today, zeros
    // included. The OS starts an evening Canvass sync at ~7:45 PM ET; stale counts post nothing (log line instead).
    // ponytail: in-memory once-a-day guard, so a redeploy between 8:30 and 9 PM posts twice; persist it if that bites.
    // DOOR_BOARD_TO_CHATS false = preview: every crew's board goes to the log channel only, until Danny OKs the real lists.
    const DOOR_BOARD_TO_CHATS = true; // owner turned it on 2026-11-12
    let lastDoorBoardDay = '';
    const runDoorBoard = async () => {
      const et = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
      const day = et.toISOString().slice(0, 10);
      if (et.getHours() !== 20 || et.getMinutes() < 30 || lastDoorBoardDay === day) return;
      if (boards.groupsLive()) return; // the 8:30 PM crew picture board replaces this text board (Danny 12/9)
      const roster = await fetchAccessRoster();
      if (!roster.ok) { console.error(`[doors] roster: ${roster.message || roster.status}`); return; } // retried in 5 min
      lastDoorBoardDay = day;
      for (const guild of client.guilds.cache.values()) {
        // The owner never shows on a crew's door board.
        const ownerIds = new Set(guild.members.cache.filter((m) => m.roles.cache.some((r) => r.name === 'Owner')).map((m) => m.id));
        const active = roster.active.filter((p) => !(p.discordUserId && ownerIds.has(p.discordUserId)) && !/^(seungeon|danny)\b/i.test(p.name || ''));
        if (!doorBoard.syncIsFresh(roster.doorsSyncedAt)) {
          await notifyLog(guild, '🚪 No door board tonight: the Canvass counts did not update this evening.');
          continue;
        }
        for (const [blitz, rows] of doorBoard.doorRowsByBlitz(active)) {
          const found = resolveMarket(blitz);
          if (!found || found.matchedBy === 'fuzzy') continue; // blitz name = chat name, exact only (same as seating)
          let ch = null;
          for (const id of found.market.channelIds || []) {
            ch = guild.channels.cache.get(id) || (await guild.channels.fetch(id).catch(() => null));
            if (ch) break;
          }
          // Market saved with no channel (11/20: Jacksonville NC's chat was still filed under the old Michigan market):
          // fall back to the chat named after the crew, same "blitz name = chat name" rule as seating.
          if (!ch) ch = guild.channels.cache.find((c) => c.isTextBased?.() && c.name === normalizeMarketId(blitz)) || null;
          if (!ch) continue;
          const text = doorBoard.formatDoorBoard(found.market.marketName || blitz, rows);
          if (!DOOR_BOARD_TO_CHATS) { await notifyLog(guild, `👀 Door board preview for #${ch.name} (not posted to the crew yet)\n\n${text}`); continue; }
          await ch.send({ embeds: [asCard(text)] }).catch((err) => console.error(`[doors] #${ch.name}: ${err?.message || err}`));
        }
      }
    };
    setInterval(runDoorBoard, 5 * 60 * 1000).unref?.();
    // Owner 2026-11-20: 9 AM ET DM to each manager with an open housing request (text built and approved in the OS).
    // ponytail: in-memory once-a-day guard like the door board; a redeploy between 9 and 9:05 can DM twice.
    let lastHousingNudgeDay = '';
    const runHousingNudges = async () => {
      const et = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
      const day = et.toISOString().slice(0, 10);
      if (et.getHours() !== 9 || lastHousingNudgeDay === day) return;
      const out = await require('./fiberSalesOsClient').fetchHousingNudges();
      if (!out.ok) { if (!out.disabled) console.error(`[housing-nudge] ${out.message}`); return; } // retried in 5 min
      lastHousingNudgeDay = day;
      for (const n of out.nudges) {
        const user = await client.users.fetch(n.discordUserId).catch(() => null);
        if (user) await user.send(n.text).catch((err) => console.error(`[housing-nudge] ${n.discordUserId}: ${err?.message || err}`));
      }
      console.log(`[housing-nudge] sent ${out.nudges.length}`);
    };
    setInterval(() => runHousingNudges().catch((err) => console.error('[housing-nudge]', err?.message || err)), 5 * 60 * 1000).unref?.();
    // Pay cutoff reminder in #management, Friday 9 AM ET (exact text approved by Danny).
    // shortcut: in-memory once-a-day guard like the housing nudge; a redeploy in the posting hour can post twice.
    let lastPayCutoffDay = '';
    const runPayCutoffReminder = async () => {
      const et = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
      const day = et.toISOString().slice(0, 10);
      const due = PAY_CUTOFF_REMINDERS.find((r) => r.day === et.getDay() && r.hour === et.getHours());
      if (!due || lastPayCutoffDay === day) return;
      lastPayCutoffDay = day;
      for (const guild of client.guilds.cache.values()) await notifyManagement(guild, due.text);
      console.log('[pay-cutoff] posted');
    };
    setInterval(() => runPayCutoffReminder().catch((err) => console.error('[pay-cutoff]', err?.message || err)), 5 * 60 * 1000).unref?.();
    setInterval(() => runBlitzLifecycle('tick').catch((err) => console.error('[lifecycle]', err?.message || err)), 5 * 60 * 1000).unref?.();
    // Discord boards v1, TEST ONLY (boards.sendBoardPost). Nothing runs unless BOARDS_TEST_CHANNEL_ID is set.
    // ET times: crew boards 8:30 PM (Danny 12/9, snapshot 8:25 after the 8:10 sync), Canvass sync 9:25 PM, snapshot 9:31 PM,
    // company 9:46 PM,
    // Monday most effective 10:00 AM. Posted once marks are saved in boards-state.json; the snapshot is in memory
    // (after a restart the boards read fresh counts at post time).
    let boardsSnap = null;
    let crewSnap = null;
    const runBoardsTick = async () => {
      if (!boards.boardsTestChannelId()) return; // real channels stay off until Danny approves
      const now = new Date();
      const day = boards.dayKey(now), hour = boards.hourIn(now, boards.ET);
      const minute = Number(new Intl.DateTimeFormat('en-US', { timeZone: boards.ET, minute: '2-digit' }).format(now));
      const weekday = new Intl.DateTimeFormat('en-US', { timeZone: boards.ET, weekday: 'short' }).format(now);
      // Posted once marks (keep two weeks). Read and merged on every write, so the wins pass's own state is never overwritten.
      const once = (key) => {
        const st = boards.loadState();
        const posted = Object.fromEntries(Object.entries(st.posted || {}).filter(([k]) => k.slice(-10) >= boards.lastWeek(day).from));
        if (posted[key]) return false;
        boards.saveState({ ...st, posted: { ...posted, [key]: now.toISOString() } });
        return true;
      };
      const unmark = (key) => { const st = boards.loadState(); delete (st.posted || {})[key]; boards.saveState(st); };
      for (const guild of client.guilds.cache.values()) await runWinsPass(guild).catch((err) => console.error(`[boards] wins: ${err?.message || err}`));
      if (hour === 21 && minute >= 25 && once(`canvass ${day}`)) {
        const out = await kickCanvassSync();
        if (!out.ok && !out.disabled) console.error(`[boards] canvass kick: ${out.message}`);
      }
      if (hour === 21 && minute >= 31 && (!boardsSnap || boards.dayKey(boardsSnap.at) !== day)) {
        const guild = client.guilds.cache.first();
        const snap = guild ? await boardsSnapshot(guild) : null;
        if (snap?.ok) boardsSnap = snap; else console.error(`[boards] snapshot: ${snap?.why || 'no guild'}`); // retried next minute
      }
      // Crew boards at 8:30 PM (Danny 12/9), from the 8:10 PM Canvass sync, replacing the 8:30 text door board.
      if (hour === 20 && minute >= 25 && (!crewSnap || boards.dayKey(crewSnap.at) !== day)) {
        const guild = client.guilds.cache.first();
        const snap = guild ? await boardsSnapshot(guild) : null;
        if (snap?.ok) crewSnap = snap; else console.error(`[boards] crew snapshot: ${snap?.why || 'no guild'}`); // retried next minute
      }
      if (hour === 20 && minute >= 30 && crewSnap && boards.dayKey(crewSnap.at) === day) {
        for (const guild of client.guilds.cache.values()) {
          if (!crewSnap.fresh) {
            if (once(`stale crew ${day}`)) await boards.sendBoardPost(guild, { content: 'No crew boards tonight: the Canvass counts did not update this evening.' });
            continue;
          }
          if (once(`crew ${day}`)) await postCrewBoards(guild, crewSnap, { live: true });
        }
      }
      if (hour === 21 && minute >= 46 && boardsSnap && boards.dayKey(boardsSnap.at) === day) {
        for (const guild of client.guilds.cache.values()) {
          if (!boardsSnap.fresh) {
            if (once(`stale ${day}`)) await boards.sendBoardPost(guild, { content: 'No company boards tonight: the Canvass counts did not update this evening.' });
            continue;
          }
          if (once(`company ${day}`)) await postCompanyBoards(guild, boardsSnap, { live: true });
        }
      }
      if (hour === 21 && minute >= 50 && boardsSnap && boards.dayKey(boardsSnap.at) === day && once(`proof gaps ${day}`)) {
        const cardIsp = new Map((boardsSnap.roster.blitzes || []).map((c) => [String(c.id), c.isp || null]));
        const chats = listMarkets().filter((m) => m.active !== false).map((m) => ({ name: m.marketName, channelIds: m.channelIds, isp: m.isp, cardIsp: cardIsp.get(String(m.boardCardId || '')) || null }));
        const gaps = boardSync.proofGaps(boardsSnap.logs, chats, fmtDateInTz(boardsSnap.at, getTimeZone()), boards.logDay);
        for (const guild of client.guilds.cache.values()) {
          for (const g of gaps) await notifyLog(guild, `⚠️ ${g.chat}: ${g.deals} deals today and not one screenshot reached the app. Check that chat's carrier.`);
        }
      }
      if (weekday === 'Mon' && hour === 10 && once(`monday ${day}`)) {
        for (const guild of client.guilds.cache.values()) {
          const snap = await boardsSnapshot(guild);
          if (snap.ok) await postMondayBoards(guild, snap, { live: true });
          else { console.error(`[boards] monday: ${snap.why}`); unmark(`monday ${day}`); } // retried next minute
        }
      }
    };
    setInterval(() => runBoardsTick().catch((err) => console.error('[boards]', err?.message || err)), 60 * 1000).unref?.();
  }

  // Reconciliation writes desired state with permissionOverwrites.set(). Running it from an
  // invalid config is precisely how manager access was erased — so it does not run at all.
  if (!pulseConfig.isHealthy()) {
    console.error('[Pulse] Skipping market permission sync — configuration is unhealthy. Existing channel permissions left untouched.');
    return;
  }

  for (const guild of client.guilds.cache.values()) {
    syncAllMarketChannelPermissions(guild, client.user.id, marketAccessOpts())
      .then((r) => {
        if (r.ok) console.log(`[Pulse] Synced market locks on ${r.ok} channel(s) in ${guild.name}`);
        if (r.failed.length) console.warn(`[Pulse] Market sync failures in ${guild.name}:`, r.failed.length);
      })
      .catch((err) => console.error(`[Pulse] Market permission sync failed (${guild.name}):`, err.message || err));
  }
}

/**
 * Greet a new member in #welcome, right next to the "Set My Name" button.
 *
 * Replaces Sapphire greeting people in #pulse-help — the one channel that was 93% bot noise with
 * zero human conversation, and nowhere near the action a new person actually needs to take. The
 * greeting and the button now live in the same place, which is the whole point: someone joins,
 * sees their name, and the next step is one click away.
 */
/** Members already greeted this process-lifetime. Discord can redeliver guildMemberAdd, and a
 *  rejoin re-fires it, so without this a member can be welcomed several times. */
const greeted = new Set();

client.on('guildMemberAdd', async (member) => {
  try {
    if (member.user.bot) return;
    if (greeted.has(member.id)) return;
    greeted.add(member.id);
    setTimeout(() => greeted.delete(member.id), 10 * 60 * 1000).unref?.();

    // Personal invite (2026-10-15): we already know who this is. No button, no manager.
    const known = await joinMatch.resolveJoin(member.guild).catch(() => null);
    if (known) {
      const done = await linkMemberToPerson(member.guild, member, known.people[0], 'INVITE').catch(() => ({ ok: false }));
      if (done.ok) {
        // Owner 2026-10-16: nothing in #welcome for a personal-link join. They are already in their
        // market channel; the log is the only place this needs to be said.
        await notifyLog(member.guild, `✅ **${done.name}** joined Discord through their personal link and is set up.`);
        return;
      }
    }

    // Owner 2026-10-19: no names in #welcome, ever. Set My Name goes by DM right away; if their DMs are
    // closed, the pinned button in #welcome (visible only to people not set up yet) still works.
    const ok = await member.send({ content: WELCOME_DM, components: [setNameRow()] }).then(() => true).catch(() => false);
    const st = joinMatch.load(); st.dmed = st.dmed || {}; st.dmed[member.id] = ok ? new Date().toISOString() : 'failed'; joinMatch.save(st);
    if (!ok) await notifyLog(member.guild, `⚠ <@${member.id}> joined and their DMs are closed. They can use the Set My Name button pinned in #welcome.`);
  } catch (err) {
    console.error('[Pulse] Welcome message failed:', err.message || err);
  }
});

async function replySlashHint(message, hintKey) {
  const text = SLASH_HINTS[hintKey];
  if (!text) return;
  await message
    .reply({ content: text, allowedMentions: { parse: [] } })
    .catch(() => {});
}

// Owner 2026-10-29 (Caleb Head, #michigan): his screenshot and the "1g" six seconds later were handled at the same time
// and never met. One rep's messages run one at a time, oldest first, so the screenshot settles before the text.
const perUserQueue = new Map();
const missedDealReplies = new Map(); // userId → last "Didn't catch that" (ms); a restart only resets the 10 minute wait
client.on('messageCreate', (message) => {
  const key = message.author?.id || 'unknown';
  const run = (perUserQueue.get(key) || Promise.resolve())
    .then(() => onMessage(message))
    .catch((err) => console.error('[Pulse] onMessage failed:', err?.message || err));
  perUserQueue.set(key, run);
  run.finally(() => { if (perUserQueue.get(key) === run) perUserQueue.delete(key); });
});
async function onMessage(message) {
  try {
    if (message.author.bot) return;
    if (message.webhookId) return;
    if (!message.guild) {
      await handleTfiberProofDm(message);
      return;
    }
    if (!message.channel) return;
    if (await handleBoardsCommand(message)) return; // works in any channel (the test channel is not a deal chat)
    const dealChannel = await resolveDealChannelForMessage(message);
    if (!dealChannel || typeof dealChannel.name !== 'string' || !dealChannel.name) return;
    if (await handleTextAdminCommand(message)) return;

    const boardIntent = parseLeaderboardTextIntent(message.content);
    if (boardIntent) {
      await handleTextLeaderboard(message, boardIntent);
      return;
    }

    // Everything a rep needs mid-shift has to work as plain text, same as logging "1g".
    const textCmd = parseTextCommandIntent(message.content);
    if (textCmd) {
      await handleTextCommand(message, textCmd);
      return;
    }

    if (channelNameMatchesDealRules(dealChannel.name, getApprovedChannelRules())) {
      ensureDealChannelRegistered(message.channel, message.author.id);
    }

    if (!isApprovedDealChannel(message.channel)) return;

    const channel = message.channel;
    const channelMarketIdentity = marketIdentityForChannel(channel);
    const channelBlitzName = approvedBlitzNameForChannel(channel) || blitzFromChannelName(channel.name);
    const isTfiberProofChannel = channelNeedsTfiberProofContext(channel, channelMarketIdentity, channelBlitzName);
    const messageHasScreenshot = hasScreenshotAttachment(message);
    const hasMessageText = typeof message.content === 'string' && !!message.content.trim();

    if (!hasMessageText) {
      if (messageHasScreenshot && isTfiberProofChannel) {
        const key = `${message.author.id}:${channel.id}`;
        const done = handleTfiberProofChannelUpload(message, channel).then((handled) => {
          if (!handled) rememberTfiberChannelScreenshot(message, channel);
          return handled;
        });
        const entry = { at: message.createdTimestamp || Date.now(), done: done.catch(() => false) };
        tfiberShotsInFlight.set(key, entry);
        setTimeout(() => { if (tfiberShotsInFlight.get(key) === entry) tfiberShotsInFlight.delete(key); }, TFIBER_CHANNEL_PROOF_WINDOW_MS);
        await done;
      }
      return;
    }

    const logIntent = detectTextLogIntent(message.content);
    if (logIntent) {
      await replySlashHint(message, logIntent);
      return;
    }

    const parsed = parseDealMessage(message.content);
    if (!parsed.ok || !parsed.speeds.length) {
      // Owner 2026-10-19: an upgrade sentence logs as a flagged deal; a typed install time lands on the order.
      if (isTfiberProofChannel && (await handleUpgradeDeal(message, channel))) return;
      if (isTfiberProofChannel && (await handleTypedInstallTime(message, channel))) return;
      let handled = false;
      if (isTfiberProofChannel && (messageHasScreenshot || extractTmoOrderId(message.content))) {
        handled = await handleTfiberProofChannelUpload(message, channel);
        if (!handled) rememberTfiberChannelScreenshot(message, channel);
      }
      // Missed deal (Danny 2026-12-09): it looks like a deal but did not parse. One reply per person per 10 minutes.
      if ((!handled || handled === 'held') && looksLikeDealAttempt(message.content, messageHasScreenshot) && missedReplyDue(missedDealReplies, message.author.id)) {
        await message.reply({ content: MISSED_REPLY, allowedMentions: { parse: [] } }).catch(() => {});
      }
      return;
    }
    if (recentLogReplies.has(message.id)) return;

    if (!isQuickNaturalLog(parsed)) {
      await replySlashHint(message, 'needSlashLog');
      return;
    }

    const member = message.member ?? (await message.guild.members.fetch(message.author.id).catch(() => null));

    const tz = getTimeZone();
    const now = new Date();
    const blitzName = channelBlitzName;
    const marketIdentity = channelMarketIdentity;
    if (!marketIdentity.assigned) {
      console.warn(
        '[Pulse][UnassignedMarket] natural log allowed without market mapping',
        JSON.stringify({ channelId: channel.id, channelName: channel.name, userId: message.author.id }),
      );
    }
    const displayName = member.displayName || message.author.globalName || message.author.username;
    const userId = message.author.id;
    const baseTime = now.getTime();

    const buildLogEntry = (data, speed, idx) => ({
      id: `${baseTime}_${userId}_${idx}_${Math.random().toString(16).slice(2)}`,
      userId,
      displayName,
      username: message.author.username,
      speed,
      timestamp: now.toISOString(),
      date: fmtDateInTz(now, tz),
      channelId: channel.id,
      channelName: channel.name,
      blitzName,
      marketId: marketIdentity.marketId,
      marketName: marketIdentity.marketName,
      weekId: data.metadata.weekId,
    });

    if (parsed.speeds.length === 1) {
      const speed = parsed.speeds[0];
      if (isTfiberProofChannel && !messageHasScreenshot) {
        const shotKey = `${userId}:${channel.id}`;
        const shot = tfiberShotsInFlight.get(shotKey);
        if (shot && Math.abs((message.createdTimestamp || Date.now()) - shot.at) <= TFIBER_CHANNEL_PROOF_WINDOW_MS) {
          tfiberShotsInFlight.delete(shotKey);
          // The screenshot just before this was an order already on the board: same deal, not a new one.
          if ((await shot.done) === 'existing') {
            await message.react('✅').catch(() => {});
            return;
          }
        }
        // Owner 2026-10-29: the rep's screenshot came first and already logged this deal; the typed speed confirms it.
        // (A speed WITH its own screenshot is always its own deal.)
        const data = await readLeaderboard().catch(() => null);
        const shotDeal = recentScreenshotDeal(data?.logs || [], { userId, channelId: channel.id, nowMs: message.createdTimestamp || Date.now(), windowMs: TFIBER_CHANNEL_PROOF_WINDOW_MS });
        if (shotDeal) {
          await confirmScreenshotDealTyped(shotDeal.id, message.id);
          if (proofIsIn({ status: shotDeal.tfiberProofStatus })) await message.react('✅').catch(() => {});
          return;
        }
      }
      const replyKeys = logReplyKeys({ messageId: message.id });
      if (!tryClaimLogReply(replyKeys)) return;

      recentLogReplies.add(message.id);
      setTimeout(() => recentLogReplies.delete(message.id), 120_000);

      const appendResult = await appendSingleDealLog({
        userId,
        speed,
        channelId: channel.id,
        sourceMessageId: message.id,
        buildLogEntry: (data) => buildLogEntry(data, speed, 0),
      });

      if (appendResult.duplicateMessage) return;

      let tfiberProofLine = null;
      if (requiresTfiberProof({ speeds: [speed], channelName: channel.name, blitzName, marketName: marketIdentity.marketName, marketId: marketIdentity.marketId, marketIsp: marketIdentity.isp, channelId: channel?.id })) {
        const proofMessage = proofMessageForTfiberLog(message, channel);
        const result = await syncTfiberProofForLog({
          message: proofMessage,
          logEntry: appendResult.logEntry,
          speed,
          blitzName,
          marketIdentity,
          now,
        });
        tfiberProofLine = formatTfiberProofLine(result);
        await reactProofScreenshot(channel, message, proofMessage, result);
      }

      await confirmSingleDealLog({
        appendResult,
        channel,
        userId,
        displayName,
        blitzName,
        speeds: [speed],
        now,
        tz,
        hasCustomerOnFile: false,
        extraConfirmationLine: tfiberProofLine,
        editConfirmation: (payload) =>
          message.reply({ content: payload.content, embeds: payload.embeds, allowedMentions: { parse: [] } }),
      });
      return;
    }

    const batchKeys = logReplyKeys({ messageId: message.id });
    if (!tryClaimLogReply(batchKeys)) return;
    recentLogReplies.add(message.id);
    setTimeout(() => recentLogReplies.delete(message.id), 120_000);

    const result = await appendMessageLogsBatch({
      messageId: message.id,
      userId,
      speeds: parsed.speeds,
      buildLogEntry,
    });

    if (result.duplicateMessage) return;

    const ctx = buildLogConfirmationCtx({
      userId,
      displayName,
      blitzName,
      speeds: parsed.speeds,
      dataAfter: result.data,
      dataBefore: result.dataBefore,
      tz,
      hasCustomerOnFile: false,
    });
    const { content, primary, hypeLine } = buildDealLogConfirmationPayload({
      ctx,
      dataBefore: result.dataBefore,
      dataAfter: result.data,
      now,
      tz,
    });

    const tfiberLines = [];
    if (requiresTfiberProof({ speeds: parsed.speeds, channelName: channel.name, blitzName, marketName: marketIdentity.marketName, marketId: marketIdentity.marketId, marketIsp: marketIdentity.isp, channelId: channel?.id })) {
      for (const [idx, logEntry] of (result.logEntries || []).entries()) {
        const syncResult = await syncTfiberProofForLog({
          message,
          logEntry,
          speed: logEntry.speed,
          blitzName,
          marketIdentity,
          now,
        });
        const line = formatTfiberProofLine(syncResult);
        if (line) tfiberLines.push(line);
      }
    }
    const uniqueTfiberLines = [...new Set(tfiberLines)];
    await message.reply({ content: uniqueTfiberLines.length ? `${content}\n${uniqueTfiberLines.join('\n')}` : content, allowedMentions: { parse: [] } }).catch((err) => {
      console.error('Natural log reply failed:', err.message || err);
    });
    await recordGamificationAfterLog({
      dataBefore: result.dataBefore,
      dataAfter: result.data,
      userId,
      displayName,
      blitzName,
      channelId: channel.id,
      speeds: parsed.speeds,
      now,
      tz,
      primaryLineId: primary?.id || null,
      primaryEvent: primary?.event || null,
      suppressPersonalHype: true,
      confirmationHype: hypeLine,
    });
  } catch (e) {
    console.error(e);
  }
}

client.on('interactionCreate', async (interaction) => {
  const whoIsManager = (i) => i.member?.roles?.cache?.some?.((r) => r.name === 'Manager' || r.name === 'Owner') || canUseAdminMember(i.user.id, i.member);
  // Speed for a screenshot-only post (owner 2026-10-19): the rep (or a manager) taps it, the deal logs.
  if (interaction.isButton?.() && interaction.customId.startsWith(SPEED_BTN)) {
    const [speed, msgId] = interaction.customId.slice(SPEED_BTN.length).split(':');
    const original = await interaction.channel?.messages.fetch(msgId).catch(() => null);
    if (!original) { await interaction.reply({ content: 'That post is gone.', ephemeral: true }).catch(() => {}); return; }
    if (interaction.user.id !== original.author.id && !whoIsManager(interaction)) { await interaction.reply({ content: 'Only the rep who posted it can pick the speed.', ephemeral: true }).catch(() => {}); return; }
    await interaction.deferUpdate().catch(() => {});
    const proofLine = String(interaction.message.content || '').split('\n').find((l) => /^(-# )?Proof /.test(l)) || null;
    await logSingleDeal({ message: original, channel: interaction.channel, speed, proofLine, existingPost: interaction.message });
    await postOrderDetails({ discordUserId: original.author.id, replyToMessageId: original.id, plan: tfiberPlanForSpeed(speed) });
    return;
  }
  // One-tap crew move from a lifecycle proposal (owner 2026-10-29): same path as /market rename.
  if (interaction.isButton?.() && interaction.customId.startsWith(MOVE_BTN)) {
    if (!canUseAdminMember(interaction.user.id, interaction.member)) { await interaction.reply({ content: 'Only Danny or a manager can move a team.', ephemeral: true }).catch(() => {}); return; }
    const [name, city, state] = interaction.customId.slice(MOVE_BTN.length).split('|');
    await interaction.deferUpdate().catch(() => {});
    let lines;
    try { lines = await renameMarketEverywhere(interaction.guild, { query: name, newName: city, city, state, by: interaction.user.tag }); }
    catch (err) { lines = [`⚠️ Could not move: ${err.message || err}`]; }
    await interaction.message.edit({ content: `${interaction.message.content}\n${lines.join('\n')}`, components: [] }).catch(() => {});
    return;
  }
  if (interaction.isStringSelectMenu?.() && interaction.customId.startsWith(joinMatch.WHOIS_ID)) {
    const memberId = interaction.customId.slice(joinMatch.WHOIS_ID.length);
    if (!whoIsManager(interaction)) { await interaction.reply({ content: 'Only managers can match people.', ephemeral: true }).catch(() => {}); return; }
    await interaction.deferUpdate().catch(() => {});
    const [kind, id] = String(interaction.values?.[0] || '').split(':');
    const member = await interaction.guild.members.fetch(memberId).catch(() => null);
    const done = member ? await linkMemberToPerson(interaction.guild, member, { kind, id }, 'MANAGER_PICK').catch(() => ({ ok: false })) : { ok: false, reason: 'they left the server' };
    const text = done.ok ? `✅ <@${memberId}> is **${done.name}**. Matched by <@${interaction.user.id}>; name, access and market channel are set.` : `⚠ Couldn't match <@${memberId}>: ${done.reason || 'try again'}.`;
    await interaction.editReply({ content: text, components: done.ok ? [] : undefined, allowedMentions: { parse: [] } }).catch(() => {});
    if (done.ok) await closeWhoIs(interaction.guild, memberId, text);
    return;
  }
  if (interaction.isButton?.() && interaction.customId.startsWith(joinMatch.WHOIS_TYPE_ID)) {
    if (!whoIsManager(interaction)) { await interaction.reply({ content: 'Only managers can match people.', ephemeral: true }).catch(() => {}); return; }
    const memberId = interaction.customId.slice(joinMatch.WHOIS_TYPE_ID.length);
    const modal = new ModalBuilder().setCustomId(`${joinMatch.WHOIS_TYPE_ID}${memberId}`).setTitle('Who is this?');
    modal.addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('q').setLabel('Their name on fibersales.co').setStyle(TextInputStyle.Short).setMinLength(2).setMaxLength(60).setRequired(true)));
    await interaction.showModal(modal).catch(() => {});
    return;
  }
  if (interaction.isModalSubmit?.() && interaction.customId.startsWith(joinMatch.WHOIS_TYPE_ID)) {
    const memberId = interaction.customId.slice(joinMatch.WHOIS_TYPE_ID.length);
    await interaction.deferReply({ ephemeral: true }).catch(() => {});
    const roster = await fetchAccessRoster(undefined, { fresh: true });
    const hits = roster.ok ? joinMatch.searchHumans(roster, interaction.fields.getTextInputValue('q')) : [];
    if (!hits.length) { await interaction.editReply({ content: 'Nobody on fibersales.co by that name who still needs Discord. Check the spelling, or approve them on fibersales.co first.' }).catch(() => {}); return; }
    if (hits.length === 1) {
      const member = await interaction.guild.members.fetch(memberId).catch(() => null);
      const done = member ? await linkMemberToPerson(interaction.guild, member, hits[0].people[0], 'MANAGER_PICK').catch(() => ({ ok: false })) : { ok: false, reason: 'they left the server' };
      const text = done.ok ? `✅ <@${memberId}> is **${done.name}**. Matched by <@${interaction.user.id}>; name, access and market channel are set.` : `⚠ Couldn't match <@${memberId}>: ${done.reason || 'try again'}.`;
      await interaction.editReply({ content: text, allowedMentions: { parse: [] } }).catch(() => {});
      if (done.ok) await closeWhoIs(interaction.guild, memberId, text);
      return;
    }
    const { StringSelectMenuBuilder } = require('discord.js');
    const menu = new StringSelectMenuBuilder().setCustomId(`${joinMatch.WHOIS_ID}${memberId}`).setPlaceholder('Which one?').addOptions(hits.slice(0, 25).map((h) => ({ label: h.name.slice(0, 100), value: `${h.people[0].kind}:${h.people[0].id}`, ...(h.since ? { description: `Added ${h.since}` } : {}) })));
    await interaction.editReply({ content: `${hits.length} matches. Pick the right one:`, components: [new ActionRowBuilder().addComponents(menu)] }).catch(() => {});
    return;
  }
  if (interaction.isAutocomplete()) {
    try {
      const focused = interaction.options.getFocused(true);
      const subcommand = interaction.options.getSubcommand(false);
      const isMarketCreateChannel =
        interaction.commandName === 'market' &&
        subcommand === 'create' &&
        focused.name === 'channel';
      if (focused.name === 'channel_ref' || isMarketCreateChannel) {
        await interaction.respond(await buildChannelAutocompleteChoices(interaction.guild, focused.value));
        return;
      }
      // /admin uses "market_id"; /market uses the friendlier "market". Same picker behind both.
      if (focused.name !== 'market_id' && focused.name !== 'market') {
        await interaction.respond([]);
        return;
      }
      await interaction.respond(buildMarketAutocompleteChoices(focused.value));
    } catch (err) {
      console.error('[Pulse] Autocomplete failed:', err.message || err);
      await interaction.respond([]).catch(() => {});
    }
    return;
  }

  // --- Self-service real-name capture -------------------------------------------------------
  // Deliberately does NOT let people pick their own market (owner decision 2026-07-28) — someone
  // would land in the wrong channel or one they should not see. All this does is answer "who is
  // dboy1011?", which is the question that made the whole server hard to run. A manager still adds
  // them to a market afterwards with /market add.
  if (interaction.isButton() && interaction.customId === SET_NAME_ID) {
    const modal = new ModalBuilder().setCustomId(SET_NAME_ID).setTitle('Your name');
    modal.addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('realname').setLabel('Full name').setPlaceholder('Riley Graves')
          .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(60),
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('handle').setLabel('What do people call you? (optional)')
          .setPlaceholder('Mooch').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(20),
      ),
    );
    await interaction.showModal(modal).catch(() => {});
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId === SET_NAME_ID) {
    await interaction.deferReply({ ephemeral: true }).catch(() => {});
    // From the welcome DM there is no guild on the interaction; there is only one server.
    const guild = interaction.guild || client.guilds.cache.get(process.env.GUILD_ID) || client.guilds.cache.first();
    const realName = interaction.fields.getTextInputValue('realname').trim();
    const handle = (interaction.fields.getTextInputValue('handle') || '').trim() || null;
    const nickname = buildNickname(realName, handle);
    if (!realName || realName.length < 2) {
      await interaction.editReply({ content: 'That doesn\'t look like a full name. Tap Set My Name again and enter your first and last name.' }).catch(() => {});
      return;
    }

    let nicknameSet = false;
    let failureReason = null;
    try {
      const member = await guild.members.fetch(interaction.user.id);

      // Duplicate-name check. Two people showing the same nickname is exactly the confusion this
      // whole flow exists to remove, so warn rather than silently create a second "Noah Mills".
      await guild.members.fetch().catch(() => null);
      const clash = guild.members.cache.find(
        (m) => m.id !== member.id && m.displayName.replace(/\s*\(.*\)$/, '').toLowerCase() === realName.toLowerCase(),
      );

      try {
        await member.setNickname(nickname, 'Self-service real-name capture');
        nicknameSet = true;
      } catch (err) {
        // Discord refuses if their top role outranks Pulse, or they own the server. Expected for
        // managers — not an error the member should see as a failure.
        failureReason = err?.message || String(err);
      }

      // Access sync (2026-10-15): if this exact name is an active person in the OS, they get Member
      // right now and the link is saved, so no manager has to grant anything.
      const access = await accessSync.reconcileOne(guild, interaction.user.id).catch(() => null);
      const unlocked = access && (access.action === 'grant' || access.action === 'link_and_grant');
      // Now linked: drop them into their blitz chat right away (Discord follows the blitz board).
      if (unlocked) seatFromBlitzBoard(guild).catch(() => null);

      await interaction.editReply({
        content: nicknameSet
          ? [`Thanks. You'll show up as ${nickname}.`,
             clash ? `\n${clash.displayName} already uses that name. A manager will sort it out.` : '',
             unlocked ? '\nYou\'re set up. Your team channel opens as soon as you\'re on a blitz.'
                      : '\nA manager will confirm who you are, then your team channel opens.'].join('')
          : `Thanks, ${nickname}. A manager will update your name. Nothing else needed from you.`,
      }).catch(() => {});

      // Matched = nothing for a manager to do. Not matched = the one-tap picker (no commands).
      let posted = false;
      if (!unlocked && !(joinMatch.load().messages || {})[interaction.user.id]) {
        const roster = await fetchAccessRoster(undefined, { fresh: true });
        posted = roster.ok ? await askWhoIs(guild, interaction.user.id, roster).catch(() => false) : false;
        if (posted) { const st = joinMatch.load(); st.asked[interaction.user.id] = new Date().toISOString(); joinMatch.save(st); }
      }
      // Privacy-safe log: ids and outcome, never the entered name.
      console.log(`[Pulse] name capture user=${interaction.user.id} applied=${nicknameSet} clash=${Boolean(clash)} queued=${posted}`);
    } catch (err) {
      console.error(`[Pulse] name capture failed user=${interaction.user.id}: ${err?.message || err}`);
      await interaction.editReply({ content: 'Something went wrong saving that. A manager has been told, so you\'re not stuck.' }).catch(() => {});
      await notifyLog(guild, `⚠ Name capture failed for <@${interaction.user.id}> (\`@${interaction.user.username}\`). Set their nickname by hand.`);
    }
    return;
  }

  if (!interaction.isChatInputCommand()) return;

  try {
    if (!interaction.guild) {
      await interaction.reply({ content: 'Pulse commands only work in a server.', ephemeral: true });
      return;
    }

    const leaderboardPeriod = (raw) => {
      const mk = (tf) => ({ timeframe: tf, label: phase3PeriodLabel(tf) });
      const map = {
        daily: mk('daily'),
        yesterday: mk('yesterday'),
        week: mk('weekly'),
        weekly: mk('weekly'),
        'last-week': mk('lastweek'),
        lastweek: mk('lastweek'),
        month: mk('monthly'),
        monthly: mk('monthly'),
        'last-month': mk('lastmonth'),
        lastmonth: mk('lastmonth'),
        alltime: mk('alltime'),
      };
      return map[raw] || map.daily;
    };

    switch (interaction.commandName) {
      case 'log':
        await handleLog(interaction);
        break;
      case 'admin':
        await handleAdmin(interaction);
        break;
      case 'assign-rep':
        await handleAdminAssignRep(interaction);
        break;
      case 'unassign-rep':
        await handleAdminUnassignRep(interaction);
        break;
      case 'sync-permissions':
        await handleAdminSyncPermissions(interaction);
        break;
      case 'leaderboard': {
        const cfg = leaderboardPeriod(interaction.options.getString('period') || 'daily');
        await handlePhase3Leaderboard(interaction, cfg);
        break;
      }
      case 'blitz':
        await handlePhase3Leaderboard(interaction, { timeframe: 'alltime', label: phase3PeriodLabel('alltime') });
        break;
      case 'daily':
        await handlePhase3Leaderboard(interaction, { timeframe: 'daily', label: phase3PeriodLabel('daily') });
        break;
      case 'yesterday':
        await handlePhase3Leaderboard(interaction, { timeframe: 'yesterday', label: phase3PeriodLabel('yesterday') });
        break;
      case 'weekly':
        await handlePhase3Leaderboard(interaction, { timeframe: 'weekly', label: phase3PeriodLabel('weekly') });
        break;
      case 'lastweek':
        await handlePhase3Leaderboard(interaction, { timeframe: 'lastweek', label: phase3PeriodLabel('lastweek') });
        break;
      case 'monthly':
        await handlePhase3Leaderboard(interaction, { timeframe: 'monthly', label: phase3PeriodLabel('monthly') });
        break;
      case 'lastmonth':
        await handlePhase3Leaderboard(interaction, { timeframe: 'lastmonth', label: phase3PeriodLabel('lastmonth') });
        break;
      case 'master': {
        const period = interaction.options.getString('period') || 'daily';
        await handlePhase3Master(interaction, period);
        break;
      }
      case 'quarter':
        await handleQuarter(interaction);
        break;
      case 'markets':
        await handleMarkets(interaction);
        break;
      case 'market':
        await handleMarketRouter(interaction);
        break;
      case 'mydeals':
        await handlePhase3MyDeals(interaction);
        break;
      case 'share':
        await handleShare(interaction);
        break;
      case 'remove-last':
        await handleUndo(interaction);
        break;
      case 'correction':
        await handleCorrection(interaction);
        break;
      case 'reset-weekly':
        await handleResetWeekly(interaction);
        break;
      default:
        break;
    }
  } catch (e) {
    console.error(e);
    try {
      if (interaction.deferred) {
        await interaction.editReply({ content: 'Pulse hit an error.', embeds: [] }).catch(() => {});
      } else if (interaction.replied) {
        await interaction.followUp({ content: 'Pulse hit an error.', ephemeral: true }).catch(() => {});
      } else {
        await interaction.reply({ content: 'Pulse hit an error.', ephemeral: true }).catch(() => {});
      }
    } catch (_) {
      /* ignore */
    }
  }
});

/**
 * Graceful shutdown. Railway sends SIGTERM on every redeploy and on any manual stop; without this
 * the process is force-killed, which Railway records as a failure and then restarts under
 * ON_FAILURE. Exiting 0 tells the platform this was an orderly stop, not a crash.
 *
 * Kept deliberately small: close the Discord connection, release the lock (process-lock's own
 * 'exit' handler does that), exit 0. A hard timeout guarantees we exit even if destroy() hangs,
 * because Railway will SIGKILL us shortly anyway and a clean 0 is better than being killed.
 */
function installGracefulShutdown() {
  let stopping = false;
  const stop = (signal) => async () => {
    if (stopping) return;
    stopping = true;
    console.log(`[Pulse] ${signal} received — shutting down cleanly.`);
    const hardExit = setTimeout(() => process.exit(0), 4000);
    hardExit.unref?.();
    try { await client.destroy(); } catch { /* already gone */ }
    process.exit(0);
  };
  process.on('SIGTERM', stop('SIGTERM'));
  process.on('SIGINT', stop('SIGINT'));
}

async function startBot() {
  installGracefulShutdown();
  const lock = acquireProcessLock();
  if (!lock.ok) {
    console.error(
      `[Pulse] Another instance is already running (pid ${lock.pid}${lock.startedAt ? `, started ${lock.startedAt}` : ''}). Stop it before starting again.`,
    );
    process.exit(1);
  }

  try {
    const maintenance = await runStartupMaintenance();
    if (maintenance.backedUp.length) {
      console.log(`[Pulse] Startup backups: ${maintenance.backedUp.join(', ')}`);
    }
    if (maintenance.pruned > 0) {
      console.log(`[Pulse] Pruned ${maintenance.pruned} old backup file(s).`);
    }
  } catch (err) {
    console.warn('[Pulse] Startup maintenance skipped:', err.message || err);
  }

  try {
    const health = await collectStartupHealth();
    console.log(formatHealthReport(health));
  } catch (err) {
    console.error('Pulse startup health check failed:', err.message || err);
  }

  if (!token) {
    console.error('Missing DISCORD_TOKEN in .env');
    process.exit(1);
  }

  if (process.env.RAILWAY_ENVIRONMENT && !process.env.PULSE_DATA_DIR?.trim()) {
    const fsSync = require('fs');
    const dataMount = '/data';
    if (fsSync.existsSync(dataMount) && fsSync.statSync(dataMount).isDirectory()) {
      process.env.PULSE_DATA_DIR = dataMount;
      console.warn(
        '[Pulse] PULSE_DATA_DIR was not in Railway Variables — using volume mount at /data. Add PULSE_DATA_DIR=/data in Variables to silence this.',
      );
    } else {
      console.error(
        '[Pulse][FATAL] Railway deploy without PULSE_DATA_DIR — leaderboard will reset every deploy.',
      );
      console.error('[Pulse][FATAL] Add a volume at /data and set PULSE_DATA_DIR=/data, then redeploy.');
      console.error(
        `[Pulse][FATAL] Debug: service=${process.env.RAILWAY_SERVICE_NAME || '(unknown)'} · /data exists=${fsSync.existsSync(dataMount)}`,
      );
      process.exit(1);
    }
  }

  try {
    await client.login(token);
  } catch (err) {
    console.error('Pulse login failed:', err.message || err);
    process.exit(1);
  }
}

startBot();
