/**
 * Discord user id -> name on fibersales.co (owner 2026-10-16: boards and deal logs show real names,
 * not "B Ray" / "Marcus"). Refreshed from the access roster every time the bot fetches it.
 * Unlinked people keep their Discord name.
 */
const SELLING_PROFILE = /\s*[—–-]\s*selling profile\s*$|\s*\(selling profile\)\s*$/i;
let names = new Map();

/** "Andrew moody" -> "Andrew Moody" (Danny 12/10): every word starts with a capital; the rest stays as typed (McInnis). */
function tidy(name) {
  const n = String(name || '').replace(SELLING_PROFILE, '').replace(/\s+/g, ' ').trim();
  return n.replace(/(^|[\s'-])(\p{Ll})/gu, (m, a, c) => a + c.toUpperCase())
    .replace(/\bMc(\p{Ll})/gu, (m, c) => 'Mc' + c.toUpperCase()); // Mcinnis -> McInnis (Danny 12/11)
}

function setFromRoster(people) {
  const next = new Map();
  for (const p of people || []) if (p?.discordUserId && p.name) next.set(String(p.discordUserId), tidy(p.name));
  if (next.size) names = next;
}

function realName(userId, fallback) {
  return (userId && names.get(String(userId))) || (fallback ? tidy(fallback) : fallback);
}

module.exports = { setFromRoster, realName, tidy };
