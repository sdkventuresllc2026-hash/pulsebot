/**
 * Card = chat exactly (owner 2026-12-01). The fibersales.co blitz board is the boss of blitz chats: each active card
 * has one chat with its name, and the people in it are the people on the card. Chats with no active card are left
 * alone (the blitz lifecycle archives those). Nothing here deletes a channel.
 *
 * planBoardSync() is pure (unit-tested). gatherBoardState() reads Discord + the market store into its input.
 * index.js runs it next to the seat pass, behind PULSE_BOARD_SYNC = off | preview (default) | live.
 */
const { PermissionFlagsBits, OverwriteType } = require('discord.js');
const { listMarkets, normalizeMarketId } = require('./deal-channels');
const { TFIBER_PROOF_SHOT } = require('./join-match');

/** The one crew chat topic (Danny 12/11), word for word. No city on the market = it starts at "Log a deal". */
function crewTopic(market, tfiber) {
  const where = [market?.city, market?.state].filter(Boolean).join(', ');
  const how = tfiber
    ? `Log a deal: post the speed, like 1g or 2g, with ${TFIBER_PROOF_SHOT}.`
    : 'Log a deal: post the speed, like 1g or 2x 1g.';
  return where ? `${where}. ${how}` : how;
}

/** Channel name the bot gives a market (same slug as /market rename and new blitz chats). */
const slug = (name) => normalizeMarketId(name);

/** First free market id for a new card chat. Ids are permanent (deal logs carry them), so never reuse one. */
function uniqueMarketId(name, takenIds) {
  const base = slug(name) || 'blitz';
  let id = base;
  for (let n = 2; takenIds.has(id); n++) id = `${base}-${n}`;
  return id;
}

/**
 * cards       [{ id, name, members: discordUserId[] }]  every ACTIVE card (roster.blitzes); not an array = old OS, do nothing
 * markets     [{ marketId, marketName, blitzId, chat }] chat = live channel name, or null when the channel is gone
 * chatMembers { marketId: discordUserId[] }              everyone who can see that chat today
 * exemptIds   Set: Owner, Administrator, the bot. Never removed, never seated by this.
 * managerIds  Set: Manager role. Managers keep every card's chat; reps get exactly one.
 * linkedIds   Set (optional): Discord ids the OS knows. Someone the OS cannot see is never removed (they may be on
 *             the card but not linked yet).
 */
function planBoardSync({ cards, markets = [], chatMembers = {}, exemptIds = new Set(), managerIds = new Set(), linkedIds = null }) {
  const plan = { renames: [], creates: [], removes: [], adds: [], links: [], carriers: [] };
  if (!Array.isArray(cards)) return plan;
  const activeIds = new Set(cards.map((c) => c.id));
  const claimed = new Set();
  const inChat = (marketId, uid) => Boolean(marketId) && (chatMembers[marketId] || []).includes(uid);
  const repCards = new Map(); // rep id -> [{ card, market }]

  for (const card of cards) {
    let market = markets.find((m) => m.blitzId === card.id && !claimed.has(m.marketId));
    const byId = Boolean(market);
    if (!market) {
      // Exact name only (never fuzzy), and never a chat that belongs to another active card.
      const free = markets.filter((m) => !claimed.has(m.marketId) && (!m.blitzId || !activeIds.has(m.blitzId)));
      const lower = String(card.name).trim().toLowerCase();
      // Display name only, never the market id: ids outlive renames (old #carolinas is now #baton-rouge, id "carolinas").
      market = free.find((m) => String(m.marketName || '').trim().toLowerCase() === lower);
      if (market) plan.links.push({ marketId: market.marketId, blitzId: card.id });
    }
    if (market) claimed.add(market.marketId);
    const marketId = market?.marketId || null;
    const chat = market?.chat || slug(card.name);

    // The card's carrier fills a chat that has none, so Pulse checks T-Fiber screenshots there (Danny 12/9: #lexington
    // and #clayton never sent one to the app). Fill only: a carrier set by hand is never overwritten.
    if (market && card.isp && !market.isp) plan.carriers.push({ marketId, isp: card.isp });
    if (!market || !market.chat) plan.creates.push({ cardId: card.id, name: card.name, marketId, chat, ...(card.isp ? { isp: card.isp } : {}) });
    else if (byId && market.marketName !== card.name) {
      const taken = markets.some((m) => m.marketId !== marketId && String(m.marketName || '').trim().toLowerCase() === String(card.name).trim().toLowerCase());
      const prefix = (market.chat.match(/^[^a-z0-9]*/i) || [''])[0]; // the rename keeps the chat's emoji
      plan.renames.push({ marketId, chat: market.chat, from: market.marketName, to: card.name, toChat: `${prefix}${slug(card.name)}`, ...(taken ? { blocked: true } : {}) });
    }

    const onCard = new Set(card.members || []);
    if (market?.chat) {
      for (const uid of chatMembers[marketId] || []) {
        if (onCard.has(uid) || exemptIds.has(uid) || (linkedIds && !linkedIds.has(uid))) continue;
        plan.removes.push({ marketId, chat, userId: uid });
      }
    }
    for (const uid of onCard) {
      if (exemptIds.has(uid)) continue;
      if (managerIds.has(uid)) { if (!inChat(marketId, uid)) plan.adds.push({ cardId: card.id, cardName: card.name, marketId, chat, userId: uid, manager: true }); }
      else repCards.set(uid, [...(repCards.get(uid) || []), { card, marketId, chat }]);
    }
  }
  // A rep on two cards (rare) is fine in either chat; only seat them when they are in none.
  for (const [uid, list] of repCards) {
    if (list.some((x) => inChat(x.marketId, uid))) continue;
    const { card, marketId, chat } = list[0];
    plan.adds.push({ cardId: card.id, cardName: card.name, marketId, chat, userId: uid, manager: false });
  }
  return plan;
}

