/**
 * Discord boards v1 (outputs/discord-standard/STANDARD.md, Danny 12/9): crew board, company board, Monday most effective,
 * welcome and #wins moments. TEST ONLY: every post goes through sendBoardPost, which posts to BOARDS_TEST_CHANNEL_ID and
 * nowhere else; with that unset nothing posts. Real channels come in a later change, after Danny approves.
 *
 * Cards: the OS draws each card (next/og, STANDARD 4.5); it goes out in the lock screen fallback layout. When the card
 * fails, the standard's text board posts instead (its "picture fails" state, mocks 25, 34, 35).
 *
 * Data: doors from the OS access roster (Canvass, doorsToday) and the OS doors route (Monday week). Sales from Pulse's
 * own deal log, only deals on the board with proof received where proof is needed (STANDARD 3, shared rules).
 */
const fs = require('fs');
const { MessageFlags } = require('discord.js');
const { dataPath } = require('./paths');
const { tidy } = require('./real-names');

const ET = 'America/New_York';
const LINK = '-# [Full board on fibersales.co](https://www.fibersales.co/leaderboard)';
const MIN_DOORS = 150, MIN_SALES = 3; // Monday minimum, Danny reviews Mon Jan 11, 2027
const WINS_DAILY_CAP = 6;
const PENDING_PROOF = new Set(['NEEDS_SCREENSHOT', 'NEEDS_REVIEW', 'UNLINKED_USER']);

// ---------- the one guard ----------
function boardsTestChannelId(env = process.env) {
  return String(env.BOARDS_TEST_CHANNEL_ID || '').trim() || null;
}

// ---------- groups (Danny 2026-12-09: ROS, Top Dawgs Academy, Quality Control) ----------
/**
 * BOARD_GROUPS (Railway, JSON): one entry per Discord group, keyed by a short name:
 *   {"ROS": {"role": "Board ROS", "boards": ["group:<ids>", "all"], "leaderboard": "<channel id>", "wins": "<channel id>"}, ...}
 * `boards` are the OS board keys (access roster `board`) that belong to the group; the first one names the group's board.
 * Bad JSON or a bad entry = no groups (nothing changes).
 */
