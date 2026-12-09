const test = require('node:test');
const assert = require('node:assert/strict');
const b = require('./discord-boards');

// ---------- the guard ----------
function fakeGuild(channelIds) {
  const sent = [], fetched = [];
  const ch = (id) => ({ id, isTextBased: () => true, send: async (m) => { sent.push({ id, ...m }); } });
  return {
    sent, fetched,
    channels: { cache: new Map(), fetch: async (id) => { fetched.push(id); if (!channelIds.includes(id)) throw new Error('Unknown Channel'); return ch(id); } },
  };
}

test('guard: with BOARDS_TEST_CHANNEL_ID set, every post goes to the test channel and nowhere else', async () => {
  const g = fakeGuild(['test1', 'crew-chat', 'leaderboard', 'wins']);
  const env = { BOARDS_TEST_CHANNEL_ID: 'test1' };
  for (const label of ['crew board', 'company board', 'Monday', 'welcome', '#wins']) {
    const out = await b.sendBoardPost(g, { label, content: `x ${label}`, userIds: ['111'] }, { env });
    assert.equal(out.sent, true);
  }
  assert.deepEqual([...new Set(g.fetched)], ['test1']);
  assert.ok(g.sent.length === 10 && g.sent.every((m) => m.id === 'test1'));
  assert.ok(g.sent.every((m) => m.allowedMentions.parse.length === 0 && (m.allowedMentions.users || []).length === 0), 'scheduled test posts ping nobody');
});

test('guard: with BOARDS_TEST_CHANNEL_ID unset, nothing posts and no channel is looked up', async () => {
  const g = fakeGuild(['crew-chat']);
  for (const env of [{}, { BOARDS_TEST_CHANNEL_ID: '' }, { BOARDS_TEST_CHANNEL_ID: '  ' }]) {
    const out = await b.sendBoardPost(g, { content: 'board', userIds: ['1'] }, { env });
    assert.deepEqual(out, { sent: false, reason: 'off' });
  }
  assert.equal(g.fetched.length, 0);
  assert.equal(g.sent.length, 0);
});

test('guard: a hand fired post may ping only the person who fired it', async () => {
  const g = fakeGuild(['t']);
  await b.sendBoardPost(g, { content: 'x', userIds: ['danny', 'rep'] }, { env: { BOARDS_TEST_CHANNEL_ID: 't' }, pingIds: ['danny'] });
  assert.deepEqual(g.sent[0].allowedMentions, { parse: [], users: ['danny'] });
});

// ---------- crew board ----------
const r = (name, doors, sales = 0, id = name[0] + name.length) => ({ name, discordId: id, doors, sales, inCanvass: true });

test('crew board text matches the standard (mock 25 shape)', () => {
  const out = b.crewBoardText({ crew: 'Slidell', day: 'Tue, Dec 8', asOf: '8:31 PM', quarter: 'Q4', rows: [
    r('Jordan Hale', 84, 2, '1'), r('Trent Calloway', 77, 1, '2'), r('Andre Whitfield', 70, 0, '3'), r('Grant Ellery', 31), r('Cole Danvers', 0),
  ] });
  assert.equal(out.content, [
    "Tonight's top 3: <@1> <@2> <@3>",
    '**Doors tonight, Slidell, Tue, Dec 8.** As of 8:31 PM, Q4.',
    '1 Jordan Hale, 84 doors, 2 sales',
    '2 Trent Calloway, 77 doors, 1 sale',
    '3 Andre Whitfield, 70 doors',
    '4 Grant Ellery, 31 doors',
    '262 doors, 3 sales from 4 reps',
    '-# [Full board on fibersales.co](https://www.fibersales.co/leaderboard)',
  ].join('\n'));
  assert.deepEqual(out.userIds, ['1', '2', '3']);
});

