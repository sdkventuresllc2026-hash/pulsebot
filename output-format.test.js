const test = require('node:test');
const assert = require('node:assert/strict');
const { assertCleanOutput } = require('./message-format');
const { formatQuarterStatus, formatQuarterHeader } = require('./day-quarters');
const { buildPremiumDealConfirmation } = require('./premium-confirmation');
const { formatLeaderboard, resolveDateContext, BOARD_LINK, salesCardInput, salesBoardMessage } = require('./leaderboard-format');

const SAMPLE_ROWS = [
  { userId: '1', displayName: 'Henny Sells', total: 6, market: 'Virginia' },
  { userId: '2', displayName: 'Caleb Head', total: 5, market: 'Greenville' },
  { userId: '3', displayName: 'iQRexy', total: 4, market: 'Virginia' },
];

test('formatQuarterStatus is the quarter plus one plain tip, no dashes', () => {
  for (const hour of [8, 10, 14, 16, 18, 20, 22]) {
    const out = formatQuarterStatus(hour);
    assertCleanOutput(out, { maxLines: 3 });
    assert.ok(out.split('\n').filter(Boolean).length <= 2, `max 2 lines hour=${hour}`);
    assert.doesNotMatch(out, /[—–]/, `no dashes hour=${hour}`);
    if (hour < 12) assert.match(out, /^\*\*Pregame\*\* · Doors open at noon/m);
  }
});

test('formatQuarterHeader is one plain line', () => {
  assert.equal(formatQuarterHeader(18), '**Q3** · Extend the lead');
  assert.equal(formatQuarterHeader(10).split('\n').length, 1);
});

const NOW = new Date('2026-12-09T23:12:00Z'); // Wed, Dec 9, 6:12 PM ET
const lb = (o) => formatLeaderboard({ now: NOW, tz: 'America/New_York', ...o });

test('formatLeaderboard daily (Danny 12/9): title says sales, date + quarter + as of, shared ranks, only the leader bold', () => {
  const out = lb({
    scope: 'market', period: 'daily', total: 12, market: 'Clayton', quarterLine: '**Q3** · Extend the lead',
    rows: [{ displayName: 'Henry Sells', total: 5 }, { displayName: 'Jayden Clark', total: 2 }, { displayName: 'Kiaryn Crawford', total: 2 }, { displayName: 'Gabe Mcmurray', total: 2 }, { displayName: 'Levi Betley', total: 1 }],
  });
  assert.equal(out, [
    '**Clayton, sales today**',
    'Wed, Dec 9. Q3, as of 6:12 PM',
    '',
    '**1 Henry Sells, 5**',
    '2 Gabe Mcmurray, 2',
    '2 Jayden Clark, 2',
    '2 Kiaryn Crawford, 2',
    '5 Levi Betley, 1',
    '',
    '12 sales from 5 reps',
    BOARD_LINK,
  ].join('\n'));
  assert.doesNotMatch(out, /[·🏆—–]|deals|leads by|Extend/);
});

test('formatLeaderboard week shows Monday to today, no quarter; a tie for first is all bold', () => {
  const out = lb({ scope: 'market', period: 'weekly', total: 11, market: 'Virginia', quarterLine: '**Q3** · x', rows: [SAMPLE_ROWS[0], { ...SAMPLE_ROWS[1], total: 6 }] });
  assert.equal(out.split('\n')[0], '**Virginia, sales this week**');
  assert.equal(out.split('\n')[1], 'Mon, Dec 7 to Wed, Dec 9. As of 6:12 PM');
  assert.match(out, /^\*\*1 Caleb Head, 6\*\*$/m);
  assert.match(out, /^\*\*1 Henny Sells, 6\*\*$/m);
});