function boardGroups(env = process.env) {
  let raw;
  try { raw = JSON.parse(env.BOARD_GROUPS || '{}'); } catch { return []; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.entries(raw)
    .filter(([, g]) => g && typeof g.role === 'string' && g.role.trim() && Array.isArray(g.boards) && g.boards.length)
    .map(([key, g]) => ({ key, role: g.role.trim(), boards: g.boards.map(String), leaderboard: g.leaderboard ? String(g.leaderboard) : null, wins: g.wins ? String(g.wins) : null }));
}
/** BOARD_ROLE_EXTRA_IDS (Railway, JSON): {"Board QC": ["<Discord user id>"]}, people who always hold that role. */
function boardExtraIds(env = process.env) {
  let raw;
  try { raw = JSON.parse(env.BOARD_ROLE_EXTRA_IDS || '{}'); } catch { return new Map(); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return new Map();
  return new Map(Object.entries(raw).filter(([, ids]) => Array.isArray(ids)).map(([role, ids]) => [role, new Set(ids.map(String))]));
}
/** The first group listing this OS board, or null. A hidden board is never in a group. */
const groupOfBoard = (board, groups) => (board && board !== 'hidden' ? groups.find((g) => g.boards.includes(board)) || null : null);
/** Real group channels: only with BOARD_GROUPS_LIVE=1 AND the test channel guard set. Off = everything as before. */
const groupsLive = (env = process.env) => env.BOARD_GROUPS_LIVE === '1' && Boolean(boardsTestChannelId(env));
/** The group channel for one board's post ('leaderboard' or 'wins'), or null = the test channel. */
function liveChannelFor(board, kind, env = process.env) {
  return groupsLive(env) ? groupOfBoard(board, boardGroups(env))?.[kind] || null : null;
}
/** Live only: each person's board becomes their group's first board, so "all" people join ROS's one board. */
function withGroupBoards(people, env = process.env) {
  if (!groupsLive(env)) return people;
  const groups = boardGroups(env);
  return people.map((p) => { const g = groupOfBoard(p.board, groups); return g ? { ...p, board: g.boards[0] } : p; });
}

/** Every new board, welcome and #wins post goes through here. Test channel only; unset = nothing posts.
 *  `pingIds`: the only people a post may notify (the staff member who fired it by hand). Scheduled test posts ping nobody.
 *  `channelId` (live groups only): a group's own #leaderboard or #wins from BOARD_GROUPS. Any other id is refused. There the
 *  post carries no test label and notifies the people it tags (STANDARD 1.4). */
async function sendBoardPost(guild, { label = '', content, userIds = [], components, files } = {}, { pingIds = [], env = process.env, channelId = null, crewChat = false } = {}) {
  const testId = boardsTestChannelId(env);
  if (!testId || !content) return { sent: false, reason: testId ? 'empty' : 'off' };
  const live = Boolean(channelId);
  // A crew board may go to its own crew chat (Danny 12/9); anything else live goes only to a group channel.
  if (live && !(groupsLive(env) && (crewChat || boardGroups(env).some((g) => g.leaderboard === channelId || g.wins === channelId)))) return { sent: false, reason: 'not a group channel' };
  const id = live ? channelId : testId;
  const ch = guild.channels.cache.get(id) || (await guild.channels.fetch(id).catch(() => null));
  if (!ch || !ch.isTextBased?.()) return { sent: false, reason: live ? 'no such group channel in this server' : 'no test channel in this server' };
  // No link previews: the "Full board on fibersales.co" link would pull in the site's embed under every post.
  if (label && !live) await ch.send({ content: `-# Test: ${label}`, flags: MessageFlags.SuppressEmbeds, allowedMentions: { parse: [] } });
  const users = live ? userIds : userIds.filter((u) => pingIds.includes(u));
  await ch.send({ content, ...(components ? { components } : {}), ...(files ? { files } : {}), flags: MessageFlags.SuppressEmbeds, allowedMentions: { parse: [], users } });
  return { sent: true };
}

/** Board word or command outside a crew chat (Danny 12/11), word for word. No known crew chat = the first sentence only. */
function wrongChannelReply(kind, chatId) {
  const first = kind === 'log' ? 'Log deals in your team chat.' : 'Boards work in your team chat.';
  return chatId ? `${first} Yours is <#${chatId}>.` : first;
}

// ---------- small helpers ----------
const fmt = (n) => n.toLocaleString('en-US');
const plural = (n, one) => `${fmt(n)} ${one}${n === 1 ? '' : 's'}`;
const andList = (xs) => (xs.length > 2 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : xs.join(' and '));
const dayKey = (date, tz = ET) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
const hourIn = (date, tz) => Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', hour12: false }).format(date)) % 24;
const dayLabel = (date, tz = ET) => date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: tz });
const timeLabel = (date, tz = ET) => date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz });
const keyDate = (key) => new Date(`${key}T12:00:00Z`);
const shortDay = (key) => keyDate(key).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const addDays = (key, n) => new Date(Date.parse(`${key}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const weekStart = (key) => addDays(key, -((keyDate(key).getUTCDay() + 6) % 7));
/** Monday to Sunday of the week before the one holding `todayKey`. */
const lastWeek = (todayKey) => ({ from: addDays(weekStart(todayKey), -7), to: addDays(weekStart(todayKey), -1) });
const tagOf = (p) => (p.discordId ? `<@${p.discordId}>` : p.name); // no Discord link: plain name, same spot (1.4)
const cleanName = (name) => tidy(name); // every board name: no selling profile tag, real name capitals (Danny 12/12)

// shortcut: time zone by state; split states (TN, FL panhandle, KY, IN) follow their larger half. Upgrade with a market tz field.
const CENTRAL = new Set(['AL', 'AR', 'IA', 'IL', 'KS', 'LA', 'MN', 'MO', 'MS', 'ND', 'NE', 'OK', 'SD', 'TN', 'TX', 'WI']);
const tzForState = (state) => (CENTRAL.has(String(state || '').trim().toUpperCase()) ? 'America/Chicago' : ET);
/** The crew's quarter word at its own time: Q4 is 8 to 9 PM, after 9 the night is Final (day-quarters.js hours). */
function quarterWord(hour) {
  if (hour >= 21) return 'Final';
  if (hour >= 20) return 'Q4';
  if (hour >= 17) return 'Q3';
  if (hour >= 15) return 'Q2';
  return 'Q1';
}

// ---------- people and counts ----------
const RANK = { hidden: 3, group: 2, all: 1 };
const boardRank = (b) => RANK[String(b).split(':')[0]] || 0;

/** roster.active → one person per human: name, Discord ids, crew, board group, doors today (null = not in Canvass).
 *  Hidden branches and anyone `exclude` matches (Danny) never show (2.2, 1.2). */
function buildPeople(active, exclude = () => false) {
  const byHuman = new Map();
  for (const r of active || []) {
    const key = r.human || cleanName(r.name).toLowerCase();
    const p = byHuman.get(key) || { key, name: cleanName(r.name), ids: [], discordId: null, crew: null, manager: false, board: null, doorsToday: null, excluded: false, since: null, repRows: 0, osSaleKnown: true, osFirstSale: null };
    if (r.discordUserId && !p.ids.includes(r.discordUserId)) p.ids.push(r.discordUserId);
    p.discordId = p.discordId || r.discordUserId || null;
    p.crew = p.crew || r.blitz || null; // the newest card; withCrews() turns it into the one crew
    if (r.kind === 'manager') p.manager = true;
    if (r.board && boardRank(r.board) > boardRank(p.board)) p.board = r.board;
    if (r.doorsToday != null) p.doorsToday = Math.max(p.doorsToday ?? 0, r.doorsToday);
    if (r.since && (!p.since || r.since < p.since)) p.since = r.since; // start day in the OS: the earliest record
    if (r.kind === 'rep') {
      p.repRows++;
      if (r.firstSale === undefined) p.osSaleKnown = false; // an OS without the field: never guess
      else if (r.firstSale && (!p.osFirstSale || r.firstSale < p.osFirstSale)) p.osFirstSale = r.firstSale;
    }
    if (exclude(r)) p.excluded = true;
    byHuman.set(key, p);
  }
  return [...byHuman.values()].filter((p) => !p.excluded && p.board && p.board !== 'hidden');
}

// ---------- one crew per person (Danny 12/11) ----------
const CREW_DAYS = 7;
/**
 * A person's crew: the chat of their latest sale in the past 7 days, if they can still post there (on that chat's card,
 * or a manager). Otherwise their newest card. Doors and sales stay together: one person, one crew, every board and post.
 * person { ids, crew: newest card or null, manager }; cards = roster.blitzes [{ name, members: discord ids }];
 * logs: active approved deal logs, proof in or not; cardOfLog(log) → card name or null (by channel id, never market id).
 */
function crewFor(person, { cards = [], logs = [], cardOfLog, now = Date.now() }) {
  const mine = new Set(cards.filter((c) => (c.members || []).some((id) => person.ids.includes(String(id)))).map((c) => c.name));
  const live = new Set(cards.map((c) => c.name));
  let last = null;
  for (const l of logs) {
    const at = Date.parse(l.timestamp || '');
    if (!person.ids.includes(l.userId) || !(now - at <= CREW_DAYS * 86_400_000)) continue;
    const card = cardOfLog(l);
    if (!card || !live.has(card)) continue; // an archived or cardless chat never names a crew
    if (!mine.has(card) && !person.manager) continue; // a rep taken off that card moved crews
    if (!last || at >= last.at) last = { at, card };
  }
  return last ? last.card : person.crew || null;
}
/** Every person's crew set by crewFor(). Logs older than 7 days are dropped once here, not per person. */
function withCrews(people, { cards, logs, cardOfLog, now = Date.now() }) {
  const recent = (logs || []).filter((l) => now - Date.parse(l.timestamp || '') <= CREW_DAYS * 86_400_000);
  return people.map((p) => ({ ...p, crew: crewFor(p, { cards: cards || [], logs: recent, cardOfLog, now }) }));
}

const logDay = (l) => l.date || String(l.timestamp || '').slice(0, 10);
/** #wins only: proof received where proof is needed. `logs` are already active and in approved channels. */
const countedLogs = (logs) => (logs || []).filter((l) => !PENDING_PROOF.has(l.tfiberProofStatus));
/** userId → sales from `from` to `to` (bot-day keys, inclusive). Every logged active sale, the same count as the sale
 *  reply and the live sales board (Danny 12/12); undone or removed sales are already out of `logs`. */
function salesByUser(logs, from, to = from) {
  const out = new Map();
  for (const l of logs || []) {
    const d = logDay(l);
    if (d >= from && d <= to) out.set(l.userId, (out.get(l.userId) || 0) + 1);
  }
  return out;
}
/**
 * Tag only people still in the server (1.4): discordId becomes the first of their linked ids that is a current member,
 * else null, so they show as their plain name and never as a broken @unknown-user. ids stay whole for counting sales.
 */
function tagOnlyMembers(people, isMember) {
  return people.map((p) => ({ ...p, discordId: p.ids.find((id) => isMember(id)) || null }));
}
const salesOf = (p, sales) => p.ids.reduce((n, id) => n + (sales.get(id) || 0), 0);

// ---------- ranking (ported from build-v10.mjs) ----------
// Ties share a rank; most doors first, then first name.
const ranked = (rows) => [...rows].sort((a, b) => b.doors - a.doors || a.name.localeCompare(b.name))
  .map((r, _, all) => ({ ...r, rank: 1 + all.filter((x) => x.doors > r.doors).length }));
// Everyone at or above the cutoff rank, so a tie at the cutoff is never split.
const upTo = (rows, cutoff) => rows.filter((r) => r.rank <= cutoff);
// A row for anyone with doors or a sale. A sale with 0 doors ranks last.
const onBoard = (rows) => ranked(rows.filter((r) => r.doors > 0 || r.sales > 0));
const sum = (rows, k) => rows.reduce((n, r) => n + r[k], 0);
const topLine = (top) => `Tonight's top${top.length === 1 ? '' : ` ${top.length}`}: ${top.map(tagOf).join(' ')}`;
const idsOf = (rows) => rows.map((r) => r.discordId).filter(Boolean);
const totalLine = (doors, sales, reps) => `${fmt(doors)} doors${sales ? `, ${plural(sales, 'sale')}` : ''} from ${reps} reps`;
const rowLine = (r, crew = false) => `${r.rank} ${r.name}${crew ? `, ${r.crew}` : ''}, ${plural(r.doors, 'door')}${r.sales ? `, ${plural(r.sales, 'sale')}` : ''}`;

/** Crew board text (3.1, mock 25). rows: everyone on the crew { name, discordId, doors, sales, inCanvass }. Null = no post. */
function crewBoardText({ crew, day, asOf, quarter, rows }) {
  const all = onBoard(rows);
  if (!all.some((r) => r.doors > 0)) return null; // nobody knocked: no post
  const shown = upTo(all, 10), top = upTo(all.filter((r) => r.doors > 0), 3); // never tag anyone at 0 doors (1.4)
  const zeros = rows.filter((r) => r.inCanvass && r.doors === 0 && r.sales === 0).map((r) => r.name).sort();
  // No doors names only on the final board, only when 3 or more knocked, never when "more" are off the list (1.6).
  const zeroLine = zeros.length && quarter === 'Final' && all.length >= 3 && all.length === shown.length ? `No doors tonight: ${andList(zeros)}` : null;
  const lines = [
    topLine(top),
    `**Doors tonight, ${crew}, ${day}.** As of ${asOf}${quarter === 'Final' ? ', final' : `, ${quarter}`}.`,
    ...shown.map((r) => rowLine(r)),
    zeroLine,
    all.length > 1 ? totalLine(sum(all, 'doors'), sum(all, 'sales'), all.length) : null, // one person: no total (24)
    LINK,
  ];
  // Alt text (3, shared rules): "Doors tonight, Slidell, Tue, Dec 8, Q4, as of 8:31 PM. 1 Jordan Hale, 84 doors, 2 sales..."
  const more = all.length - shown.length;
  const alt = sentences([`Doors tonight, ${crew}, ${day}, ${quarter === 'Final' ? 'final' : quarter}, as of ${asOf}`, ...shown.map((r) => rowLine(r)),
    more ? `And ${more} more with doors on fibersales.co` : null, zeroLine, all.length > 1 ? totalLine(sum(all, 'doors'), sum(all, 'sales'), all.length) : null]);
  return { content: lines.filter(Boolean).join('\n'), userIds: idsOf(top), alt };
}

/** Company board text (3.2, mock 34). rows: everyone in the group, with crew. Null when fewer than 2 knocked. */
function companyBoardText({ day, asOf, rows }) {
  const all = onBoard(rows);
  if (all.length < 2 || !all.some((r) => r.doors > 0)) return null; // one person: their crew board covers it
  const shown = upTo(all, 10), top = upTo(all, 3), also = shown.filter((r) => r.rank > 3);
  const lines = [
    topLine(top),
    `**Doors tonight, top ${Math.min(10, shown.length)}, ${day}.** As of ${asOf}.`,
    ...shown.map((r) => rowLine(r, true)),
    totalLine(sum(all, 'doors'), sum(all, 'sales'), all.length),
    also.length ? `-# Also on the board: ${also.map(tagOf).join(' ')}` : null,
    LINK,
  ];
  const alt = sentences([`Doors tonight, top ${Math.min(10, shown.length)}, ${day}, as of ${asOf}`, ...shown.map((r) => rowLine(r, true)), totalLine(sum(all, 'doors'), sum(all, 'sales'), all.length)]);
  return { content: lines.filter(Boolean).join('\n'), userIds: idsOf([...top, ...also]), alt };
}

// Monday: most effective = fewest doors per sale, to the whole door, from 150 doors and 3 sales (3.3).
const ratioOf = (r) => Math.round(r.doors / r.sales);
function effective(rows) {
  const q = rows.filter((r) => r.doors >= MIN_DOORS && r.sales >= MIN_SALES).map((r) => ({ ...r, ratio: ratioOf(r) }))
    .sort((a, b) => a.ratio - b.ratio || b.sales - a.sales || a.name.localeCompare(b.name));
  return q.map((r) => ({ ...r, rank: 1 + q.filter((x) => x.ratio < r.ratio || (x.ratio === r.ratio && x.sales > r.sales)).length }));
}
const mostDoors = (rows) => { const max = Math.max(...rows.map((r) => r.doors)); return rows.filter((r) => r.doors === max).sort((a, b) => a.name.localeCompare(b.name)); };

/** Monday text (3.3, mock 35). rows: everyone in the group with last week's doors and sales. Null under 3 knocked. */
function mondayText({ range, rows }) {
  const worked = rows.filter((r) => r.doors > 0 || r.sales > 0);
  if (rows.filter((r) => r.doors > 0).length < 3) return null;
  const total = totalLine(sum(worked, 'doors'), sum(worked, 'sales'), worked.length);
  const top = upTo(effective(rows), 3), md = mostDoors(rows);
  if (!top.length) {
    return {
      content: [`Most doors last week: ${andList(md.map(tagOf))}, ${fmt(md[0].doors)}.`, total,
        `-# Next week, most effective goes to the fewest doors per sale from ${MIN_DOORS} doors and ${MIN_SALES} sales.`, LINK].join('\n'),
      userIds: idsOf(md),
      alt: sentences([`Last week, ${range}`, `Most doors: ${andList(md.map((r) => r.name))}, ${fmt(md[0].doors)}`, total]),
    };
  }
  const champs = top.filter((r) => r.rank === 1), rest = top.filter((r) => r.rank > 1);
  const tagged = new Set(top.map((r) => r.name)); // each person is tagged once a post
  const mdTag = `Most doors: ${andList(md.map((r) => (tagged.has(r.name) ? r.name : tagOf(r))))}, ${fmt(md[0].doors)}.`;
  const lead = champs.length > 1
    ? `${andList(champs.map(tagOf))} were last week's most effective reps. 1 sale every ${champs[0].ratio} doors each.`
    : `${tagOf(champs[0])} was last week's most effective rep. 1 sale every ${champs[0].ratio} doors.`;
  const lines = [
    lead,
    `**Most effective, ${range}.**`,
    ...top.map((r) => `${r.rank} ${r.name}, 1 sale every ${r.ratio} doors, ${plural(r.sales, 'sale')} from ${fmt(r.doors)} doors`),
    `Most doors: ${md.map((r) => r.name).join(' and ')}, ${fmt(md[0].doors)}`,
    total,
    `-# ${rest.length ? `Also in the top ${top.length}: ${rest.map(tagOf).join(' ')}. ` : ''}${mdTag}`,
    `-# Most effective needs ${MIN_DOORS} doors and ${MIN_SALES} sales in the week.`,
    LINK,
  ];
  return { content: lines.join('\n'), userIds: idsOf([...top, ...md.filter((r) => !tagged.has(r.name))]) };
}

/** Welcome (3.6) as text: the card's two lines, then the line under the card. The button is "Set my name". */
const WELCOME_TEXT = [
  '**Welcome to FiberSales.**',
  'One step: **Set my name**. Your team chat opens right after.',
  'When it asks, type your full name the way it shows on fibersales.co.',
].join('\n');

// ---------- the image card (4.5): counts go to the OS card route, the PNG comes back ----------
const cardRow = (r, crew = false) => ({ name: r.name, doors: r.doors, sales: r.sales, ...(crew ? { crew: r.crew } : {}) });
/** Everyone with doors or a sale, plus the group footer counts the card prints. */
function groupCard(rows, crew = false) {
  const worked = rows.filter((r) => r.doors > 0 || r.sales > 0);
  return { rows: worked.map((r) => cardRow(r, crew)), groupTotal: sum(worked, 'doors'), groupSales: sum(worked, 'sales'), groupReps: worked.length };
}
/** The board in words for the picture's alt text: every line but the tag line and the small lines. */
const sentences = (lines) => lines.filter(Boolean).map((l) => l.replace(/\*\*/g, '').trim()).map((l) => (/[.!?]$/.test(l) ? l : `${l}.`)).join(' ').slice(0, 1000);
const altText = (content) => sentences(content.split('\n').slice(1).filter((l) => !l.startsWith('-#')));
/**
 * Lock screen fallback layout (3, shared rules): a classic message, tag line and small lines in content, card attached.
 * No PNG (fetch failed, timed out, or the card was refused): the post goes out as the text board, unchanged.
 */
function withCard(post, png) {
  if (!png) return post;
  const lines = post.content.split('\n');
  const content = post.cardContent ?? [lines[0], ...lines.slice(1).filter((l) => l.startsWith('-#'))].join('\n');
  return { ...post, content, files: [{ attachment: png, name: 'card.png' }] }; // no alt text: Discord shows an ALT tag (Danny 12/10)
}
/** Fetch the card, then send through the one test channel guard. fetchCard(card) → Buffer or null, never throws. */
async function sendBoardCard(guild, post, fetchCard, opts) {
  const png = post.card ? await fetchCard(post.card).catch(() => null) : null;
  return sendBoardPost(guild, withCard(post, png), opts);
}

// ---------- building every board for one snapshot ----------
/** One snapshot a night: crew boards. tzOf(crew) → the crew's time zone. */
function crewPosts(people, sales, at, tzOf) {
  const byCrew = new Map();
  for (const p of people) if (p.crew) (byCrew.get(p.crew) || byCrew.set(p.crew, []).get(p.crew)).push(p);
  const out = [];
  for (const [crew, members] of byCrew) {
    const tz = tzOf(crew);
    const rows = members.map((p) => ({ name: p.name, discordId: p.discordId, doors: p.doorsToday ?? 0, sales: salesOf(p, sales), inCanvass: p.doorsToday != null }));
    const day = dayLabel(at, tz), asOf = timeLabel(at, tz), quarter = quarterWord(hourIn(at, tz));
    const text = crewBoardText({ crew, day, asOf, quarter, rows });
    const n = Number(quarter.slice(1)); // Q1 to Q4: earlier quarters dim, this one bright; Final: the word alone
    const q = quarter === 'Final' ? { word: quarter, asOf } : { word: quarter, asOf, done: n - 1, live: n - 1 };
    const card = { kind: 'crew', crew, day, q, rows: rows.filter((r) => r.inCanvass || r.doors > 0 || r.sales > 0).map((r) => cardRow(r)) };
    if (text) out.push({ crew, ...text, card });
  }
  return out.sort((a, b) => a.crew.localeCompare(b.crew));
}

function companyPosts(people, sales, at) {
  const out = [];
  for (const [board, members] of groupBy(people, (p) => p.board)) {
    const rows = members.map((p) => ({ name: p.name, discordId: p.discordId, crew: p.crew || '', doors: p.doorsToday ?? 0, sales: salesOf(p, sales) }));
    const day = dayLabel(at), asOf = `${timeLabel(at)} ET`;
    const text = companyBoardText({ day, asOf, rows });
    if (text) out.push({ board, ...text, card: { kind: 'company', day, asOf, ...groupCard(rows, true) } });
  }
  return out;
}

/** weekDoors: { [human]: doors } from the OS doors route; weekSales: userId → sales last week. */
function mondayPosts(people, weekDoors, weekSales, { from, to }) {
  const out = [];
  const range = `${shortDay(from)} to ${shortDay(to)}`;
  for (const [board, members] of groupBy(people, (p) => p.board)) {
    const rows = members.map((p) => ({ name: p.name, discordId: p.discordId, doors: weekDoors[p.key] || 0, sales: salesOf(p, weekSales) }));
    const text = mondayText({ range, rows });
    if (text) out.push({ board, ...text, card: { kind: 'monday', range, ...groupCard(rows) } });
  }
  return out;
}

function groupBy(xs, f) {
  const m = new Map();
  for (const x of xs) (m.get(f(x)) || m.set(f(x), []).get(f(x))).push(x);
  return m;
}

/** A readable name for a board group in test labels: its managers' names. */
function groupLabel(board, active) {
  if (board === 'all') return 'the shared board';
  const ids = String(board).replace(/^group:/, '').split(',');
  const names = ids.map((id) => (active || []).find((r) => r.id === id && r.kind === 'manager')?.name).filter(Boolean).map(cleanName);
  return names.length ? `${andList(names)}'s group` : board;
}

// ---------- #wins moments (3.4, Danny's texts 2026-12-09) ----------
const SPOTS = [10, 7, 5]; // Danny 2026-12-09: 5, 7 and 10 SPOT, highest first
const ORDER = [...SPOTS.map((t) => `t${t}`), 'pb', 'first'];
const ALWAYS_POST = new Set(SPOTS.map((t) => `t${t}`)); // past the daily cap too
const PB_COVER_DAYS = 7; // Pulse history must start within a week of the OS start day for a best to be trusted
const inCrew = (crew) => (crew ? ` in ${crew}` : '');
const winsLine = {
  ...Object.fromEntries(SPOTS.map((t) => [`t${t}`, (tag, n, crew) => `${t} SPOT 🔥 ${tag} has ${n} today${inCrew(crew)}`])),
  pb: (tag, n, crew, best) => `New PB for ${tag}, ${n} today${inCrew(crew)} (${oldBest(best)})`,
  first: (tag, _n, crew) => `🍒 CHERRYPOP 🍒\n${tag} is on the board${inCrew(crew)}. Welcome to the ramp`,
};
const oldBest = (best) => `old best ${best.count} on ${shortDay(best.day)}`;
const pbAddOn = (best) => `New PB (${oldBest(best)})`; // threshold and best together: one post

/** best: human → { count, day } best day before `today` (earliest day it was reached). first: human → first Pulse log day. */
function historyBefore(logs, idToHuman, today) {
  const perDay = new Map();
  for (const l of countedLogs(logs)) {
    const h = idToHuman.get(l.userId), d = logDay(l);
    if (!h || !d || d >= today) continue;
    const k = `${h}|${d}`;
    perDay.set(k, (perDay.get(k) || 0) + 1);
  }
  const best = new Map(), first = new Map();
  for (const l of logs || []) { const h = idToHuman.get(l.userId), d = logDay(l); if (h && d && (!first.has(h) || d < first.get(h))) first.set(h, d); }
  for (const [k, count] of perDay) {
    const [h, day] = k.split('|');
    const b = best.get(h);
    if (!b || count > b.count || (count === b.count && day < b.day)) best.set(h, { count, day });
  }
  return { best, first };
}

/**
 * One pass: compare today's on-board sales per person with the last pass and return the #wins posts. Pure.
 * state = { day, counts: { human: n }, done: { human: [keys] }, posts: { board: n } }. A new day (or a first run) seeds
 * the counts and posts nothing, so turning this on mid-day never floods #wins.
 */
function winsPass({ state, today, people, logs }) {
  const idToHuman = new Map();
  for (const p of people) for (const id of p.ids) idToHuman.set(id, p.key);
  const sales = salesByUser(countedLogs(logs), today); // #wins stays proof only
  const counts = Object.fromEntries(people.map((p) => [p.key, salesOf(p, sales)]));
  if (!state || state.day !== today) return { posts: [], state: { day: today, counts, done: {}, posts: {} } };

  const prev = state.counts || {};
  const done = Object.fromEntries(Object.entries(state.done || {}).map(([k, v]) => [k, [...v]]));
  const { best, first } = historyBefore(logs, idToHuman, today);
  const crewFallback = new Map();
  for (const l of countedLogs(logs)) { const h = idToHuman.get(l.userId); if (h && logDay(l) === today) crewFallback.set(h, l.marketName || l.blitzName || ''); }

  const candidates = [];
  for (const [board, members] of groupBy(people, (p) => p.board)) {
    for (const p of members) {
      const c = counts[p.key] || 0, was = prev[p.key] || 0;
      if (c <= was) continue;
      const mine = done[p.key] || (done[p.key] = []);
      const once = (key) => (mine.includes(key) ? false : (mine.push(key), true));
      // Each threshold once a day; several crossed in one check post the highest only (all are marked done).
      const hit = SPOTS.filter((t) => was < t && t <= c).map((t) => (once(`t${t}`) ? `t${t}` : null)).filter(Boolean);
      const b = best.get(p.key);
      // A best only when Pulse saw the rep's whole time with us: first log on or before the OS start day plus 7.
      const covered = p.since && first.has(p.key) && first.get(p.key) <= addDays(p.since, PB_COVER_DAYS);
      if (b && covered && was <= b.count && c > b.count && once('pb')) hit.push('pb');
      // CHERRYPOP: no Pulse sale before today AND the OS shows no earlier order, ever. Unknown OS = no post.
      const osClear = p.repRows > 0 && p.osSaleKnown && (!p.osFirstSale || p.osFirstSale >= today);
      if (!b && was === 0 && osClear && once('first')) hit.push('first');
      if (!hit.length) continue;
      const lead = ORDER.find((m) => hit.includes(m));
      const crew = p.crew || crewFallback.get(p.key) || ''; // the one crew (withCrews, Danny 12/11); no card = today's latest sale chat
      const lines = [winsLine[lead](tagOf(p), c, crew, b)];
      if (lead !== 'pb' && hit.includes('pb')) lines.push(pbAddOn(b)); // threshold and best together: one post
      candidates.push({ board, lead, content: lines.join('\n'), userIds: p.discordId ? [p.discordId] : [] });
    }
  }
  // Biggest first, so when one slot is left the bigger moment gets it. 5, 7 and 10 SPOT always post.
  candidates.sort((a, b) => ORDER.indexOf(a.lead) - ORDER.indexOf(b.lead));
  const postsToday = { ...(state.posts || {}) };
  const posts = [];
  for (const c of candidates) {
    const n = postsToday[c.board] || 0;
    if (n >= WINS_DAILY_CAP && !ALWAYS_POST.has(c.lead)) continue;
    postsToday[c.board] = n + 1;
    posts.push(c);
  }
  return { posts, state: { day: today, counts, done, posts: postsToday } };
}

/** Made up samples of each moment, for the on demand preview only. */
function winsSamples(tag) {
  return [
    winsLine.first(tag, 1, 'Clayton'),
    winsLine.t5(tag, 5, 'Slidell'),
    winsLine.t7(tag, 7, 'Slidell'),
    `${winsLine.t7(tag, 7, 'Slidell')}\n${pbAddOn({ count: 6, day: '2026-11-14' })}`,
    winsLine.t10(tag, 10, 'Slidell'),
    winsLine.pb(tag, 7, 'Slidell', { count: 6, day: '2026-11-14' }),
  ];
}

// ---------- posted once marks, kept in the data volume ----------
const STATE_FILE = () => dataPath('boards-state.json');
function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8')); } catch { return {}; }
}
function saveState(s) {
  // Write then rename, so a crash mid write never leaves an empty file.
  try { fs.writeFileSync(`${STATE_FILE()}.tmp`, JSON.stringify(s)); fs.renameSync(`${STATE_FILE()}.tmp`, STATE_FILE()); } catch (err) { console.error('[boards] state save failed:', err.message || err); }
}

module.exports = { logDay,
  ET, LINK, WELCOME_TEXT,
  boardsTestChannelId, wrongChannelReply, sendBoardPost, boardGroups, boardExtraIds, groupOfBoard, groupsLive, liveChannelFor, withGroupBoards, sendBoardCard, withCard, altText,
  dayKey, hourIn, lastWeek, tzForState, quarterWord,
  buildPeople, crewFor, withCrews, tagOnlyMembers, salesByUser, countedLogs,
  crewBoardText, companyBoardText, mondayText, effective,
  crewPosts, companyPosts, mondayPosts, groupLabel,
  winsPass, winsSamples,
  loadState, saveState,
};
