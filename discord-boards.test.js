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

// ---------- group channels (Danny 2026-12-09) ----------
const GROUPS_JSON = JSON.stringify({
  QC: { role: 'Board QC', boards: ['group:josh'], leaderboard: 'qcL', wins: 'qcW' },
  ROS: { role: 'Board ROS', boards: ['group:caleb,henry', 'all'], leaderboard: 'rosL', wins: 'rosW' },
});

test('groups: flag off changes nothing, every post stays in the test channel', async () => {
  const env = { BOARDS_TEST_CHANNEL_ID: 't', BOARD_GROUPS: GROUPS_JSON };
  assert.equal(b.liveChannelFor('group:josh', 'leaderboard', env), null);
  const people = [{ name: 'A', board: 'all' }];
  assert.equal(b.withGroupBoards(people, env), people);
  const g = fakeGuild(['t', 'qcL']);
  assert.deepEqual(await b.sendBoardPost(g, { content: 'x' }, { env, channelId: 'qcL' }), { sent: false, reason: 'not a group channel' });
  assert.equal(g.sent.length, 0);
});

test('groups: flag on posts each board to its own group channel, tags notify, no test label; other ids refused', async () => {
  const env = { BOARDS_TEST_CHANNEL_ID: 't', BOARD_GROUPS: GROUPS_JSON, BOARD_GROUPS_LIVE: '1' };
  assert.equal(b.liveChannelFor('group:josh', 'leaderboard', env), 'qcL');
  assert.equal(b.liveChannelFor('all', 'wins', env), 'rosW', '"all" people join ROS');
  assert.equal(b.liveChannelFor('group:don', 'wins', env), null, 'a group with no entry stays in the test channel');
  assert.deepEqual(b.withGroupBoards([{ name: 'A', board: 'all' }, { name: 'B', board: 'group:josh' }], env).map((p) => p.board), ['group:caleb,henry', 'group:josh']);
  const g = fakeGuild(['t', 'qcL', 'crew-chat']);
  assert.equal((await b.sendBoardPost(g, { label: 'company', content: 'board', userIds: ['1', '2'] }, { env, channelId: 'qcL' })).sent, true);
  assert.deepEqual(g.sent, [{ id: 'qcL', content: 'board', flags: g.sent[0].flags, allowedMentions: { parse: [], users: ['1', '2'] } }]);
  assert.deepEqual(await b.sendBoardPost(g, { content: 'x' }, { env, channelId: 'crew-chat' }), { sent: false, reason: 'not a group channel' });
  assert.deepEqual(await b.sendBoardPost(g, { content: 'x' }, { env: { ...env, BOARDS_TEST_CHANNEL_ID: '' }, channelId: 'qcL' }), { sent: false, reason: 'off' }, 'the test channel guard still has to be set');
  assert.equal(g.sent.length, 1);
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
  assert.match(sold.content, /^Tonight's top: <@A3>\n/, 'a sale at 0 doors is a row, never a tag (1.4)');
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
// An OS-checked rep: started Nov 14, no OS order before today, so Pulse history covers their whole time with us.
const person = (key, board = 'group:x', crew = 'Slidell', os = {}) => ({ key, name: key, ids: [key], discordId: key, crew, board,
  since: '2026-11-14', repRows: 1, osSaleKnown: true, osFirstSale: null, ...os });
const logsFor = (userId, n, date) => Array.from({ length: n }, () => ({ userId, date }));
const TODAY = '2026-12-09';
const live = (counts) => ({ day: TODAY, counts, done: {}, posts: {} });

test('wins: a first run or a new day seeds quietly, then a first sale ever posts CHERRYPOP', () => {
  const people = [person('micah', 'group:x', 'Clayton')];
  let s = b.winsPass({ state: null, today: TODAY, people, logs: [] });
  assert.equal(s.posts.length, 0);
  s = b.winsPass({ state: s.state, today: TODAY, people, logs: logsFor('micah', 1, TODAY) });
  assert.deepEqual(s.posts.map((p) => p.content), ['🍒 CHERRYPOP 🍒\n<@micah> is on the board in Clayton. Welcome to the ramp']);
  const again = b.winsPass({ state: s.state, today: TODAY, people, logs: logsFor('micah', 2, TODAY) });
  assert.equal(again.posts.length, 0, 'second sale is not a moment');
  const seeded = b.winsPass({ state: { day: '2026-12-08', counts: {} }, today: TODAY, people, logs: logsFor('micah', 3, TODAY) });
  assert.equal(seeded.posts.length, 0, 'new day seeds, never floods');
});

test('wins: CHERRYPOP skips when the OS shows an earlier sale, the OS check failed, or there is no rep record', () => {
  for (const os of [{ osFirstSale: '2026-10-02' }, { osSaleKnown: false }, { repRows: 0 }]) {
    const s = b.winsPass({ state: live({ micah: 0 }), today: TODAY, people: [person('micah', 'group:x', 'Clayton', os)], logs: logsFor('micah', 1, TODAY) });
    assert.equal(s.posts.length, 0, JSON.stringify(os));
  }
  const sameDay = b.winsPass({ state: live({ micah: 0 }), today: TODAY, people: [person('micah', 'group:x', 'Clayton', { osFirstSale: TODAY })], logs: logsFor('micah', 1, TODAY) });
  assert.equal(sameDay.posts.length, 1, 'the OS already has today\'s sale: still the first');
});

test('wins: CHERRYPOP never posts when the OS roster has no firstSale field (an older OS)', () => {
  const [p] = b.buildPeople([{ name: 'Micah Lane', human: 'micah lane', kind: 'rep', discordUserId: 'm', blitz: 'Clayton', board: 'group:x', since: '2026-11-01' }]);
  assert.equal(p.osSaleKnown, false);
  const [q] = b.buildPeople([{ name: 'Micah Lane', human: 'micah lane', kind: 'rep', discordUserId: 'm', blitz: 'Clayton', board: 'group:x', since: '2026-11-01', firstSale: null },
    { name: 'Micah Lane', human: 'micah lane', kind: 'manager', discordUserId: 'm', blitz: null, board: 'group:x', since: '2026-10-20' }]);
  assert.deepEqual([q.osSaleKnown, q.repRows, q.osFirstSale, q.since], [true, 1, null, '2026-10-20']);
});

test('wins: 5, 7 and 10 SPOT texts, highest only when several cross at once, each once a day', () => {
  const people = [person('jordan')];
  const hist = logsFor('jordan', 30, '2026-11-02'); // best 30: no personal best in play
  const at = (n) => [...hist, ...logsFor('jordan', n, TODAY)];
  let s = b.winsPass({ state: live({ jordan: 4 }), today: TODAY, people, logs: at(5) });
  assert.deepEqual(s.posts.map((p) => p.content), ['5 SPOT 🔥 <@jordan> has 5 today in Slidell']);
  s = b.winsPass({ state: s.state, today: TODAY, people, logs: at(7) });
  assert.deepEqual(s.posts.map((p) => p.content), ['7 SPOT 🔥 <@jordan> has 7 today in Slidell']);
  s = b.winsPass({ state: s.state, today: TODAY, people, logs: at(10) });
  assert.deepEqual(s.posts.map((p) => p.content), ['10 SPOT 🔥 <@jordan> has 10 today in Slidell']);
  s = b.winsPass({ state: s.state, today: TODAY, people, logs: at(15) });
  assert.equal(s.posts.length, 0, 'no 15 or 20');
  const jump = b.winsPass({ state: live({ jordan: 3 }), today: TODAY, people, logs: at(11) });
  assert.deepEqual(jump.posts.map((p) => p.content), ['10 SPOT 🔥 <@jordan> has 11 today in Slidell'], 'highest only, count is the board count');
  const later = b.winsPass({ state: { ...jump.state, counts: { jordan: 4 } }, today: TODAY, people, logs: at(8) });
  assert.equal(later.posts.length, 0, '5 and 7 were marked done with the 10');
});

test('wins: personal best text; with a SPOT it rides under it in one post; once a day', () => {
  const t = person('tyler');
  const hist = logsFor('tyler', 3, '2026-11-14');
  let s = b.winsPass({ state: live({ tyler: 3 }), today: TODAY, people: [t], logs: [...hist, ...logsFor('tyler', 4, TODAY)] });
  assert.deepEqual(s.posts.map((p) => p.content), ['New PB for <@tyler>, 4 today in Slidell (old best 3 on Nov 14)']);
  s = b.winsPass({ state: { ...s.state, counts: { tyler: 4 } }, today: TODAY, people: [t], logs: [...hist, ...logsFor('tyler', 4, TODAY), { userId: 'tyler', date: TODAY }] });
  assert.deepEqual(s.posts.map((p) => p.content), ['5 SPOT 🔥 <@tyler> has 5 today in Slidell'], 'the best posts once a day, the SPOT still posts');

  const j = person('jordan');
  const h2 = logsFor('jordan', 6, '2026-11-14');
  const seven = b.winsPass({ state: live({ jordan: 6 }), today: TODAY, people: [j], logs: [...h2, ...logsFor('jordan', 7, TODAY)] });
  assert.deepEqual(seven.posts.map((p) => p.content), ['7 SPOT 🔥 <@jordan> has 7 today in Slidell\nNew PB (old best 6 on Nov 14)']);
});

test('wins: personal best skips when Pulse history starts more than 7 days after the OS start day, or there is no start day', () => {
  const hist = logsFor('tyler', 3, '2026-11-14');
  for (const os of [{ since: '2026-11-06' }, { since: null }]) {
    const s = b.winsPass({ state: live({ tyler: 3 }), today: TODAY, people: [person('tyler', 'group:x', 'Slidell', os)], logs: [...hist, ...logsFor('tyler', 4, TODAY)] });
    assert.equal(s.posts.length, 0, JSON.stringify(os));
  }
  const edge = b.winsPass({ state: live({ tyler: 3 }), today: TODAY, people: [person('tyler', 'group:x', 'Slidell', { since: '2026-11-07' })], logs: [...hist, ...logsFor('tyler', 4, TODAY)] });
  assert.equal(edge.posts.length, 1, 'exactly 7 days still counts');
});

test('wins: at most 6 a day per group, but 5, 7 and 10 SPOT always post', () => {
  const people = Array.from({ length: 8 }, (_, i) => person(`p${i}`));
  const s0 = live(Object.fromEntries(people.map((p) => [p.key, 0])));
  const firsts = b.winsPass({ state: s0, today: TODAY, people, logs: people.flatMap((p) => logsFor(p.key, 1, TODAY)) });
  assert.equal(firsts.posts.length, 6, 'cap at 6');
  const st = { ...firsts.state, counts: { ...firsts.state.counts, p0: 4 } };
  const five = b.winsPass({ state: st, today: TODAY, people, logs: [...people.flatMap((p) => logsFor(p.key, 1, TODAY)), ...logsFor('p0', 4, TODAY)] });
  assert.equal(five.posts.length, 1);
  assert.match(five.posts[0].content, /^5 SPOT/);
});

test('wins: no bold, no Took #1', () => {
  for (const t of b.winsSamples('<@1>')) assert.doesNotMatch(t, /\*\*|Took #1/);
});

test('boards count every logged sale; #wins counts only sales with proof in (Danny 12/12)', () => {
  const logs = [{ userId: 'a', date: TODAY }, { userId: 'a', date: TODAY, tfiberProofStatus: 'NEEDS_SCREENSHOT' }, { userId: 'a', date: TODAY, tfiberProofStatus: 'PROOF_ATTACHED' }];
  assert.equal(b.salesByUser(logs, TODAY).get('a'), 3);
  assert.equal(b.salesByUser(b.countedLogs(logs), TODAY).get('a'), 2);
  // #wins: 2 proven sales seeded, a third with proof pending crosses nothing; once its proof is in, it does.
  const rep = { key: 'a', ids: ['a'], name: 'Ben Edwards', discordId: 'a', crew: 'Cumming', board: 'group:x', repRows: 1, osSaleKnown: true };
  const seed = b.winsPass({ state: null, today: TODAY, people: [rep], logs: [] }).state;
  const pending = Array.from({ length: 5 }, (_, i) => ({ userId: 'a', date: TODAY, tfiberProofStatus: i ? 'PROOF_ATTACHED' : 'NEEDS_REVIEW' }));
  assert.equal(b.winsPass({ state: seed, today: TODAY, people: [rep], logs: pending }).state.counts.a, 4);
  assert.equal(b.winsPass({ state: seed, today: TODAY, people: [rep], logs: pending.map((l) => ({ ...l, tfiberProofStatus: 'PROOF_ATTACHED' })) }).posts.length, 1);
});

test('door board and live sales board give the same count for the same sales (Danny 12/12, #cumming 11 vs 13)', () => {
  const { salesCardInput } = require('./leaderboard-format');
  const logs = [
    { userId: 'ben', date: TODAY }, { userId: 'ben', date: TODAY, tfiberProofStatus: 'NEEDS_REVIEW' },
    { userId: 'ben', date: TODAY, tfiberProofStatus: 'NEEDS_SCREENSHOT' }, { userId: 'ben', date: TODAY, tfiberProofStatus: 'UNLINKED_USER' },
    { userId: 'tanner', date: TODAY, tfiberProofStatus: 'PROOF_ATTACHED' },
  ];
  const people = [
    { key: 'ben', ids: ['ben'], name: 'Ben Edwards', discordId: 'ben', crew: 'Cumming', board: 'group:x', doorsToday: 59 },
    { key: 'tanner', ids: ['tanner'], name: 'Tanner Atkins', discordId: 'tanner', crew: 'Cumming', board: 'group:x', doorsToday: 59 },
  ];
  const door = b.crewPosts(people, b.salesByUser(logs, TODAY), new Date(`${TODAY}T23:00:00Z`), () => 'America/New_York')[0].card.rows;
  // The live board (index.js phase3Rows) is one row per rep with one count per active log.
  const perRep = new Map(); for (const l of logs) perRep.set(l.userId, (perRep.get(l.userId) || 0) + 1);
  const live = salesCardInput({ scope: 'market', period: 'daily', market: 'Cumming', total: logs.length,
    rows: [...perRep].map(([userId, total]) => ({ userId, displayName: people.find((p) => p.key === userId).name, total })) }).rows;
  for (const r of live) assert.equal(door.find((d) => d.name === r.name).sales, r.sales, r.name);
  assert.equal(door.reduce((n, r) => n + r.sales, 0), live.reduce((n, r) => n + r.sales, 0));
  // An undone or removed sale is out of the logs before either board counts (activeDealLogs), so it drops off both.
  const undone = logs.slice(1);
  assert.equal(b.salesByUser(undone, TODAY).get('ben'), 3);
});

test('every name on the door and group cards gets real name capitals (Danny 12/12)', () => {
  const people = b.buildPeople([
    { human: 'andrew', name: 'Andrew moody', kind: 'rep', discordUserId: '1', blitz: 'Jacksonville', board: 'group:a', doorsToday: 89 },
    { human: 'issiaka', name: 'issiaka diawara', kind: 'rep', discordUserId: '2', blitz: 'Jacksonville', board: 'group:a', doorsToday: 88 },
    { human: 'gabe', name: 'Gabe Mcmurray — Selling Profile', kind: 'rep', discordUserId: '3', blitz: 'Greensboro', board: 'group:a', doorsToday: 53 },
  ]);
  const at = new Date(`${TODAY}T23:00:00Z`);
  const crew = b.crewPosts(people, new Map(), at, () => 'America/New_York').flatMap((p) => p.card.rows.map((r) => r.name));
  const group = b.companyPosts(people, new Map(), at)[0].card.rows.map((r) => r.name);
  for (const names of [crew, group]) assert.deepEqual([...names].sort(), ['Andrew Moody', 'Gabe McMurray', 'Issiaka Diawara']);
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
  assert.equal(g.sent[0].files[0].description, undefined, 'no ALT tag on the picture');
  assert.ok(g.sent.every((m) => m.flags === 4), 'no link preview under any post (SuppressEmbeds)');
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

test('tags: only current server members are tagged, anyone else shows as their plain name', () => {
  const people = [{ name: 'Gone Rep', ids: ['old', 'new'], discordId: 'old' }, { name: 'Left Rep', ids: ['x'], discordId: 'x' }];
  const out = b.tagOnlyMembers(people, (id) => id === 'new');
  assert.deepEqual(out.map((p) => p.discordId), ['new', null]);
  const text = b.crewBoardText({ crew: 'Clayton', day: 'Tue, Dec 8', asOf: '9:31 PM', quarter: 'Final', rows: [
    { name: 'Left Rep', discordId: null, doors: 40, sales: 0, inCanvass: true }, { name: 'Here Rep', discordId: '7', doors: 30, sales: 0, inCanvass: true }] });
  assert.equal(text.content.split('\n')[0], "Tonight's top 2: Left Rep <@7>");
  assert.deepEqual(text.userIds, ['7']);
});

test('alt text: company and Monday nobody qualifies read the card in words', () => {
  const co = b.companyBoardText({ day: 'Tue, Dec 8', asOf: '9:31 PM ET', rows: [
    { name: 'Jordan Hale', discordId: '1', crew: 'Slidell', doors: 84, sales: 2 }, { name: 'Kellen Ames', discordId: '2', crew: 'Jacksonville NC', doors: 79, sales: 0 }] });
  assert.equal(co.alt, 'Doors tonight, top 2, Tue, Dec 8, as of 9:31 PM ET. 1 Jordan Hale, Slidell, 84 doors, 2 sales. 2 Kellen Ames, Jacksonville NC, 79 doors. 163 doors, 2 sales from 2 reps.');
  const mon = b.mondayText({ range: 'Nov 30 to Dec 6', rows: [
    { name: 'Reggie Fontaine', discordId: '1', doors: 228, sales: 1 }, { name: 'A B', discordId: '2', doors: 100, sales: 0 }, { name: 'C D', discordId: '3', doors: 50, sales: 0 }] });
  assert.equal(mon.alt, 'Last week, Nov 30 to Dec 6. Most doors: Reggie Fontaine, 228. 378 doors, 1 sale from 3 reps.');
});

test('crew board: a sale with 0 doors is never in the tag line (1.4)', () => {
  const out = b.crewBoardText({ crew: 'Coats', day: 'Tue, Dec 8', asOf: '9:31 PM', quarter: 'Final', rows: [
    { name: 'Al One', discordId: '1', doors: 40, sales: 0, inCanvass: true }, { name: 'Bo Two', discordId: '2', doors: 30, sales: 0, inCanvass: true },
    { name: 'Cy Zero', discordId: '3', doors: 0, sales: 1, inCanvass: true }] });
  assert.equal(out.content.split('\n')[0], "Tonight's top 2: <@1> <@2>");
});

test('crew boards: their own crew chat only when groups are live; flag off keeps them in the test channel', async () => {
  const off = { BOARDS_TEST_CHANNEL_ID: 't', BOARD_GROUPS: GROUPS_JSON };
  const on = { ...off, BOARD_GROUPS_LIVE: '1' };
  const g = fakeGuild(['t', 'crew-chat']);
  assert.deepEqual(await b.sendBoardPost(g, { content: 'x' }, { env: off, channelId: 'crew-chat', crewChat: true }), { sent: false, reason: 'not a group channel' });
  assert.equal((await b.sendBoardPost(g, { label: 'crew', content: 'crew board', userIds: ['1'] }, { env: on, channelId: 'crew-chat', crewChat: true })).sent, true);
  assert.deepEqual(g.sent.map((m) => m.id), ['crew-chat'], 'no test label in the crew chat');
});

// ---------- wrong channel reply (Danny 12/11) ----------
test('wrong channel reply: two short sentences naming the crew chat, the first only when the crew is unknown', () => {
  assert.equal(b.wrongChannelReply('board', '123'), 'Boards work in your crew chat. Yours is <#123>.');
  assert.equal(b.wrongChannelReply('log', '123'), 'Log deals in your crew chat. Yours is <#123>.');
  assert.equal(b.wrongChannelReply('board', null), 'Boards work in your crew chat.');
  assert.equal(b.wrongChannelReply('log', null), 'Log deals in your crew chat.');
  for (const text of [b.wrongChannelReply('board', '1'), b.wrongChannelReply('log', null)]) {
    assert.ok(text.split('. ').length <= 2);
    assert.doesNotMatch(text, /!|`|[—–-]|·/); // no "!lb" words, no backticks, no dashes, no market list
  }
});

// ---------- one crew per person (Danny 12/11) ----------
{
  const now = Date.parse('2026-12-10T22:00:00Z'), ago = (h) => new Date(now - h * 3_600_000).toISOString();
  const cards = [
    { id: 1, name: 'Lexington', members: ['henry', 'rex'] }, { id: 2, name: 'Clayton', members: ['henry', 'michal', 'moved'] },
    { id: 3, name: 'Michigan', members: ['caleb', 'jacob'] }, { id: 4, name: 'Cumming', members: ['caleb', 'isaac'] },
  ];
  const cardOfLog = (l) => l.card;
  const log = (userId, card, h) => ({ userId, card, timestamp: ago(h) });
  const run = (p, logs) => b.crewFor(p, { cards, logs, cardOfLog, now });

  test('crew: Henry on Lexington and Clayton, selling in Clayton, is Clayton', () =>
    assert.equal(run({ ids: ['henry'], crew: 'Lexington', manager: true }, [log('henry', 'Clayton', 3)]), 'Clayton'));
  test('crew: Caleb on Michigan and Cumming, selling in Cumming, is Cumming', () =>
    assert.equal(run({ ids: ['caleb'], crew: 'Michigan', manager: true }, [log('caleb', 'Cumming', 5), log('caleb', 'Cumming', 1)]), 'Cumming'));
  test('crew: sold in two towns today, the later sale wins', () =>
    assert.equal(run({ ids: ['henry'], crew: 'Lexington', manager: true }, [log('henry', 'Clayton', 6), log('henry', 'Lexington', 1)]), 'Lexington'));
  test('crew: no sale in 7 days, the newest card', () =>
    assert.equal(run({ ids: ['henry'], crew: 'Lexington', manager: true }, [log('henry', 'Clayton', 24 * 8)]), 'Lexington'));
  test('crew: a rep moved mid week is on the new card before their first sale there', () =>
    assert.equal(run({ ids: ['moved'], crew: 'Clayton', manager: false }, [log('moved', 'Lexington', 48)]), 'Clayton'));
  test('crew: a manager selling in a chat whose card they are not on shows that chat', () =>
    assert.equal(run({ ids: ['boss'], crew: 'Lexington', manager: true }, [log('boss', 'Cumming', 2)]), 'Cumming'));
  test('crew: a sale in an archived or cardless chat never names a crew', () =>
    assert.equal(run({ ids: ['rex'], crew: 'Lexington', manager: false }, [log('rex', 'Pampa', 2), log('rex', null, 1)]), 'Lexington'));
  test('crew: knocked, never sold, the card; on no card and no sale, none', () => {
    assert.equal(run({ ids: ['jacob'], crew: 'Michigan', manager: false }, []), 'Michigan');
    assert.equal(run({ ids: ['nocard'], crew: null, manager: false }, [log('nocard', 'Clayton', 1)]), null);
  });
  test('crew: two Discord accounts for one person count as one', () =>
    assert.equal(run({ ids: ['caleb', 'caleb2'], crew: 'Michigan', manager: true }, [log('caleb2', 'Cumming', 1)]), 'Cumming'));

  test('crew: buildPeople marks managers; withCrews puts each person on one crew board only', () => {
    const people = b.buildPeople([
      { human: 'henry', name: 'Henry Sells', kind: 'manager', discordUserId: 'henry', blitz: 'Lexington', board: 'group:a', doorsToday: 40 },
      { human: 'henry', name: 'Henry Sells', kind: 'rep', discordUserId: 'henry', blitz: 'Lexington', board: 'group:a', doorsToday: 40 },
      { human: 'rex', name: 'Rex Lane', kind: 'rep', discordUserId: 'rex', blitz: 'Lexington', board: 'group:a', doorsToday: 30 },
      { human: 'michal', name: 'Michal Stapleton', kind: 'rep', discordUserId: 'michal', blitz: 'Clayton', board: 'group:a', doorsToday: 50 },
    ]);
    assert.equal(people.find((p) => p.key === 'henry').manager, true);
    assert.equal(people.find((p) => p.key === 'rex').manager, false);
    const logs = [{ ...log('henry', 'Clayton', 2), date: '2026-12-10' }, { ...log('henry', 'Clayton', 30 * 24), date: '2026-11-10' }];
    const crewed = b.withCrews(people, { cards, logs, cardOfLog, now });
    const posts = b.crewPosts(crewed, b.salesByUser(logs, '2026-12-10'), new Date(now), () => 'America/New_York');
    const onBoards = posts.flatMap((p) => p.card.rows.map((r) => `${p.crew}:${r.name}`));
    assert.deepEqual(onBoards.filter((x) => x.endsWith('Henry Sells')), ['Clayton:Henry Sells']);
    assert.deepEqual(posts.find((p) => p.crew === 'Clayton').card.rows.find((r) => r.name === 'Henry Sells'), { name: 'Henry Sells', doors: 40, sales: 1 });
    const company = b.companyPosts(crewed, b.salesByUser(logs, '2026-12-10'), new Date(now));
    assert.equal(company[0].card.rows.find((r) => r.name === 'Henry Sells').crew, 'Clayton');
  });
}

test('wins: the town is the one crew first; today\'s latest sale chat only for someone on no crew (Danny 12/11)', () => {
  const sale = (marketName) => ({ userId: 'henry', date: TODAY, marketName });
  const crewed = b.winsPass({ state: live({ henry: 4 }), today: TODAY, people: [person('henry', 'group:x', 'Clayton')], logs: [...Array(4).fill(sale('Clayton')), sale('Lexington')] });
  assert.match(crewed.posts[0].content, /has 5 today in Clayton$/);
  const noCrew = b.winsPass({ state: live({ henry: 4 }), today: TODAY, people: [person('henry', 'group:x', null)], logs: [...Array(4).fill(sale('Clayton')), sale('Lexington')] });
  assert.match(noCrew.posts[0].content, /has 5 today in Lexington$/);
});
