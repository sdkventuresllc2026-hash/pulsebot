/**
 * Discord access follows the org chart (owner 2026-10-15). No manager step.
 *
 * The Member role is the key to every channel but #welcome (access gate, 2026-10-15). This module
 * keeps that role in step with FiberSales OS:
 *   active person (matched by Discord id, or by exact real name after "Set My Name") → has Member
 *   inactive person (matched by Discord id)                                        → loses Member + market roles
 *   anyone the OS does not know                                                     → untouched (stays in #welcome)
 * Owner/Manager/bot role holders are never touched; neither is anyone whose top role outranks Pulse.
 *
 * planMember() is pure (unit-tested); reconcileAccess() applies plans; runs every 15 min + on events.
 */
const { fetchAccessRoster, postDiscordLink } = require('./fiberSalesOsClient');

const MEMBER_ROLE = 'Member';
const PROTECTED_ROLES = new Set(['Owner', 'Manager', 'Pulse', 'Bot', 'Sapphire']);
const KEEP_ROLES = new Set(['@everyone', 'Owner', 'Manager', 'Pulse', 'Bot', 'Sapphire', 'Pro', 'Vet', 'Rookie']);

const squash = (s) => String(s ?? '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9]/g, '');

/** Index the OS roster once per run. */
function indexRoster(roster) {
  const activeById = new Map();
  const inactiveById = new Map();
  // squashed name → 1 when it is one human (a Rep record, a Manager record, or both for a selling
  // manager), 2 when two different humans share it (two Rep records). Ambiguous names never link.
  const activeByName = new Map();
  const perKind = new Map();
  for (const p of roster.active || []) {
    if (p.discordUserId) activeById.set(p.discordUserId, p);
    const key = squash(p.name);
    if (!key) continue;
    const k = `${key}|${p.kind}`;
    perKind.set(k, (perKind.get(k) || 0) + 1);
    activeByName.set(key, Math.max(activeByName.get(key) || 1, perKind.get(k)));
  }
  for (const p of roster.inactive || []) if (p.discordUserId && !activeById.has(p.discordUserId)) inactiveById.set(p.discordUserId, p);
  const unlinkedActiveNames = new Map();
  for (const p of roster.active || []) if (!p.discordUserId) unlinkedActiveNames.set(squash(p.name), p);
  return { activeById, inactiveById, activeByName, unlinkedActiveNames };
}

/**
 * Decide what to do with one member. `m` is a plain shape so tests need no discord.js:
 * { id, username, displayName, isBot, roleNames: string[], outranksBot: boolean, hasMember: boolean }
 * Returns { action: 'grant' | 'strip' | 'link_and_grant' | 'none', reason, person? }
 */
function planMember(m, idx) {
  if (m.isBot) return { action: 'none', reason: 'bot' };
  if (m.outranksBot || m.roleNames.some((r) => PROTECTED_ROLES.has(r))) return { action: 'none', reason: 'protected' };
  const active = idx.activeById.get(m.id);
  if (active) return m.hasMember ? { action: 'none', reason: 'active, has Member', person: active } : { action: 'grant', reason: 'active on the org chart', person: active };
  const inactive = idx.inactiveById.get(m.id);
  if (inactive) return m.hasMember || m.roleNames.some((r) => !KEEP_ROLES.has(r)) ? { action: 'strip', reason: 'inactive in FiberSales OS', person: inactive } : { action: 'none', reason: 'inactive, nothing to remove', person: inactive };
  // Name match: only an exact, unique real name against an active person with no link yet.
  for (const candidate of [m.displayName, m.username]) {
    const key = squash(candidate);
    const person = key ? idx.unlinkedActiveNames.get(key) : null;
    if (person && idx.activeByName.get(key) === 1) return { action: 'link_and_grant', reason: `name matches ${person.name}`, person };
  }
  return { action: 'none', reason: 'unknown to the OS' };
}

function shapeOf(member, botTopPosition, memberRoleId) {
  return {
    id: member.id, username: member.user.username, displayName: member.displayName, isBot: member.user.bot,
    roleNames: [...member.roles.cache.values()].map((r) => r.name),
    outranksBot: member.roles.highest.position >= botTopPosition,
    hasMember: Boolean(memberRoleId) && member.roles.cache.has(memberRoleId),
  };
}

async function applyPlan(guild, member, plan, memberRole, { apply = true, log = console.log, fetchImpl } = {}) {
  const botTop = guild.members.me.roles.highest.position;
  if (plan.action === 'grant' || plan.action === 'link_and_grant') {
    if (plan.action === 'link_and_grant') {
      const linked = apply ? await postDiscordLink({ discordUserId: member.id, name: plan.person.name }, fetchImpl) : { ok: true, linked: true };
      if (!linked.ok || !linked.linked) { log(`[access] ${member.displayName}: name matched ${plan.person.name} but OS did not link (${linked.reason || linked.message || 'unknown'}), no role change`); return false; }
    }
    log(`[access] ${apply ? 'grant' : 'would grant'} Member → ${member.displayName} (${plan.reason})`);
    if (apply) await member.roles.add(memberRole, `Access sync: ${plan.reason}`);
    return true;
  }
  if (plan.action === 'strip') {
    const strip = [...member.roles.cache.values()].filter((r) => !KEEP_ROLES.has(r.name) && r.position < botTop);
    log(`[access] ${apply ? 'strip' : 'would strip'} ${strip.map((r) => r.name).join(', ') || 'nothing'} ← ${member.displayName} (${plan.reason})`);
    if (apply && strip.length) await member.roles.remove(strip, `Access sync: ${plan.reason}`);
    return strip.length > 0;
  }
  return false;
}

/** Whole-server pass. Returns { granted, stripped, linked, skipped } or null when the OS is unreachable. */
async function reconcileAccess(guild, opts = {}) {
  const roster = await fetchAccessRoster(opts.fetchImpl);
  if (!roster.ok) { (opts.log || console.log)(`[access] OS roster unavailable: ${roster.message || roster.status}`); return null; }
  const idx = indexRoster(roster);
  const memberRole = guild.roles.cache.find((r) => r.name === MEMBER_ROLE);
  if (!memberRole) { (opts.log || console.log)('[access] Member role not found, nothing done'); return null; }
  const members = await guild.members.fetch();
  const botTop = guild.members.me.roles.highest.position;
  const out = { granted: 0, stripped: 0, linked: 0, skipped: 0, lines: [] };
  for (const member of members.values()) {
    const plan = planMember(shapeOf(member, botTop, memberRole.id), idx);
    if (plan.action === 'none') { out.skipped++; continue; }
    try {
      const changed = await applyPlan(guild, member, plan, memberRole, opts);
      if (!changed) continue;
      if (plan.action === 'strip') out.stripped++; else out.granted++;
      if (plan.action === 'link_and_grant') out.linked++;
      out.lines.push(`${plan.action === 'strip' ? '➖' : '➕'} ${member.displayName} — ${plan.reason}`);
    } catch (err) {
      (opts.log || console.log)(`[access] ${member.displayName}: ${err?.message || err}`);
    }
  }
  return out;
}

/** One person, right after "Set My Name" or /market add. */
async function reconcileOne(guild, userId, opts = {}) {
  const roster = await fetchAccessRoster(opts.fetchImpl, { fresh: true });
  if (!roster.ok) return null;
  const memberRole = guild.roles.cache.find((r) => r.name === MEMBER_ROLE);
  const member = await guild.members.fetch(userId).catch(() => null);
  if (!memberRole || !member) return null;
  const plan = planMember(shapeOf(member, guild.members.me.roles.highest.position, memberRole.id), indexRoster(roster));
  if (plan.action === 'none') return plan;
  await applyPlan(guild, member, plan, memberRole, opts);
  return plan;
}

// ---------- Group board roles (Danny 2026-12-09): "Board ROS", "Board TDA", "Board QC" ----------
// They open each group's #leaderboard and #wins. Replaces the Selling role. Behind BOARD_GROUPS_LIVE=1; the groups come
// from BOARD_GROUPS (discord-boards.boardGroups) and BOARD_ROLE_EXTRA_IDS adds people by hand (DLO in Board QC).
// Danny makes the roles and the channel permissions; the bot only adds and removes the roles.
const { boardGroups, boardExtraIds, groupOfBoard } = require('./discord-boards');
const BOARD_DAYS = 30;
const BOARD_PROTECTED = new Set(['Owner', 'Pulse', 'Bot']); // managers are in now: they hold their group's role
const BOARD_RANK = (b) => (b === 'hidden' ? 3 : String(b || '').startsWith('group:') ? 2 : b ? 1 : 0);
const etDay = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/**
 * Pure. members: shapeOf() shapes; roster from fetchAccessRoster; today = ET day; groups from boardGroups();
 * extra: role name → Set of Discord ids who always hold it.
 * A person holds their group's role when they are in that group AND (a sale in the last 30 ET days OR joined in the
 * last 30 OR they are a manager). Day 30 is in. One human, many records: a sale or start on any, their strongest board.
 * Returns [{ id, role, action: 'add' | 'remove' }], or null when the read failed or the OS has no lastSale (change nothing).
 */
function planBoardRoles(members, roster, today, groups, extra = new Map()) {
  if (!roster?.ok || !Array.isArray(roster.active) || !roster.active.length || roster.active.some((p) => !('lastSale' in p))) return null;
  const keyOf = (p) => p.human || squash(p.name);
  const humans = new Map();
  for (const p of roster.active) {
    const h = humans.get(keyOf(p)) || humans.set(keyOf(p), { ids: new Set(), board: null, start: null, lastSale: null, manager: false }).get(keyOf(p));
    if (p.discordUserId) h.ids.add(p.discordUserId);
    if (BOARD_RANK(p.board) > BOARD_RANK(h.board)) h.board = p.board;
    if (p.since && (!h.start || p.since < h.start)) h.start = p.since;
    if (p.lastSale && (!h.lastSale || p.lastSale > h.lastSale)) h.lastSale = p.lastSale;
    if (p.kind === 'manager') h.manager = true;
  }
  const recent = (day) => Boolean(day) && daysBetween(day, today) <= BOARD_DAYS;
  const wanted = new Map(); // Discord id → role names
  const want = (id, role) => (wanted.get(id) || wanted.set(id, new Set()).get(id)).add(role);
  for (const h of humans.values()) {
    const g = groupOfBoard(h.board, groups); // a hidden board is in no group
    if (g && (h.manager || recent(h.lastSale) || recent(h.start))) for (const id of h.ids) want(id, g.role);
  }
  for (const [role, ids] of extra) if (groups.some((g) => g.role === role)) for (const id of ids) want(id, role);
  const out = [];
  for (const m of members) {
    if (m.isBot || m.outranksBot || m.roleNames.some((r) => BOARD_PROTECTED.has(r))) continue;
    for (const role of new Set(groups.map((g) => g.role))) {
      const should = Boolean(wanted.get(m.id)?.has(role)), has = m.roleNames.includes(role);
      if (should && !has) out.push({ id: m.id, role, action: 'add' });
      if (!should && has) out.push({ id: m.id, role, action: 'remove' });
    }
  }
  return out;
}

/** Whole-server pass, part of the 15 minute access sync. Does nothing at all unless BOARD_GROUPS_LIVE=1. */
async function syncBoardRoles(guild, { env = process.env, log = console.log, fetchImpl, now = new Date() } = {}) {
  if (env.BOARD_GROUPS_LIVE !== '1') return null;
  const all = boardGroups(env);
  const roleOf = new Map(all.map((g) => [g.role, guild.roles.cache.find((r) => r.name === g.role)]));
  const missing = [...roleOf].filter(([, r]) => !r).map(([n]) => n);
  if (missing.length) log(`[board roles] no ${missing.map((n) => `"${n}"`).join(', ')} role in ${guild.name}; those groups skipped`);
  const groups = all.filter((g) => roleOf.get(g.role));
  if (!groups.length) return null;
  const roster = await fetchAccessRoster(fetchImpl);
  // The access pass just loaded every member; a second full fetch within 30 s is rate limited by Discord (12/10).
  const members = guild.members.cache?.size >= (guild.memberCount || Infinity) ? guild.members.cache : await guild.members.fetch();
  const botTop = guild.members.me.roles.highest.position;
  const plan = planBoardRoles([...members.values()].map((m) => shapeOf(m, botTop, null)), roster, etDay(now), groups, boardExtraIds(env));
  if (!plan) { log('[board roles] OS roster unavailable or has no lastSale, nothing changed'); return null; }
  const out = { added: 0, removed: 0 };
  for (const { id, role, action } of plan) {
    const member = members.get(id);
    try {
      if (action === 'add') { await member.roles.add(roleOf.get(role), `${role}: in the group, and sold, joined or manages in the last 30 days`); out.added++; }
      else { await member.roles.remove(roleOf.get(role), `${role}: not in the group, or no sale and no start in 30 days`); out.removed++; }
    } catch (err) {
      log(`[board roles] ${member?.displayName || id}: ${err?.message || err}`);
    }
  }
  return out;
}

module.exports = { planMember, indexRoster, reconcileAccess, reconcileOne, squash, planBoardRoles, syncBoardRoles };
