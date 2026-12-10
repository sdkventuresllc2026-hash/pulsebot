const test = require('node:test');
const assert = require('node:assert/strict');
const { planMember, indexRoster } = require('./access-sync');

const roster = {
  active: [
    { name: 'Jadin Kent', kind: 'rep', discordUserId: '100' },
    { name: 'Don Salcedo', kind: 'rep', discordUserId: null },
    { name: 'Don Salcedo', kind: 'manager', discordUserId: null }, // same human, two records
    { name: 'Isaiah Bradley', kind: 'rep', discordUserId: null },
    { name: 'Isaiah Bradley', kind: 'rep', discordUserId: null }, // two different humans
  ],
  inactive: [{ name: 'Haden Massey', kind: 'manager', discordUserId: '200' }],
};
const idx = indexRoster(roster);
const member = (over) => ({ id: '0', username: 'x', displayName: 'x', isBot: false, roleNames: [], outranksBot: false, hasMember: false, ...over });

test('active by Discord id gets Member; already has it = nothing', () => {
  assert.equal(planMember(member({ id: '100' }), idx).action, 'grant');
  assert.equal(planMember(member({ id: '100', hasMember: true }), idx).action, 'none');
});

test('inactive by Discord id is stripped of Member and market roles', () => {
  assert.equal(planMember(member({ id: '200', hasMember: true, roleNames: ['Member', 'Pulse · Ashtabula'] }), idx).action, 'strip');
  assert.equal(planMember(member({ id: '200', roleNames: [] }), idx).action, 'none');
});

test('exact real name links + grants, nickname in parentheses ignored, duplicates refused', () => {
  const don = planMember(member({ id: '300', displayName: 'Don Salcedo (Don)' }), idx);
  assert.equal(don.action, 'link_and_grant');
  assert.equal(don.person.name, 'Don Salcedo');
  assert.equal(planMember(member({ id: '301', displayName: 'Isaiah Bradley' }), idx).action, 'none');
  assert.equal(planMember(member({ id: '302', displayName: 'Don' }), idx).action, 'none');
});

test('never touches bots, Owner/Manager holders, or anyone above the bot; unknowns are left alone', () => {
  assert.equal(planMember(member({ id: '200', isBot: true }), idx).reason, 'bot');
  assert.equal(planMember(member({ id: '200', roleNames: ['Manager', 'Member'] }), idx).reason, 'protected');
  assert.equal(planMember(member({ id: '200', outranksBot: true }), idx).reason, 'protected');
  assert.equal(planMember(member({ id: '999', displayName: 'dboy1011' }), idx).reason, 'unknown to the OS');
});

// ---------- Group board roles (Danny 2026-12-09) ----------
const { planBoardRoles, syncBoardRoles } = require('./access-sync');
const { boardGroups, boardExtraIds } = require('./discord-boards');
const TODAY = '2026-12-09';
const ENV = {
  BOARD_GROUPS: JSON.stringify({
    QC: { role: 'Board QC', boards: ['group:josh'], leaderboard: 'qcL', wins: 'qcW' },
    ROS: { role: 'Board ROS', boards: ['group:caleb,henry', 'all'], leaderboard: 'rosL', wins: 'rosW' },
    TDA: { role: 'Board TDA', boards: ['group:don'], leaderboard: 'tdaL', wins: 'tdaW' },
  }),
  BOARD_ROLE_EXTRA_IDS: JSON.stringify({ 'Board QC': ['dlo'] }),
};
const GROUPS = boardGroups(ENV);
const EXTRA = boardExtraIds(ENV);
const row = (name, discordUserId, board, extra = {}) => ({ name, kind: 'rep', discordUserId, board, lastSale: null, since: '2026-01-05', ...extra });
const boardRoster = { ok: true, active: [
  row('Ros Seller', 'r1', 'group:caleb,henry', { lastSale: '2026-12-07' }),
  row('Day Thirty', 'd30', 'group:caleb,henry', { lastSale: '2026-11-09' }),
  row('Day Thirtyone', 'd31', 'group:caleb,henry', { lastSale: '2026-11-08' }),
  row('Ros Quiet', 'rq', 'group:caleb,henry'),
  row('New Joiner', 'j30', 'group:don', { since: '2026-11-09' }),
  row('Old Joiner', 'j31', 'group:don', { since: '2026-11-08' }),
  row('Qc Seller', 'q1', 'group:josh', { lastSale: '2026-12-08' }),
  row("D'Angelo Simmons", 'dlo', 'group:caleb,henry', { kind: 'manager' }),
  row('Josh Bingham', null, 'group:josh', { kind: 'rep', human: 'josh bingham' }),
  row('Josh Bingham', 'josh', 'group:josh', { kind: 'manager', human: 'josh bingham' }),
  row('Harsajan Gill', 'hg', 'all', { kind: 'manager' }),
  row('Hidden Seller', 'hid', 'hidden', { lastSale: '2026-12-08' }),
] };
const mem = (id, roles = ['Member']) => ({ id, isBot: false, roleNames: roles, outranksBot: false });
const plan = (members, r = boardRoster) => planBoardRoles(members, r, TODAY, GROUPS, EXTRA);

test('board roles: each person gets only their own group\'s role; a hidden branch and strangers get none', () => {
  assert.deepEqual(plan([mem('r1'), mem('q1'), mem('j30'), mem('hid'), mem('stranger', ['Member', 'Board ROS'])]), [
    { id: 'r1', role: 'Board ROS', action: 'add' },
    { id: 'q1', role: 'Board QC', action: 'add' },
    { id: 'j30', role: 'Board TDA', action: 'add' },
    { id: 'stranger', role: 'Board ROS', action: 'remove' },
  ]);
  assert.deepEqual(plan([mem('q1', ['Member', 'Board ROS'])]), [{ id: 'q1', role: 'Board QC', action: 'add' }, { id: 'q1', role: 'Board ROS', action: 'remove' }], 'QC never holds ROS');
  assert.deepEqual(plan([mem('r1', ['Member', 'Board ROS'])]), [], 'already has it');
});

