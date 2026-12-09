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

// ---------- Selling role (Danny 2026-12-09) ----------
const { planSellingRole, syncSellingRole } = require('./access-sync');
const TODAY = '2026-12-09';
const sellRoster = { ok: true, active: [
  { name: 'Recent Rep', kind: 'rep', discordUserId: 'r1', lastSale: '2026-12-07', since: '2026-01-05' },
  { name: 'Day Thirty', kind: 'rep', discordUserId: 'd30', lastSale: '2026-11-09', since: '2026-01-05' },
  { name: 'Day Thirtyone', kind: 'rep', discordUserId: 'd31', lastSale: '2026-11-08', since: '2026-01-05' },
  { name: 'Never Sold', kind: 'rep', discordUserId: 'n0', lastSale: null, since: '2026-01-05' },
  { name: 'Big Manager', kind: 'manager', discordUserId: 'mg', lastSale: '2026-12-08', since: '2026-01-05' },
  { name: 'New Joiner', human: 'new joiner', kind: 'rep', discordUserId: 'j30', lastSale: null, since: '2026-11-09' },
  { name: 'Old Joiner', human: 'old joiner', kind: 'rep', discordUserId: 'j31', lastSale: null, since: '2026-11-08' },
  { name: 'Two Records', human: 'two records', kind: 'rep', discordUserId: null, lastSale: null, since: '2026-12-01' },
  { name: 'Two Records', human: 'two records', kind: 'manager', discordUserId: 'tr', lastSale: null, since: '2025-06-01' },
] };
const mem = (id, roles = ['Member'], hasSelling = false) => ({ id, isBot: false, roleNames: roles, outranksBot: false, hasSelling });

test('selling: a sale in the last 30 ET days gets it, day 30 in, day 31 out, no sale loses it', () => {
  const plan = planSellingRole([mem('r1'), mem('d30'), mem('d31', ['Member', 'Selling'], true), mem('n0', ['Member', 'Selling'], true), mem('stranger', ['Member', 'Selling'], true)], sellRoster, TODAY);
  assert.deepEqual(plan, [{ id: 'r1', action: 'add' }, { id: 'd30', action: 'add' }, { id: 'd31', action: 'remove' }, { id: 'n0', action: 'remove' }, { id: 'stranger', action: 'remove' }]);
  assert.deepEqual(planSellingRole([mem('r1', ['Member', 'Selling'], true)], sellRoster, TODAY), [], 'already has it');
});

test('selling: Owner, Manager, Pulse and Bot holders and bots are never touched', () => {
  const members = ['Owner', 'Manager', 'Pulse', 'Bot'].map((r) => mem('n0', ['Member', r, 'Selling'], true));
  members.push(mem('mg', ['Manager']), { ...mem('d31', [], true), isBot: true }, { ...mem('d31', [], true), outranksBot: true });
  assert.deepEqual(planSellingRole(members, sellRoster, TODAY), []);
});

test('selling: joined in the last 30 ET days also gets it (day 30 in, day 31 out), from the earliest record', () => {
  const plan = planSellingRole([mem('j30'), mem('j31', ['Member', 'Selling'], true), mem('tr', ['Member', 'Selling'], true)], sellRoster, TODAY);
  assert.deepEqual(plan, [{ id: 'j30', action: 'add' }, { id: 'j31', action: 'remove' }, { id: 'tr', action: 'remove' }]);
});

test('selling: a failed read or an OS without lastSale changes nothing', () => {
  const holders = [mem('n0', ['Member', 'Selling'], true)];
  assert.equal(planSellingRole(holders, { ok: false, message: 'HTTP 500' }, TODAY), null);
  assert.equal(planSellingRole(holders, { ok: true, active: [] }, TODAY), null);
  assert.equal(planSellingRole(holders, { ok: true, active: [{ name: 'Old OS', kind: 'rep', discordUserId: 'n0' }] }, TODAY), null);
});

test('selling: flag off does nothing at all; a missing role logs one line and does nothing', async () => {
  const touched = [];
  const guild = { name: 'FS', roles: { cache: { find: () => { touched.push('roles'); return null; } } }, members: { fetch: async () => { touched.push('members'); return new Map(); } } };
  assert.equal(await syncSellingRole(guild, { env: {} }), null);
  assert.deepEqual(touched, []);
  const logs = [];
  assert.equal(await syncSellingRole(guild, { env: { SELLING_ROLE_SYNC: '1' }, log: (l) => logs.push(l) }), null);
  assert.deepEqual(touched, ['roles']);
  assert.equal(logs.length, 1);
});