test('formatLeaderboard closed periods have no as of; all time has no date', () => {
  assert.equal(lb({ scope: 'market', period: 'yesterday', rows: SAMPLE_ROWS, total: 15, market: 'V' }).split('\n')[1], 'Tue, Dec 8');
  assert.equal(lb({ scope: 'master', period: 'lastmonth', rows: SAMPLE_ROWS, total: 15 }).split('\n').slice(0, 2).join('|'), '**Sales last month**|November 2026');
  assert.equal(lb({ scope: 'master', period: 'alltime', rows: SAMPLE_ROWS, total: 15 }).split('\n')[1], 'As of 6:12 PM ET');
});

test('formatLeaderboard master: town on each row, no quarter, top 10 then everyone else on Also lines', () => {
  const rows = [
    ...Array.from({ length: 6 }, (_, i) => ({ displayName: `Top ${i + 1}`, total: 10 - i, market: 'Cumming' })),
    ...Array.from({ length: 6 }, (_, i) => ({ displayName: `Two ${i + 1}`, total: 2, market: 'Clayton' })),
    ...Array.from({ length: 4 }, (_, i) => ({ displayName: `One ${i + 1}`, total: 1 })),
  ];
  const out = lb({ scope: 'master', period: 'daily', rows, total: 61, quarterLine: '**Q3** · x' });
  assert.equal(out.split('\n')[0], '**Sales today, top 10**');
  assert.equal(out.split('\n')[1], 'Wed, Dec 9. As of 6:12 PM ET');
  assert.match(out, /^\*\*1 Top 1, Cumming, 10\*\*$/m);
  assert.match(out, /^7 Two 1, Clayton, 2$/m, 'the 2 sale tie fits in 12 rows, so it stays as rows');
  assert.match(out, /^Also on the board with 1 sale: One 1, One 2, One 3, One 4$/m);
  assert.match(out, /^61 sales from 16 reps$/m);
});

test('formatLeaderboard: a tie at the cutoff that would pass 12 rows goes on one line, nobody hidden', () => {
  const rows = [
    ...Array.from({ length: 9 }, (_, i) => ({ displayName: `Top ${i + 1}`, total: 20 - i })),
    ...Array.from({ length: 9 }, (_, i) => ({ displayName: `One ${i + 1}`, total: 1 })),
  ];
  const out = lb({ scope: 'market', period: 'daily', rows, total: 153, market: 'V' });
  assert.match(out, /^9 Top 9, 12$/m);
  assert.doesNotMatch(out, /^10 /m);
  assert.match(out, /^Also on the board with 1 sale: One 1, One 2, One 3, One 4, One 5, One 6, One 7, One 8, One 9$/m);
});

test('formatLeaderboard renders empty state', () => {
  const out = lb({ scope: 'market', period: 'daily', rows: [], total: 0, market: 'Greenville' });
  assert.equal(out, ['**Greenville, sales today**', 'Wed, Dec 9. As of 6:12 PM', '', 'No sales logged yet today.', '', BOARD_LINK].join('\n'));
});

test('formatLeaderboard escapes and trims long names', () => {
  const out = lb({ scope: 'market', period: 'daily', rows: [{ displayName: 'Very_Long_*Rep*_Name_With_Extra', total: 12 }], total: 12, market: 'E' });
  assert.match(out, /^\*\*1 Very\\_Long\\_\\\*Rep\\\*\\_Name\\_Wit…, 12\*\*$/m);
});

test('formatLeaderboard stays under the Discord 2000-char limit with 80 reps', () => {
  const rows = Array.from({ length: 80 }, (_, i) => ({ displayName: `Representative Longname ${i + 1}`, total: 1 + (i % 3), market: 'Some Longer Market Name' }));
  const out = lb({ scope: 'master', period: 'alltime', rows, total: 160 });
  assert.ok(out.length <= 1900, `too long: ${out.length}`);
  assert.match(out, /^And \d+ more on fibersales\.co$/m);
  assert.match(out, /^159 sales from 80 reps$/m);
});

test('formatLeaderboard shows the fibersales.co name for a linked Discord user', () => {
  require('./real-names').setFromRoster([{ discordUserId: '3', name: 'rex ranck' }]);
  const out = lb({ scope: 'market', period: 'daily', rows: SAMPLE_ROWS, total: 15, market: 'Virginia' });
  assert.match(out, /^3 Rex Ranck, 4$/m);
  require('./real-names').setFromRoster([{ discordUserId: 'none', name: 'x' }]);
});

