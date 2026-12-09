function osBaseUrl() {
  return String(process.env.FIBERSALES_OS_URL || process.env.PULSE_OS_BASE_URL || '').replace(/\/+$/, '');
}

function osSecret() {
  return process.env.PULSE_OS_SECRET || process.env.DISCORD_PROOF_SECRET || '';
}

function isFiberSalesOsConfigured() {
  return !!(osBaseUrl() && osSecret());
}

/** Details added after the first proof: a follow-up screenshot, a typed install time, the tapped speed
 *  (owner 2026-10-19). Returns the OS answer ({ found, orderId, missingFields, sourceMessageId, … }) or null. Never throws. */
async function postOrderDetails(payload, fetchImpl = fetch) {
  if (!isFiberSalesOsConfigured()) return null;
  try {
    const response = await fetchImpl(`${osBaseUrl()}/api/internal/discord/order-details`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pulse-os-secret': osSecret() },
      body: JSON.stringify(payload),
    });
    const json = await response.json().catch(() => null);
    return response.ok && !json?.error ? (json?.data ?? json) : null;
  } catch (err) {
    console.error('[Pulse][T-Fiber] order details failed:', err?.message || err);
    return null;
  }
}

async function postTfiberDiscordProof(payload, fetchImpl = fetch) {
  if (!isFiberSalesOsConfigured()) {
    return {
      ok: false,
      disabled: true,
      status: 'SYNC_DISABLED',
      message: 'FiberSales OS sync is not configured on PulseBot.',
    };
  }

  const response = await fetchImpl(`${osBaseUrl()}/api/internal/discord/tfiber-proof`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-pulse-os-secret': osSecret(),
    },
    body: JSON.stringify(payload),
  });
  const json = await response.json().catch(() => null);
  if (!response.ok || json?.error) {
    return {
      ok: false,
      status: json?.data?.status || 'SYNC_FAILED',
      message: json?.error || `FiberSales OS returned HTTP ${response.status}.`,
      httpStatus: response.status,
    };
  }
  return {
    ok: true,
    ...(json?.data || {}),
  };
}

/** A crew renamed its market: keep the OS blitz in step (name + location). Never throws. */
async function postBlitzMove({ market, name, location }, fetchImpl = fetch) {
  if (!isFiberSalesOsConfigured()) return { ok: false, disabled: true };
  try {
    const response = await fetchImpl(`${osBaseUrl()}/api/internal/discord/blitz-move`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pulse-os-secret': osSecret() },
      body: JSON.stringify({ market, name, location }),
    });
    const json = await response.json().catch(() => null);
    if (!response.ok || json?.error) return { ok: false, message: json?.error || `HTTP ${response.status}` };
    return { ok: true, ...(json?.data || {}) };
  } catch (err) {
    return { ok: false, message: err?.message || String(err) };
  }
}

