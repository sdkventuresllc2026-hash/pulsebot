/**
 * Discord follows the blitz board (owner 2026-10-15): no /market add for managers to learn.
 * A linked person on an active blitz on fibersales.co gets that blitz's chat. Blitz name = chat
 * (market) name, exact match only. Reps get exactly one chat (a blitz move moves them); managers
 * ADD the chat to the ones they have. Nobody on no blitz is touched; nothing here ever un-seats
 * (board-sync.js trims chats to their card, behind PULSE_BOARD_SYNC).
 *
 * planSeat() is pure (unit-tested); seatAll() applies plans after each access-sync pass.
 */
const { resolveMarket } = require('./deal-channels');
const marketAssignments = require('./market-assignments');
const { assignRepToMarket } = require('./market-access');

/** discordUserId → blitz name. A selling manager has two records; whichever carries a blitz wins. */
function blitzByDiscordId(roster) {
  const out = new Map();
  for (const p of roster.active || []) if (p.discordUserId && p.blitz) out.set(p.discordUserId, p.blitz);
  return out;
}

/**
 * m = { isBot, isOwner, isManager, repMarkets: string[], managerMarkets: string[] }
 * market = { marketId } | null (no chat with that exact name)
 */
function planSeat(m, blitz, market) {
  if (!blitz || m.isBot || m.isOwner) return { action: 'none' };
  if (!market) return { action: 'no_chat', blitz };
  if (m.isManager) return m.managerMarkets.includes(market.marketId) || m.repMarkets.includes(market.marketId) ? { action: 'none' } : { action: 'manager', marketId: market.marketId };
  return m.repMarkets.length === 1 && m.repMarkets[0] === market.marketId ? { action: 'none' } : { action: 'rep', marketId: market.marketId };
}

function exactMarket(name) {
  const r = resolveMarket(name);
  if (!r || r.matchedBy === 'fuzzy') return null;
  // An id match counts only when the chat still carries that name: ids outlive renames (id "carolinas" is #baton-rouge).
  if (r.matchedBy === 'id' && String(r.market.marketName || '').trim().toLowerCase() !== String(name).trim().toLowerCase()) return null;
  return r.market;
}

/** Linked, working (roster `invite`), in the server, and on no blitz card under any of their records. */
function noCardPeople(guild, roster) {
  const active = roster.active || [];
  const humansWithCard = new Set(active.filter((p) => p.blitz).map((p) => p.human || p.name));
  const out = new Map();
  for (const p of active) {
    if (!p.discordUserId || !p.invite || humansWithCard.has(p.human || p.name)) continue;
    const m = guild.members.cache.get(p.discordUserId);
    if (!m || m.user.bot || m.roles.cache.some((r) => r.name === 'Owner')) continue;
    out.set(p.discordUserId, { discordUserId: p.discordUserId, name: String(p.name).replace(/\s*[—–-]\s*selling profile\s*$/i, '').trim() });
  }
  return [...out.values()];
}

/** Seat one person in one chat: managers ADD it, reps move to it (exactly one). Also used by the board sync. */
async function seatOne(guild, userId, marketId, isManager, { managerRoleId } = {}) {
  if (isManager) marketAssignments.addManagerMarketAssignment(userId, marketId);
  else {
    marketAssignments.assignRepMarket(userId, marketId);
    await assignRepToMarket(guild, userId, marketId, { managerRoleId });
  }
  await marketAssignments.reconcileMemberMarketRoles(guild, userId);
}

async function seatAll(guild, roster, { managerRoleId, log = console.log } = {}) {
  const seats = blitzByDiscordId(roster);
  const out = { seated: 0, lines: [], seatedPeople: [], missingChats: new Set(), noCard: noCardPeople(guild, roster) };
  for (const [userId, blitz] of seats) {
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) continue; // not in the server yet; picked up on a later pass
    const roleNames = [...member.roles.cache.values()].map((r) => r.name);
    const plan = planSeat({
      isBot: member.user.bot,
      isOwner: roleNames.includes('Owner'),
      isManager: Boolean(managerRoleId && member.roles.cache.has(managerRoleId)),
      repMarkets: marketAssignments.getRepMarkets(userId),
      managerMarkets: marketAssignments.getManagerMarkets(userId),
    }, blitz, exactMarket(blitz));
    if (plan.action === 'no_chat') { out.missingChats.add(blitz); continue; }
    if (plan.action === 'none') continue;
    try {
      await seatOne(guild, userId, plan.marketId, plan.action === 'manager', { managerRoleId });
      out.seated++;
      out.lines.push(`💬 ${member.displayName} → #${blitz} channel (on the ${blitz} blitz)`);
      const mk = exactMarket(blitz);
      out.seatedPeople.push({ userId, joinedAt: member.joinedTimestamp || 0, channelId: (mk?.channelIds || [])[0] || null, tfiber: /t[-\s]?fiber|t[-\s]?mobile|tmo/i.test(mk?.isp || '') });
    } catch (err) {
      log(`[seat] ${member.displayName} → ${blitz}: ${err?.message || err}`);
    }
  }
  return out;
}

module.exports = { planSeat, blitzByDiscordId, seatAll, seatOne, noCardPeople };