test('resolveDateContext formats daily and weekly labels', () => {
  assert.equal(
    resolveDateContext('daily', new Date('2026-05-21T16:00:00Z'), 'America/New_York'),
    'Today · Thursday, May 21',
  );
  assert.equal(
    resolveDateContext('weekly', new Date('2026-05-21T16:00:00Z'), 'America/New_York'),
    'This Week · May 18–24',
  );
  assert.equal(
    resolveDateContext('weekly', new Date('2026-06-01T16:00:00Z'), 'America/New_York'),
    'This Week · June 1–7',
  );
  assert.equal(
    resolveDateContext('weekly', new Date('2026-09-02T16:00:00Z'), 'America/New_York'),
    'This Week · August 31–September 6',
  );
  assert.equal(
    resolveDateContext('weekly', new Date('2026-12-31T16:00:00Z'), 'America/New_York'),
    'This Week · December 28–January 3, 2027',
  );
  assert.equal(resolveDateContext('alltime', new Date('2026-05-21T16:00:00Z'), 'America/New_York'), 'All-Time');
});

test('buildPremiumDealConfirmation no extra blank lines', () => {
  const out = buildPremiumDealConfirmation({
    displayName: 'Test Rep',
    speeds: ['1gig'],
    hypeLine: '**First of the day** for Test Rep.',
  });
  assertCleanOutput(out, { maxLines: 4 });
  assert.equal(out, '✅ **Test Rep** · 1 Gig\n**First of the day** for Test Rep.');
  assert.equal((out.match(/\n\n/g) || []).length, 0, 'no double newlines');
});

function countLines(text) {
  return text.split('\n').filter((l) => l.trim()).length;
}

test('salesCardInput: crew today has the quarter; master has towns and no quarter; closed periods have no as of', () => {
  const c = salesCardInput({ scope: 'market', period: 'daily', market: 'Clayton', total: 12, rows: [{ displayName: 'Henry Sells', total: 5, market: 'X' }], now: NOW, tz: 'America/New_York' });
  assert.deepEqual(c, { kind: 'sales', strip: 'Clayton, Wed, Dec 9', title: 'Sales today', asOf: '6:12 PM', q: { word: 'Q3', done: 2, live: 2 }, town: false, rows: [{ name: 'Henry Sells', sales: 5 }], total: 12 });
  const m = salesCardInput({ scope: 'master', period: 'weekly', total: 3, rows: [{ displayName: 'Ben Edwards', total: 3, market: 'Cumming' }], now: NOW, tz: 'America/New_York' });
  assert.equal(m.strip, 'Dec 7 to Dec 9');
  assert.equal(m.q, undefined);
  assert.deepEqual(m.rows, [{ name: 'Ben Edwards', sales: 3, crew: 'Cumming' }]);
  assert.equal(salesCardInput({ scope: 'master', period: 'lastweek', total: 0, rows: [], now: NOW, tz: 'America/New_York' }).asOf, undefined);
});

test('salesBoardMessage: picture when it drew, text card when it did not', () => {
  assert.ok(salesBoardMessage('**T**\nbody', null).embeds);
  const pic = salesBoardMessage('**T**\n[Full board on fibersales.co](https://x)', Buffer.from('png'), 'sales-today-all.png');
  assert.equal(pic.files[0].name, 'sales-today-all.png');
  assert.equal(pic.files[0].description, undefined, 'no ALT tag on the picture');
  assert.equal(pic.embeds, undefined);
});

test('sales card: before noon is Pregame with every bar dim, like the rest of Pulse', () => {
  const morning = new Date('2026-12-09T16:40:00Z'); // 11:40 AM ET
  assert.deepEqual(salesCardInput({ scope: 'market', period: 'daily', rows: [], total: 0, market: 'Clayton', now: morning, tz: 'America/New_York' }).q, { word: 'Pregame', done: 0 });
});