/** /market add on a chat that follows a card: put the person on that card too (owner 2026-12-03). Never throws. */
async function postBlitzSeat({ blitzId, discordUserId }, fetchImpl = fetch) {
  if (!isFiberSalesOsConfigured()) return { ok: false, message: 'OS not configured' };
  try {
    const response = await fetchImpl(`${osBaseUrl()}/api/internal/discord/blitz-seat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pulse-os-secret': osSecret() },
      body: JSON.stringify({ blitzId, discordUserId }),
    });
    const json = await response.json().catch(() => null);
    if (!response.ok || json?.error) return { ok: false, message: json?.error || `HTTP ${response.status}` };
    if (json?.data?.added) clearAccessRosterCache(); // the next board pass must see the new seat
    return { ok: true, ...(json?.data || {}) };
  } catch (err) {
    return { ok: false, message: err?.message || String(err) };
  }
}

// Owner 2026-11-24 (Vercel CPU pause): seven timers asked the OS for the same roster every 3 to 15 minutes. One shared copy,
// at most 5 minutes old, serves them all. A link (postDiscordLink) clears it; Set My Name / who-is taps pass { fresh: true }.
const ROSTER_TTL_MS = 5 * 60 * 1000;
let rosterCache = { at: 0, value: null, inflight: null };
function clearAccessRosterCache() { rosterCache = { at: 0, value: null, inflight: null }; }

/** Who is active / inactive on the org chart, with Discord ids (access sync, 2026-10-15). Never throws. */
async function fetchAccessRoster(fetchImpl = fetch, { fresh = false } = {}) {
  if (fetchImpl !== fetch) return fetchAccessRosterNow(fetchImpl); // tests: never cached
  if (!fresh && rosterCache.value && Date.now() - rosterCache.at < ROSTER_TTL_MS) return rosterCache.value;
  if (!fresh && rosterCache.inflight) return rosterCache.inflight;
  const p = fetchAccessRosterNow(fetchImpl).then((v) => { if (v.ok) rosterCache = { at: Date.now(), value: v, inflight: null }; else rosterCache.inflight = null; return v; });
  rosterCache.inflight = p;
  return p;
}

async function fetchAccessRosterNow(fetchImpl) {
  if (!isFiberSalesOsConfigured()) return { ok: false, disabled: true, status: 'SYNC_DISABLED' };
  try {
    const response = await fetchImpl(`${osBaseUrl()}/api/internal/discord/access`, { headers: { 'x-pulse-os-secret': osSecret() } });
    const json = await response.json().catch(() => null);
    if (!response.ok || json?.error) return { ok: false, message: json?.error || `HTTP ${response.status}` };
    const active = json?.data?.active || [];
    require('./real-names').setFromRoster(active);
    return { ok: true, active, inactive: json?.data?.inactive || [], doorsSyncedAt: json?.data?.doorsSyncedAt ?? null, blitzes: Array.isArray(json?.data?.blitzes) ? json.data.blitzes : null };
  } catch (err) {
    return { ok: false, message: err?.message || String(err) };
  }
}

/** Link a Discord account: exact unique name, or an exact person ({ kind, id }) from a personal
 *  invite join (matchedBy 'INVITE') or a manager's one-tap pick. Never throws. */
async function postDiscordLink({ discordUserId, name, person, matchedBy }, fetchImpl = fetch) {
  if (!isFiberSalesOsConfigured()) return { ok: false, disabled: true };
  try {
    const response = await fetchImpl(`${osBaseUrl()}/api/internal/discord/access`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pulse-os-secret': osSecret() },
      body: JSON.stringify({ discordUserId, name, person, matchedBy }),
    });
    const json = await response.json().catch(() => null);
    if (!response.ok || json?.error) return { ok: false, message: json?.error || `HTTP ${response.status}` };
    clearAccessRosterCache(); // the roster just changed (a new Discord link)
    return { ok: true, ...(json?.data || {}) };
  } catch (err) {
    return { ok: false, message: err?.message || String(err) };
  }
}

/** Store/remove personal invite codes in the OS (fibersales.co/discord reads them). Never throws. */
async function postInviteCodes({ set = [], remove = [] }, fetchImpl = fetch) {
  if (!isFiberSalesOsConfigured()) return { ok: false, disabled: true };
  try {
    const response = await fetchImpl(`${osBaseUrl()}/api/internal/discord/invites`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-pulse-os-secret': osSecret() }, body: JSON.stringify({ set, remove }),
    });
    const json = await response.json().catch(() => null);
    if (!response.ok || json?.error) return { ok: false, message: json?.error || `HTTP ${response.status}` };
    return { ok: true, ...(json?.data || {}) };
  } catch (err) {
    return { ok: false, message: err?.message || String(err) };
  }
}

/** Weekly roster check (2026-10-15): applies auto-adds in the OS and returns the #management text. Never throws. */
async function postRosterCheck(fetchImpl = fetch) {
  if (!isFiberSalesOsConfigured()) return { ok: false, disabled: true };
  try {
    const response = await fetchImpl(`${osBaseUrl()}/api/internal/discord/roster-check`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-pulse-os-secret': osSecret() }, body: '{}',
    });
    const json = await response.json().catch(() => null);
    if (!response.ok || json?.error) return { ok: false, message: json?.error || `HTTP ${response.status}` };
    return { ok: true, text: json?.data?.text || '', added: json?.data?.added || 0 };
  } catch (err) {
    return { ok: false, message: err?.message || String(err) };
  }
}

/** POST /api/internal/discord/blitz-lifecycle: the OS archives cards that are over and returns every verdict
 *  (archive / extend / move) for the Discord half (owner 2026-10-29). */
async function postBlitzLifecycle(fetchImpl = fetch) {
  if (!isFiberSalesOsConfigured()) return { ok: false, disabled: true };
  try {
    const response = await fetchImpl(`${osBaseUrl()}/api/internal/discord/blitz-lifecycle`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-pulse-os-secret': osSecret() }, body: '{}',
    });
    const json = await response.json().catch(() => null);
    if (!response.ok || json?.error) return { ok: false, message: json?.error || `HTTP ${response.status}` };
    return { ok: true, verdicts: json?.data?.verdicts || [], archived: json?.data?.archived || 0, activeCards: Array.isArray(json?.data?.activeCards) ? json.data.activeCards : null };
  } catch (err) {
    return { ok: false, message: err?.message || String(err) };
  }
}

/** Starts the Canvass door sync on GitHub through the OS (owner 2026-11-16: near-live doors). Takes ~2 min to land. */
async function kickCanvassSync(fetchImpl = fetch) {
  if (!isFiberSalesOsConfigured()) return { ok: false, disabled: true };
  try {
    const response = await fetchImpl(`${osBaseUrl()}/api/cron/kick-github-syncs?only=canvass`, {
      method: 'POST', headers: { 'x-pulse-os-secret': osSecret() },
    });
    const json = await response.json().catch(() => null);
    if (!response.ok || json?.error) return { ok: false, message: json?.error || `HTTP ${response.status}` };
    return { ok: true };
  } catch (err) {
    return { ok: false, message: err?.message || String(err) };
  }
}

/** Open housing requests to nudge (owner 2026-11-20): [{ discordUserId, text }]. Never throws. */
async function fetchHousingNudges(fetchImpl = fetch) {
  if (!isFiberSalesOsConfigured()) return { ok: false, disabled: true };
  try {
    const response = await fetchImpl(`${osBaseUrl()}/api/internal/discord/housing-nudges`, { headers: { 'x-pulse-os-secret': osSecret() } });
    const json = await response.json().catch(() => null);
    if (!response.ok || json?.error) return { ok: false, message: json?.error || `HTTP ${response.status}` };
    return { ok: true, nudges: json?.data?.nudges || [] };
  } catch (err) {
    return { ok: false, message: err?.message || String(err) };
  }
}

/** Card = chat, instantly (owner 2026-12-01): a tiny "has the board changed" check, polled every minute. Never throws. */
async function fetchBoardVersion(fetchImpl = fetch) {
  if (!isFiberSalesOsConfigured()) return null;
  try {
    const response = await fetchImpl(`${osBaseUrl()}/api/internal/discord/board-version`, { headers: { 'x-pulse-os-secret': osSecret() } });
    const json = await response.json().catch(() => null);
    return response.ok ? json?.data?.version ?? null : null;
  } catch {
    return null;
  }
}

/** Canvass doors per person from `from` to `to` (YYYY-MM-DD, ET): { ok, syncedAt, doors: { [human]: n } }. Monday board. Never throws. */
async function fetchDoorsBetween(from, to, fetchImpl = fetch) {
  if (!isFiberSalesOsConfigured()) return { ok: false, disabled: true };
  try {
    const response = await fetchImpl(`${osBaseUrl()}/api/internal/discord/doors?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, { headers: { 'x-pulse-os-secret': osSecret() } });
    const json = await response.json().catch(() => null);
    if (!response.ok || json?.error) return { ok: false, message: json?.error || `HTTP ${response.status}` };
    return { ok: true, syncedAt: json?.data?.syncedAt ?? null, doors: json?.data?.doors || {} };
  } catch (err) {
    return { ok: false, message: err?.message || String(err) };
  }
}

/** A board card PNG from the OS (Discord standard 4.5). Buffer, or null on any error, a refused card, or after 5 seconds. */
async function fetchBoardCard(card, fetchImpl = fetch, timeoutMs = 5000) {
  if (!isFiberSalesOsConfigured()) return null;
  try {
    const response = await fetchImpl(`${osBaseUrl()}/api/internal/discord/card`, {
      method: 'POST', headers: { 'x-pulse-os-secret': osSecret(), 'content-type': 'application/json' },
      body: JSON.stringify(card), signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok || !String(response.headers.get('content-type') || '').startsWith('image/png')) return null;
    return Buffer.from(await response.arrayBuffer());
  } catch {
    return null;
  }
}

module.exports = {
  fetchBoardCard,
  fetchDoorsBetween,
  fetchHousingNudges,
  fetchBoardVersion,
  isFiberSalesOsConfigured,
  kickCanvassSync,
  postTfiberDiscordProof,
  postBlitzMove,
  fetchAccessRoster,
  clearAccessRosterCache,
  postOrderDetails,
  postDiscordLink,
  postInviteCodes,
  postRosterCheck,
  postBlitzLifecycle,
  postBlitzSeat,
};
