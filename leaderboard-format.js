/**
 * Leaderboard plain-text output (testable, no Discord deps).
 */
const { realName } = require('./real-names');

const MARKDOWN_ESCAPE_RE = /([*_~`|\\])/g;
const DEFAULT_TZ = 'America/New_York';
const PHASE3_SPEED_ORDER = ['1gig', '2gig', '5gig', '500mb', '300mb', '200mb'];
const PHASE3_SPEED_LABELS = {
  '1gig': '1 Gig',
  '2gig': '2 Gig',
  '5gig': '5 Gig',
  '500mb': '500 Mbps',
  '300mb': '300 Mbps',
  '200mb': '200 Mbps',
};

function escapeMarkdown(text) {
  return String(text || '').replace(MARKDOWN_ESCAPE_RE, '\\$1');
}

function displayRepName(row) {
  const raw = String(realName(row.userId, row.displayName || row.username || 'Unknown Rep')).trim() || 'Unknown Rep';
  const trimmed = raw.length > 24 ? `${raw.slice(0, 24)}…` : raw;
  return escapeMarkdown(trimmed);
}

function dealCount(row) {
  return Number(row.dealCount ?? row.total ?? 0);
}


function rankLabel(index) {
  // Unescaped on purpose: Discord renders "4. Name" lines as an aligned numbered list.
  return `${index + 1}.`;
}

function formatPhase3SpeedBreakdown(speeds) {
  const parts = PHASE3_SPEED_ORDER.map((speed) => [speed, speeds?.[speed] || 0])
    .filter(([, count]) => count > 0)
    .map(([speed, count]) => `${count}x ${PHASE3_SPEED_LABELS[speed] || speed}`);
  return parts.length ? parts.join(' · ') : '-';
}

function getDateParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).formatToParts(date);
  const pick = (type) => parts.find((p) => p.type === type)?.value;
  return {
    weekday: pick('weekday'),
    month: pick('month'),
    day: Number(pick('day')),
    year: Number(pick('year')),
  };
}

function ymdInTz(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const pick = (type) => parts.find((p) => p.type === type)?.value;
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

function addDaysYmd(ymd, days) {
  const [year, month, day] = ymd.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function dateFromYmdNoonUtc(ymd) {
  const [year, month, day] = ymd.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
}

function weekdayIndex(date, timeZone) {
  const weekday = getDateParts(date, timeZone).weekday;
  return {
    Sunday: 0,
    Monday: 1,
    Tuesday: 2,
    Wednesday: 3,
    Thursday: 4,
    Friday: 5,
    Saturday: 6,
  }[weekday] ?? 1;
}

function weekRangeLabel(now, timeZone) {
  const todayYmd = ymdInTz(now, timeZone);
  const daysFromMonday = (weekdayIndex(dateFromYmdNoonUtc(todayYmd), timeZone) + 6) % 7;
  const startYmd = addDaysYmd(todayYmd, -daysFromMonday);
  const endYmd = addDaysYmd(startYmd, 6);
  const start = getDateParts(dateFromYmdNoonUtc(startYmd), timeZone);
  const end = getDateParts(dateFromYmdNoonUtc(endYmd), timeZone);

  if (start.year !== end.year) {
    return `${start.month} ${start.day}–${end.month} ${end.day}, ${end.year}`;
  }
  if (start.month !== end.month) {
    return `${start.month} ${start.day}–${end.month} ${end.day}`;
  }
  return `${start.month} ${start.day}–${end.day}`;
}

function previousWeekRangeLabel(now, timeZone) {
  const todayYmd = ymdInTz(now, timeZone);
  const daysFromMonday = (weekdayIndex(dateFromYmdNoonUtc(todayYmd), timeZone) + 6) % 7;
  const thisMondayYmd = addDaysYmd(todayYmd, -daysFromMonday);
  const startYmd = addDaysYmd(thisMondayYmd, -7);
  const endYmd = addDaysYmd(startYmd, 6);
  const start = getDateParts(dateFromYmdNoonUtc(startYmd), timeZone);
  const end = getDateParts(dateFromYmdNoonUtc(endYmd), timeZone);
  if (start.year !== end.year) return `${start.month} ${start.day}–${end.month} ${end.day}, ${end.year}`;
  if (start.month !== end.month) return `${start.month} ${start.day}–${end.month} ${end.day}`;
  return `${start.month} ${start.day}–${end.day}`;
}

function monthLabel(now, timeZone, offsetMonths = 0) {
  const todayYmd = ymdInTz(now, timeZone);
  const [Y, M] = todayYmd.split('-').map(Number);
  const targetMonth0 = M - 1 + offsetMonths;
  const yearAdj = Math.floor(targetMonth0 / 12);
  const monthIdx = ((targetMonth0 % 12) + 12) % 12;
  const targetYmd = `${Y + yearAdj}-${String(monthIdx + 1).padStart(2, '0')}-15`;
  const parts = getDateParts(dateFromYmdNoonUtc(targetYmd), timeZone);
  return `${parts.month} ${parts.year}`;
}

function resolveDateContext(period, now = new Date(), tz = process.env.TZ || DEFAULT_TZ) {
  if (period === 'daily') {
    const parts = getDateParts(now, tz);
    return `Today · ${parts.weekday}, ${parts.month} ${parts.day}`;
  }
  if (period === 'yesterday') {
    const ymd = ymdInTz(now, tz);
    const y = addDaysYmd(ymd, -1);
    const parts = getDateParts(dateFromYmdNoonUtc(y), tz);
    return `Yesterday · ${parts.weekday}, ${parts.month} ${parts.day}`;
  }
  if (period === 'weekly') {
    return `This Week · ${weekRangeLabel(now, tz)}`;
  }
  if (period === 'lastweek') {
    return `Last Week · ${previousWeekRangeLabel(now, tz)}`;
  }
  if (period === 'monthly') {
    return `This Month · ${monthLabel(now, tz, 0)}`;
  }
  if (period === 'lastmonth') {
    return `Last Month · ${monthLabel(now, tz, -1)}`;
  }
  return 'All-Time';
}

const BOARD_LINK = '[Full board on fibersales.co](https://www.fibersales.co/leaderboard)';
const MAX_CONTENT = 1900; // Discord hard cap is 2000 chars per message
const TOP = 10; // ranks shown as rows
const MAX_ROWS = 12; // a tie at the cutoff that would pass this goes on one "Also" line instead

const WHEN = { daily: 'today', yesterday: 'yesterday', weekly: 'this week', lastweek: 'last week', monthly: 'this month', lastmonth: 'last month', alltime: 'all time' };
const LIVE_PERIODS = new Set(['daily', 'weekly', 'monthly', 'alltime']); // closed periods need no "as of"

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const shortDay = (ymd, tz) => new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' }).format(dateFromYmdNoonUtc(ymd));

/** "Wed, Dec 9" / "Mon, Dec 7 to Wed, Dec 9" / "December 2026" / null for all time. */
function dateLine(period, now, tz) {
  const today = ymdInTz(now, tz);
  const monday = addDaysYmd(today, -((weekdayIndex(dateFromYmdNoonUtc(today), tz) + 6) % 7));
  const range = (a, b) => (a === b ? shortDay(a, tz) : `${shortDay(a, tz)} to ${shortDay(b, tz)}`);
  if (period === 'daily') return shortDay(today, tz);
  if (period === 'yesterday') return shortDay(addDaysYmd(today, -1), tz);
  if (period === 'weekly') return range(monday, today);
  if (period === 'lastweek') return range(addDaysYmd(monday, -7), addDaysYmd(monday, -1));
  if (period === 'monthly') return monthLabel(now, tz, 0);
  if (period === 'lastmonth') return monthLabel(now, tz, -1);
  return null;
}

/** Shared ranks (1, 2, 2, 2, 5), ties sorted by name. */
function rankRows(rows) {
  const sorted = rows.map((row) => ({ row, n: dealCount(row), name: displayRepName(row) }))
    .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
  return sorted.map((r) => ({ ...r, rank: 1 + sorted.filter((o) => o.n > r.n).length }));
}

/**
 * Danny 2026-12-09 (scored against the Discord standard): title says what is counted, a date and "as of" line,
 * shared ranks for ties, only the leader bold, "sales" not "deals", no emoji or middle dots, no push words or
 * "leads by". Top 10 rows; a tie at the cutoff and everyone below go on "Also on the board" lines, nobody hidden.
 *
 *   Clayton, sales today
 *   Wed, Dec 9. Q3, as of 6:12 PM ET
 *
 *   **1 Henry Sells, 5**
 *   2 Gabe Mcmurray, 2
 *
 *   12 sales from 5 reps
 *   [Full board on fibersales.co](...)
 */
function formatLeaderboard({ scope, period, rows, total, market, quarterLine, now = new Date(), tz = process.env.TZ || DEFAULT_TZ }) {
  const isMaster = scope === 'master';
  const when = WHEN[period] || 'all time';
  const ranked = rankRows(Array.isArray(rows) ? rows : []);

  let shown = ranked.filter((r) => r.rank <= TOP);
  if (shown.length > MAX_ROWS) {
    const cut = shown[shown.length - 1].rank;
    const before = shown.filter((r) => r.rank < cut);
    if (cut > 1) shown = before.length >= 3 ? before : shown.slice(0, TOP);
  }
  const rest = ranked.slice(shown.length);

  const title = isMaster ? `Sales ${when}${rest.length ? `, top ${TOP}` : ''}` : `${market || 'Unknown Market'}, sales ${when}`;
  const asOf = LIVE_PERIODS.has(period)
    ? `as of ${new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(now)}${isMaster ? ' ET' : ''}`
    : '';
  const quarter = !isMaster && period === 'daily' && quarterLine ? String(quarterLine).replace(/\*/g, '').split(' · ')[0] : '';
  const date = dateLine(period, now, tz);
  const tail = [quarter, asOf].filter(Boolean).join(', ');
  const sub = date ? `${date}${tail ? `. ${tail[0].toUpperCase()}${tail.slice(1)}` : ''}` : tail ? `${tail[0].toUpperCase()}${tail.slice(1)}` : '';

  const rowLine = (r) => {
    const town = isMaster && r.row.market && r.row.market !== 'Unassigned' ? `, ${escapeMarkdown(r.row.market)}` : '';
    const line = `${r.rank} ${r.name}${town}, ${r.n}`;
    return r.rank === 1 ? `**${line}**` : line;
  };
  const groups = [];
  for (const r of rest) {
    if (!groups.length || groups[groups.length - 1].n !== r.n) groups.push({ n: r.n, names: [] });
    groups[groups.length - 1].names.push(r.name);
  }

  const sum = ranked.reduce((n, r) => n + r.n, 0); // the rows shown, so a filtered row (Danny) never inflates the total
  const footer = sum ? [plural(sum, 'sale') + ` from ${plural(ranked.length, 'rep')}`] : [];
  // shortcut: names drop off the end of the "Also" lines until the card fits Discord's limit.
  let budget = rest.length;
  let out;
  do {
    let left = budget;
    const kept = groups.map((g) => {
      const names = g.names.slice(0, Math.max(0, left));
      left -= names.length;
      return names.length ? `${plural(g.n, 'sale')}: ${names.join(', ')}` : null;
    }).filter(Boolean);
    // One group reads as one line; several get one "Also on the board" label above them.
    const also = kept.length === 1 ? [`Also on the board with ${kept[0]}`] : kept.length ? ['Also on the board', ...kept] : [];
    if (budget < rest.length) also.push(`And ${rest.length - Math.max(0, budget)} more on fibersales.co`);
    const body = shown.length ? shown.map(rowLine) : [`No sales logged ${period === 'daily' ? 'yet today' : 'yet'}.`];
    const link = period === 'weekly' ? BOARD_LINK.replace('/leaderboard)', '/leaderboard?range=week)') : BOARD_LINK;
    out = [`**${title}**`, ...(sub ? [sub] : []), '', ...body, ...(also.length ? ['', ...also] : []), '', ...footer, link].join('\n');
    budget -= 5;
  } while (out.length > MAX_CONTENT && budget > 0);
  return out;
}

/**
 * Danny 2026-12-10: the market and master boards post as the designed picture card (OS /api/internal/discord/card,
 * kind "sales"), drawn like the door count card. Same inputs as formatLeaderboard, which stays as the text fallback.
 */
const ZONE = { 'America/New_York': 'ET', 'America/Detroit': 'ET', 'America/Chicago': 'CT', 'America/Denver': 'MT', 'America/Phoenix': 'MT', 'America/Los_Angeles': 'PT' };
const SHORT_RANGE = (a, b, tz) => {
  const md = (ymd) => new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'short', day: 'numeric' }).format(dateFromYmdNoonUtc(ymd));
  return a === b ? md(a) : `${md(a)} to ${md(b)}`;
};
function salesCardInput({ scope, period, rows, total, market, now = new Date(), tz = process.env.TZ || DEFAULT_TZ }) {
  const isMaster = scope === 'master';
  const today = ymdInTz(now, tz);
  const monday = addDaysYmd(today, -((weekdayIndex(dateFromYmdNoonUtc(today), tz) + 6) % 7));
  const when = period === 'daily' ? shortDay(today, tz)
    : period === 'yesterday' ? shortDay(addDaysYmd(today, -1), tz)
    : period === 'weekly' ? SHORT_RANGE(monday, today, tz)
    : period === 'lastweek' ? SHORT_RANGE(addDaysYmd(monday, -7), addDaysYmd(monday, -1), tz)
    : period === 'monthly' ? monthLabel(now, tz, 0)
    : period === 'lastmonth' ? monthLabel(now, tz, -1)
    : 'All time';
  const word = WHEN[period] || 'all time';
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(now));
  const qWord = hour >= 21 ? 'Final' : hour >= 20 ? 'Q4' : hour >= 17 ? 'Q3' : hour >= 15 ? 'Q2' : hour >= 12 ? 'Q1' : 'Pregame'; // same as day-quarters
  const n = Number(qWord.slice(1));
  return {
    kind: 'sales',
    strip: isMaster ? when : `${market || 'Your crew'}, ${when}`,
    title: word === 'all time' ? 'Sales, all time' : `Sales ${word}`,
    ...(LIVE_PERIODS.has(period) ? { asOf: `${new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(now)}${isMaster ? ` ${ZONE[tz] || 'ET'}` : ''}` } : {}),
    ...(!isMaster && period === 'daily' ? { q: qWord === 'Final' ? { word: qWord } : qWord === 'Pregame' ? { word: qWord, done: 0 } : { word: qWord, done: n - 1, live: n - 1 } } : {}),
    town: isMaster,
    rows: (rows || []).map((r) => ({ name: String(realName(r.userId, r.displayName || r.username || 'Unknown Rep')).replace(/[^\p{L}\p{M}\p{N}\s'.-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Unknown Rep', sales: dealCount(r), ...(isMaster && r.market ? { crew: String(r.market).slice(0, 60) } : {}) })),
    total: Number(total) || 0,
  };
}

/** Picture reply when the card draws, else the text card. Alt text = the text board, for screen readers and search. */
function salesBoardMessage(text, png, fileName = 'sales.png') {
  if (!png) return { embeds: [asCard(text)] };
  const alt = String(text).replace(/\*\*/g, '').replace(/\[(.+?)\]\(.+?\)/g, '$1').slice(0, 1000);
  const url = /weekly/.test(fileName) ? 'https://www.fibersales.co/leaderboard?range=week' : 'https://www.fibersales.co/leaderboard';
  return { content: `-# [Full board on fibersales.co](<${url}>)`, files: [{ attachment: png, name: fileName, description: alt }] };
}

/** fibersales.co signature gold (--primary in the app's globals.css). */
const BRAND_GOLD = 0xe59b2c;

/**
 * Owner 2026-10-16: every report (boards, markets, your deals, quarter) posts as one card, so two
 * reports in a row never run together (Discord groups back-to-back messages with no gap).
 * First line of the text = card title; the rest = card body.
 */
function asCard(text) {
  const [first, ...rest] = String(text || '').split('\n');
  const description = rest.join('\n').replace(/^\n+/, '').trim();
  return { title: first.replace(/\*\*/g, '').slice(0, 256), ...(description ? { description } : {}), color: BRAND_GOLD };
}

function formatPhase3Leaderboard({ title, rows, totalDeals, dateHeader, quarterHeader }) {
  const [market = title] = String(title || '').split(' · ');
  const t = String(title || '');
  const period = t.includes('Last Week') ? 'lastweek'
    : t.includes('This Week') ? 'weekly'
    : t.includes('Last Month') ? 'lastmonth'
    : t.includes('This Month') ? 'monthly'
    : t.includes('Yesterday') ? 'yesterday'
    : t.includes('All-Time') ? 'alltime'
    : 'daily';
  return formatLeaderboard({
    scope: 'market',
    period,
    rows,
    total: totalDeals,
    market,
    dateContext: dateHeader || resolveDateContext(period),
    quarterLine: quarterHeader,
  });
}

function formatPhase3Master(rows, totalDeals, periodLabel, quarterHeader, dateHeader) {
  const labelToPeriod = {
    'Today': 'daily',
    'Yesterday': 'yesterday',
    'This Week': 'weekly',
    'Last Week': 'lastweek',
    'This Month': 'monthly',
    'Last Month': 'lastmonth',
    'All-Time': 'alltime',
  };
  const period = labelToPeriod[periodLabel] || 'alltime';
  return formatLeaderboard({
    scope: 'master',
    period,
    rows,
    total: totalDeals,
    dateContext: dateHeader || resolveDateContext(period),
    quarterLine: quarterHeader,
  });
}

module.exports = {
  BOARD_LINK,
  escapeMarkdown,
  displayRepName,
  rankLabel,
  formatPhase3SpeedBreakdown,
  resolveDateContext,
  formatLeaderboard,
  formatPhase3Leaderboard,
  formatPhase3Master,
  asCard,
  salesCardInput,
  salesBoardMessage,
};