test('board roles: DLO holds Board QC from the extra ids setting and keeps Board ROS', () => {
  assert.deepEqual(plan([mem('dlo', ['Member', 'Manager'])]), [{ id: 'dlo', role: 'Board QC', action: 'add' }, { id: 'dlo', role: 'Board ROS', action: 'add' }]);
  assert.deepEqual(planBoardRoles([mem('dlo', ['Member', 'Manager', 'Board QC'])], boardRoster, TODAY, GROUPS, new Map()), [
    { id: 'dlo', role: 'Board QC', action: 'remove' }, { id: 'dlo', role: 'Board ROS', action: 'add' },
  ], 'without the setting he is ROS only');
});

test('board roles: a sale or a start in the last 30 ET days counts, day 30 in, day 31 out', () => {
  assert.deepEqual(plan([mem('d30'), mem('d31', ['Member', 'Board ROS']), mem('rq', ['Member', 'Board ROS']), mem('j30'), mem('j31')]), [
    { id: 'd30', role: 'Board ROS', action: 'add' },
    { id: 'd31', role: 'Board ROS', action: 'remove' },
    { id: 'rq', role: 'Board ROS', action: 'remove' },
    { id: 'j30', role: 'Board TDA', action: 'add' },
  ]);
});

test('board roles: managers get their group\'s role with no recent sale; "all" people join ROS; Owner, Pulse and bots untouched', () => {
  assert.deepEqual(plan([mem('josh', ['Member', 'Manager']), mem('hg', ['Member', 'Manager'])]), [
    { id: 'josh', role: 'Board QC', action: 'add' }, { id: 'hg', role: 'Board ROS', action: 'add' },
  ]);
  const members = ['Owner', 'Pulse', 'Bot'].map((r) => mem('rq', ['Member', r, 'Board ROS']));
  members.push({ ...mem('r1'), isBot: true }, { ...mem('r1'), outranksBot: true });
  assert.deepEqual(plan(members), []);
});

test('board roles: a failed read or an OS without lastSale changes nothing', () => {
  const holders = [mem('rq', ['Member', 'Board ROS'])];
  assert.equal(plan(holders, { ok: false, message: 'HTTP 500' }), null);
  assert.equal(plan(holders, { ok: true, active: [] }), null);
  assert.equal(plan(holders, { ok: true, active: [{ name: 'Old OS', kind: 'rep', discordUserId: 'rq', board: 'all' }] }), null);
});

test('board roles: flag off does nothing at all; missing roles log one line; a failed read changes nothing', async () => {
  const touched = [];
  const guild = { name: 'FS', roles: { cache: { find: () => { touched.push('roles'); return null; } } }, members: { fetch: async () => { touched.push('members'); return new Map(); } } };
  assert.equal(await syncBoardRoles(guild, { env: ENV }), null);
  assert.deepEqual(touched, []);
  const logs = [];
  assert.equal(await syncBoardRoles(guild, { env: { ...ENV, BOARD_GROUPS_LIVE: '1' }, log: (l) => logs.push(l) }), null);
  assert.deepEqual(touched, ['roles', 'roles', 'roles']);
  assert.equal(logs.length, 1);
  // Roles exist, the OS read fails: no member is touched.
  const calls = [];
  const live = { name: 'FS', roles: { cache: { find: (f) => [{ name: 'Board QC' }, { name: 'Board ROS' }, { name: 'Board TDA' }].find(f) } },
    members: { me: { roles: { highest: { position: 9 } } }, fetch: async () => new Map([['rq', { id: 'rq', user: { username: 'rq', bot: false }, displayName: 'rq', roles: { cache: new Map([['x', { name: 'Board ROS' }]]), highest: { position: 1 }, add: async () => calls.push('add'), remove: async () => calls.push('remove') } }]]) } };
  const failing = async () => ({ ok: false, status: 500, json: async () => ({}), text: async () => '' });
  assert.equal(await syncBoardRoles(live, { env: { ...ENV, BOARD_GROUPS_LIVE: '1' }, log: () => {}, fetchImpl: failing }), null);
  assert.deepEqual(calls, []);
});

test('board groups: bad JSON or bad entries mean no groups', () => {
  assert.deepEqual(boardGroups({ BOARD_GROUPS: '{oops' }), []);
  assert.deepEqual(boardGroups({ BOARD_GROUPS: '[1]' }), []);
  assert.deepEqual(boardGroups({ BOARD_GROUPS: JSON.stringify({ X: { role: 'Board X' } }) }), []);
  assert.equal(boardExtraIds({ BOARD_ROLE_EXTRA_IDS: 'nope' }).size, 0);
});

test('board roles: reuse the member list the access pass already loaded (no second fetch, Discord rate limit 12/10)', async () => {
  let fetched = 0;
  const cache = new Map([['a', { id: 'a', user: { username: 'a', bot: false }, displayName: 'a', roles: { cache: new Map(), highest: { position: 1 } } }]]);
  const guild = { name: 'FS', memberCount: 1, roles: { cache: { find: () => ({ name: 'Board ROS' }) } },
    members: { cache, me: { roles: { highest: { position: 9 } } }, fetch: async () => { fetched++; return new Map(); } } };
  await syncBoardRoles(guild, { env: { ...ENV, BOARD_GROUPS_LIVE: '1' }, log: () => {}, fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }) }).catch(() => {});
  assert.equal(fetched, 0);
});