test('crew board: no doors line on the final board only, 3 or more knocked, everyone named', () => {
  const rows = [r('A A', 9), r('B B', 8), r('C C', 7), r('Kenji Sato', 0), r('Shawn Riggs', 0), { ...r('Not In Canvass', 0), inCanvass: false }];
  const final = b.crewBoardText({ crew: 'Lexington', day: 'Fri, Dec 4', asOf: '9:31 PM', quarter: 'Final', rows });
  assert.match(final.content, /As of 9:31 PM, final\./);
  assert.match(final.content, /\nNo doors tonight: Kenji Sato and Shawn Riggs\n/);
  const live = b.crewBoardText({ crew: 'Lexington', day: 'Fri, Dec 4', asOf: '8:31 PM', quarter: 'Q4', rows });
  assert.doesNotMatch(live.content, /No doors/);
  const two = b.crewBoardText({ crew: 'X', day: 'd', asOf: 't', quarter: 'Final', rows: [r('A A', 9), r('B B', 8), r('Kenji Sato', 0)] });
  assert.doesNotMatch(two.content, /No doors/, 'fewer than 3 knocked');
  assert.match(two.content, /^Tonight's top 2: /);
  const eleven = Array.from({ length: 11 }, (_, i) => r(`P${String.fromCharCode(65 + i)} Q`, 50 - i));
  assert.doesNotMatch(b.crewBoardText({ crew: 'X', day: 'd', asOf: 't', quarter: 'Final', rows: [...eleven, r('Kenji Sato', 0)] }).content, /No doors/, 'never when people are left off the list');
});

test('crew board: one person, tie at 3, nobody knocked, a sale with 0 doors, no Discord link', () => {
  const one = b.crewBoardText({ crew: 'Carolinas', day: 'Thu, Dec 3', asOf: '9:31 PM', quarter: 'Final', rows: [r('Isaac Pruitt', 40, 0, '9')] });
  assert.match(one.content, /^Tonight's top: <@9>\n/);
  assert.doesNotMatch(one.content, /from 1 reps/);
  const tie = b.crewBoardText({ crew: 'X', day: 'd', asOf: 't', quarter: 'Q4', rows: [r('A A', 9, 0, '1'), r('B B', 8, 0, '2'), r('C C', 7, 0, '3'), r('D D', 7, 0, '4'), r('E E', 2, 0, '5')] });
  assert.match(tie.content, /^Tonight's top 4: <@1> <@2> <@3> <@4>\n/);
  assert.equal(b.crewBoardText({ crew: 'X', day: 'd', asOf: 't', quarter: 'Q4', rows: [r('A A', 0), r('B B', 0, 1)] }), null, 'nobody knocked: no post');
  const sold = b.crewBoardText({ crew: 'X', day: 'd', asOf: 't', quarter: 'Q4', rows: [r('A A', 9), { ...r('Wade Kessler', 0, 1), discordId: null }] });
  assert.match(sold.content, /\n2 Wade Kessler, 0 doors, 1 sale\n/);
  assert.match(sold.content, /^Tonight's top 2: <@A3> Wade Kessler\n/, 'no link: plain name, no @');
});

// ---------- company board ----------
test('company board: crew after each name, ranks 4 to 10 in the small line, tie at 10 shows everyone tied', () => {
  const rows = Array.from({ length: 11 }, (_, i) => ({ name: `N${String.fromCharCode(65 + i)} X`, discordId: `${i}`, crew: 'Slidell', doors: i >= 9 ? 52 : 90 - i * 3, sales: i === 0 ? 2 : 0 }));
  const out = b.companyBoardText({ day: 'Tue, Dec 8', asOf: '9:31 PM ET', rows });
  const lines = out.content.split('\n');
  assert.equal(lines[0], "Tonight's top 3: <@0> <@1> <@2>");
  assert.equal(lines[1], '**Doors tonight, top 10, Tue, Dec 8.** As of 9:31 PM ET.');
  assert.equal(lines[2], '1 NA X, Slidell, 90 doors, 2 sales');
  assert.equal(lines.filter((l) => /^10 /.test(l)).length, 2, 'tie at 10: both show');
  assert.match(out.content, /\n-# Also on the board: <@3> .* <@9> <@10>\n/);
  assert.equal(b.companyBoardText({ day: 'd', asOf: 't', rows: [{ name: 'Solo', crew: 'X', doors: 9, sales: 0 }] }), null, 'one person: no company board');
});

// ---------- Monday ----------
const w = (name, doors, sales, id = name) => ({ name, discordId: id, doors, sales });
test('Monday most effective matches the standard (mock 35)', () => {
  const rows = [w('Kellen Ames', 308, 11, 'K'), w('Ray Okafor', 306, 9, 'R'), w('Bryce Nolan', 370, 10, 'B'), w('Jordan Hale', 412, 2, 'J'), w('Low Volume', 100, 4, 'L')];
  const out = b.mondayText({ range: 'Nov 30 to Dec 6', rows });
  assert.equal(out.content, [
    "<@K> was last week's most effective rep. 1 sale every 28 doors.",
    '**Most effective, Nov 30 to Dec 6.**',
    '1 Kellen Ames, 1 sale every 28 doors, 11 sales from 308 doors',
    '2 Ray Okafor, 1 sale every 34 doors, 9 sales from 306 doors',
    '3 Bryce Nolan, 1 sale every 37 doors, 10 sales from 370 doors',
    'Most doors: Jordan Hale, 412',
    '1,496 doors, 36 sales from 5 reps',
    '-# Also in the top 3: <@R> <@B>. Most doors: <@J>, 412.',
    '-# Most effective needs 150 doors and 3 sales in the week.',
    '-# [Full board on fibersales.co](https://www.fibersales.co/leaderboard)',
  ].join('\n'));
  assert.deepEqual(out.userIds.sort(), ['B', 'J', 'K', 'R']);
});

test('Monday: minimum is 150 doors and 3 sales, ties, nobody qualifies, winner has most doors', () => {
  assert.equal(b.effective([w('A', 150, 3), w('B', 149, 5), w('C', 400, 2)]).map((x) => x.name).join(), 'A');
  const tie = b.effective([w('Bryce Nolan', 348, 12), w('Kellen Ames', 290, 10)]);
  assert.deepEqual(tie.map((x) => [x.name, x.rank]), [['Bryce Nolan', 1], ['Kellen Ames', 2]], 'same ratio: more sales wins');
  const none = b.mondayText({ range: 'r', rows: [w('Reggie Fontaine', 228, 2, 'R'), w('B B', 100, 1), w('C C', 50, 0)] });
  assert.match(none.content, /^Most doors last week: <@R>, 228\.\n/);
  assert.match(none.content, /\n-# Next week, most effective goes to the fewest doors per sale from 150 doors and 3 sales\.\n/);
  const winMd = b.mondayText({ range: 'r', rows: [w('Reggie Fontaine', 271, 9, 'R'), w('B B', 200, 3), w('C C', 50, 0)] });
  assert.match(winMd.content, / Most doors: Reggie Fontaine, 271\.\n/, 'tagged once: plain in the most doors line');
  const full = b.mondayText({ range: 'r', rows: [w('A A', 279, 9, 'a'), w('B B', 279, 9, 'b'), w('C C', 50, 0)] });
  assert.match(full.content, /^<@a> and <@b> were last week's most effective reps\. 1 sale every 31 doors each\./);
  assert.equal(b.mondayText({ range: 'r', rows: [w('A', 300, 9), w('B', 300, 9)] }), null, 'fewer than 3 knocked: no post');
});

// ---------- copy rules ----------
test('no dashes, middle dots, dollars, percents, Palmetto or owner in any template', () => {
  const texts = [b.WELCOME_TEXT, ...b.winsSamples('<@1>')];
  for (const t of texts) assert.doesNotMatch(t, /[—–·$%]| - |Palmetto|owner/i);
});

// ---------- #wins moments ----------
const person = (key, board = 'group:x', crew = 'Slidell') => ({ key, name: key, ids: [key], discordId: key, crew, board });
const logsFor = (userId, n, date) => Array.from({ length: n }, () => ({ userId, date }));
const TODAY = '2026-12-09';

test('wins: a first run or a new day seeds quietly, then a first sale ever posts First deal', () => {
  const people = [person('micah', 'group:x', 'Clayton')];
  let s = b.winsPass({ state: null, today: TODAY, people, logs: [] });
  assert.equal(s.posts.length, 0);
  s = b.winsPass({ state: s.state, today: TODAY, people, logs: logsFor('micah', 1, TODAY) });
  assert.deepEqual(s.posts.map((p) => p.content), ['**First deal.** <@micah> just got a first sale in Clayton.']);
  const again = b.winsPass({ state: s.state, today: TODAY, people, logs: logsFor('micah', 2, TODAY) });
  assert.equal(again.posts.length, 0, 'second sale is not a moment');
  const seeded = b.winsPass({ state: { day: '2026-12-08', counts: {} }, today: TODAY, people, logs: logsFor('micah', 3, TODAY) });
  assert.equal(seeded.posts.length, 0, 'new day seeds, never floods');
});

test('wins: Ten spot with a personal best carries the old best line; a personal best posts once a day', () => {
  const people = [person('jordan')];
  const history = [...logsFor('jordan', 9, '2026-11-14'), ...logsFor('jordan', 9, '2026-11-20')];
  let s = { state: { day: TODAY, counts: { jordan: 9 }, done: {}, posts: {} } };
  s = b.winsPass({ state: s.state, today: TODAY, people, logs: [...history, ...logsFor('jordan', 10, TODAY)] });
  assert.deepEqual(s.posts.map((p) => p.content), ['**Ten spot.** <@jordan> just hit 10 sales in Slidell.\n-# Old best was 9 on Nov 14.']);

  const t = person('tyler');
  let s2 = { state: { day: TODAY, counts: { tyler: 6 }, done: {}, posts: {} } };
  const hist2 = logsFor('tyler', 6, '2026-11-14');
  s2 = b.winsPass({ state: s2.state, today: TODAY, people: [t], logs: [...hist2, ...logsFor('tyler', 7, TODAY)] });
  assert.deepEqual(s2.posts.map((p) => p.content), ['**Personal best.** <@tyler> just hit 7 sales in Slidell.\n-# Old best was 6 on Nov 14.']);
  s2 = b.winsPass({ state: s2.state, today: TODAY, people: [t], logs: [...hist2, ...logsFor('tyler', 8, TODAY)] });
  assert.equal(s2.posts.length, 0, 'once per rep per day');
  s2 = b.winsPass({ state: { ...s2.state, counts: { tyler: 9 } }, today: TODAY, people: [t], logs: [...hist2, ...logsFor('tyler', 10, TODAY)] });
  assert.deepEqual(s2.posts.map((p) => p.content), ['**Ten spot.** <@tyler> just hit 10 sales in Slidell.'], 'no repeat of Old best was');
});

test('wins: Took #1 only when passing the leader from 3 sales up, never for drawing level', () => {
  const people = [person('kellen'), person('ray')];
  const hist = [...logsFor('kellen', 9, '2026-11-01'), ...logsFor('ray', 9, '2026-11-01')];
  const at = (k, rr) => [...hist, ...logsFor('kellen', k, TODAY), ...logsFor('ray', rr, TODAY)];
  let s = { state: { day: TODAY, counts: { kellen: 2, ray: 3 }, done: {}, posts: {} } };
  s = b.winsPass({ state: s.state, today: TODAY, people, logs: at(3, 3) });
  assert.equal(s.posts.length, 0, 'drawing level does not post');
  s = b.winsPass({ state: s.state, today: TODAY, people, logs: at(4, 3) });
  assert.deepEqual(s.posts.map((p) => p.content), ['**Took #1.** <@kellen> leads the group today with 4 sales.']);
});

test('wins: at most 6 a day per group, but Monster day and Ten spot always post', () => {
  const people = Array.from({ length: 8 }, (_, i) => person(`p${i}`));
  const s0 = { day: TODAY, counts: Object.fromEntries(people.map((p) => [p.key, 0])), done: {}, posts: {} };
  const firsts = b.winsPass({ state: s0, today: TODAY, people, logs: people.flatMap((p) => logsFor(p.key, 1, TODAY)) });
  assert.equal(firsts.posts.length, 6, 'cap at 6');
  const st = { ...firsts.state, counts: { ...firsts.state.counts, p0: 9 } };
  const ten = b.winsPass({ state: st, today: TODAY, people, logs: [...people.flatMap((p) => logsFor(p.key, 1, TODAY)), ...logsFor('p0', 9, TODAY)] });
  assert.equal(ten.posts.length, 1);
  assert.match(ten.posts[0].content, /^\*\*Ten spot\.\*\*/);
});

test('wins and boards count only deals on the board: proof still pending does not count', () => {
  const logs = [{ userId: 'a', date: TODAY }, { userId: 'a', date: TODAY, tfiberProofStatus: 'NEEDS_SCREENSHOT' }, { userId: 'a', date: TODAY, tfiberProofStatus: 'PROOF_ATTACHED' }];
  assert.equal(b.salesByUser(logs, TODAY).get('a'), 2);
});

// ---------- people ----------
test('people: one per human, hidden branches and Danny left off', () => {
  const people = b.buildPeople([
    { name: 'Caleb Head', human: 'caleb head', discordUserId: '1', blitz: 'Cumming', board: 'group:a', doorsToday: 40 },
    { name: 'Caleb Head — Selling Profile', human: 'caleb head', discordUserId: '1', blitz: null, board: 'group:a', doorsToday: 40 },
    { name: 'Hidden Rep', human: 'hidden rep', discordUserId: '2', blitz: 'X', board: 'hidden', doorsToday: 10 },
    { name: 'Danny K', human: 'danny k', discordUserId: '3', blitz: 'X', board: 'all', doorsToday: 5 },
  ], (p) => /^danny\b/i.test(p.name));
  assert.deepEqual(people.map((p) => [p.name, p.crew, p.doorsToday, p.ids]), [['Caleb Head', 'Cumming', 40, ['1']]]);
});

test('time and weeks: Central crews read their own time, last week is Monday to Sunday', () => {
  const at = new Date('2026-12-09T02:31:00Z'); // 9:31 PM ET Tue Dec 8
  assert.equal(b.quarterWord(b.hourIn(at, b.tzForState('LA'))), 'Q4');
  assert.equal(b.quarterWord(b.hourIn(at, b.tzForState('NC'))), 'Final');
  assert.deepEqual(b.lastWeek('2026-12-07'), { from: '2026-11-30', to: '2026-12-06' });
  assert.deepEqual(b.lastWeek('2026-12-09'), { from: '2026-11-30', to: '2026-12-06' });
});

// ---------- image cards (4.5), lock screen fallback layout, text fallback ----------
const cardPeople = [
  { name: 'Jordan Hale', discordId: '1', crew: 'Slidell', board: 'group:a', key: 'jh', doorsToday: 84, ids: ['u1'] },
  { name: 'Trent Calloway', discordId: '2', crew: 'Slidell', board: 'group:a', key: 'tc', doorsToday: 77, ids: ['u2'] },
  { name: 'Cole Danvers', discordId: '3', crew: 'Slidell', board: 'group:a', key: 'cd', doorsToday: 0, ids: ['u3'] },
  { name: 'Nate Off', discordId: '4', crew: 'Slidell', board: 'group:a', key: 'no', doorsToday: null, ids: ['u4'] },
];
const cardAt = new Date('2026-12-09T01:31:00Z'); // 8:31 PM ET, Q4

test('cards: each board carries the counts the OS card route draws', () => {
  const [crew] = b.crewPosts(cardPeople, new Map([['u1', 2]]), cardAt, () => b.ET);
  assert.deepEqual(crew.card, { kind: 'crew', crew: 'Slidell', day: 'Tue, Dec 8', q: { word: 'Q4', asOf: '8:31 PM', done: 3, live: 3 },
    rows: [{ name: 'Jordan Hale', doors: 84, sales: 2 }, { name: 'Trent Calloway', doors: 77, sales: 0 }, { name: 'Cole Danvers', doors: 0, sales: 0 }] });
  const [company] = b.companyPosts(cardPeople, new Map([['u1', 2]]), cardAt);
  assert.equal(company.card.kind, 'company');
  assert.deepEqual([company.card.groupTotal, company.card.groupSales, company.card.groupReps], [161, 2, 2]);
  assert.deepEqual(company.card.rows[0], { name: 'Jordan Hale', doors: 84, sales: 2, crew: 'Slidell' });
});

test('cards: with a PNG the message is the tag line and small lines, card attached with the board as alt text', async () => {
  const g = fakeGuild(['t']);
  const [post] = b.crewPosts(cardPeople, new Map([['u1', 2]]), cardAt, () => b.ET);
  const png = Buffer.from('png');
  const out = await b.sendBoardCard(g, post, async () => png, { env: { BOARDS_TEST_CHANNEL_ID: 't' } });
  assert.equal(out.sent, true);
  assert.equal(g.sent[0].content, "Tonight's top 2: <@1> <@2>\n" + b.LINK);
  assert.equal(g.sent[0].files[0].attachment, png);
  assert.equal(g.sent[0].files[0].name, 'card.png');
  assert.match(g.sent[0].files[0].description, /^Doors tonight, Slidell, Tue, Dec 8\. As of 8:31 PM, Q4\. 1 Jordan Hale, 84 doors, 2 sales\./);
  assert.deepEqual(g.sent[0].allowedMentions, { parse: [], users: [] });
});

test('cards: fetch fails, times out or is refused, the text board posts instead', async () => {
  const [post] = b.crewPosts(cardPeople, new Map(), cardAt, () => b.ET);
  for (const fetchCard of [async () => null, async () => { throw new Error('timeout'); }]) {
    const g = fakeGuild(['t']);
    await b.sendBoardCard(g, post, fetchCard, { env: { BOARDS_TEST_CHANNEL_ID: 't' } });
    assert.equal(g.sent.length, 1);
    assert.equal(g.sent[0].content, post.content);
    assert.equal(g.sent[0].files, undefined);
  }
});

test('cards: guard still holds, unset means no card is even fetched into a channel', async () => {
  const g = fakeGuild(['t']);
  const [post] = b.crewPosts(cardPeople, new Map(), cardAt, () => b.ET);
  const out = await b.sendBoardCard(g, post, async () => Buffer.from('png'), { env: {} });
  assert.deepEqual(out, { sent: false, reason: 'off' });
  assert.equal(g.fetched.length + g.sent.length, 0);
});

test('cards: OS client returns null on a refused card, a bad status or a timeout, the PNG otherwise', async () => {
  const { fetchBoardCard } = require('./fiberSalesOsClient');
  const keep = { u: process.env.FIBERSALES_OS_URL, s: process.env.PULSE_OS_SECRET };
  process.env.FIBERSALES_OS_URL = 'https://os.test'; process.env.PULSE_OS_SECRET = 's';
  try {
    const res = (status, type) => async () => new Response(status === 200 ? 'png' : '{}', { status, headers: { 'content-type': type } });
    assert.equal(await fetchBoardCard({ kind: 'welcome' }, res(422, 'application/json')), null);
    assert.equal(await fetchBoardCard({ kind: 'welcome' }, res(500, 'application/json')), null);
    const slow = (_u, o) => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(o.signal.reason)));
    assert.equal(await fetchBoardCard({ kind: 'welcome' }, slow, 20), null);
    assert.equal(String(await fetchBoardCard({ kind: 'welcome' }, res(200, 'image/png'))), 'png');
  } finally {
    for (const [k, v] of [['FIBERSALES_OS_URL', keep.u], ['PULSE_OS_SECRET', keep.s]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});