/** The #pulse-log text. '' when there is nothing to do. Owner-approved wording only: plain, real names, no dashes. */
function formatBoardSync(plan, { personName = (id) => id, preview = true } = {}) {
  const lines = [];
  for (const r of plan.renames) lines.push(r.blocked ? `Cannot rename #${r.chat} to #${r.toChat}: another chat already has that name` : `Rename: #${r.chat} to #${r.toChat}`);
  for (const c of plan.creates) lines.push(`New chat: #${c.chat}`);
  const grouped = (items) => {
    const by = new Map();
    for (const x of items) by.set(x.chat, [...(by.get(x.chat) || []), personName(x.userId)]);
    return [...by];
  };
  for (const [chat, names] of grouped(plan.removes)) lines.push(`Remove from #${chat}: ${names.join(', ')}`);
  for (const [chat, names] of grouped(plan.adds)) lines.push(`Add to #${chat}: ${names.join(', ')}`);
  if (!lines.length) return '';
  const head = preview ? 'Board sync preview (nothing changed yet)' : 'Board sync';
  // Discord caps a message at 2000 characters.
  const out = [head];
  for (let i = 0; i < lines.length; i++) {
    if ([...out, lines[i]].join('\n').length > 1900) { out.push(`and ${lines.length - i} more lines`); break; }
    out.push(lines[i]);
  }
  return out.join('\n');
}

/** Read Discord + the market store into planBoardSync's input. Only people in the server count. */
async function gatherBoardState(guild, roster, { botId, managerRoleId, isExempt = () => false }) {
  if (guild.members.cache.size < (guild.memberCount || 0)) await guild.members.fetch().catch(() => null); // the GuildMembers intent keeps the cache current
  const here = guild.members.cache;
  const exemptIds = new Set([botId].filter(Boolean));
  const managerIds = new Set();
  for (const m of here.values()) {
    if (m.user.bot || isExempt(m)) exemptIds.add(m.id);
    if (managerRoleId && m.roles.cache.has(managerRoleId)) managerIds.add(m.id);
  }
  const linkedIds = new Set([...(roster.active || []), ...(roster.inactive || [])].map((p) => p.discordUserId).filter(Boolean).map(String));
  const markets = [];
  const chatMembers = {};
  for (const m of listMarkets()) {
    const channels = (m.channelIds || []).map((id) => guild.channels.cache.get(id)).filter(Boolean);
    markets.push({ marketId: m.marketId, marketName: m.marketName, isp: m.isp || null, blitzId: m.boardCardId || null, chat: channels[0]?.name || null });
    // Who can see it: the record (reps + managers), the market role, and anyone given the channel by hand.
    const ids = new Set([...(m.repUserIds || []), ...(m.managerUserIds || [])].map(String));
    if (m.roleId) guild.roles.cache.get(m.roleId)?.members?.forEach((mem) => ids.add(mem.id));
    for (const ch of channels) {
      ch.permissionOverwrites?.cache?.forEach((o) => { if (o.type === OverwriteType.Member && o.allow.has(PermissionFlagsBits.ViewChannel)) ids.add(o.id); });
    }
    chatMembers[m.marketId] = [...ids].filter((id) => here.has(id));
  }
  const cards = Array.isArray(roster.blitzes)
    ? roster.blitzes.map((c) => ({ id: String(c.id), name: String(c.name), isp: c.isp ? String(c.isp) : null, members: (c.members || []).map(String).filter((id) => here.has(id)) }))
    : null;
  return { cards, markets, chatMembers, exemptIds, managerIds, linkedIds };
}

/** What /market add says about the card (owner 2026-12-03). res = postBlitzSeat result, or null when the chat has no card. */
function cardSeatText(res, cardName) {
  if (!res) return 'This chat has no blitz card, so nothing else changes.';
  if (res.ok && res.added) return `Also put on the ${res.card || cardName} card, so the chat keeps them.`;
  if (res.ok && res.already) return `Already on the ${res.card || cardName} card.`;
  return `⚠ Could not put them on the ${cardName} card (${res.reason || res.message || 'unknown'}). Add them on fibersales.co or the bot takes them back out.`;
}

const TFIBER = /t[-\s]?fiber|t[-\s]?mobile|\btmo\b/i;
const NOT_IN_APP = new Set(['NEEDS_SCREENSHOT', 'UNLINKED_USER', 'NEEDS_REVIEW', 'EXPIRED', 'WAIVED']);
/** Nightly check (Danny 12/9, "how can this not be caught"): a T-Fiber chat (its card or its market says so) that logged
 *  2+ deals today with not one screenshot reaching the app. #lexington and #clayton went 3 days like that unseen.
 *  chats: [{ name, channelIds, isp, cardIsp }]. dayOf(log) = the log's day key. Returns [{ chat, deals }]. */
function proofGaps(logs, chats, day, dayOf) {
  const out = [];
  for (const c of chats) {
    if (!TFIBER.test(c.cardIsp || '') && !TFIBER.test(c.isp || '')) continue;
    const ids = new Set((c.channelIds || []).map(String));
    const deals = (logs || []).filter((l) => !l.removed && ids.has(String(l.channelId)) && dayOf(l) === day);
    const reached = deals.some((l) => l.tfiberOsOrderId || (l.tfiberProofStatus && !NOT_IN_APP.has(l.tfiberProofStatus)));
    if (deals.length >= 2 && !reached) out.push({ chat: c.name, deals: deals.length });
  }
  return out;
}

module.exports = { crewTopic, proofGaps, cardSeatText, planBoardSync, formatBoardSync, gatherBoardState, uniqueMarketId, slug };
