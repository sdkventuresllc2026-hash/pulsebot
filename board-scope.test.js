const test = require('node:test');
const assert = require('node:assert/strict');
const { boardsById, scopeFor, chatScope } = require('./board-scope');

const boards = boardsById({ active: [
  { discordUserId: 'caleb', board: 'group:a,b,c' },
  { discordUserId: 'jayden', board: 'group:a,b,c' },
  { discordUserId: 'mark', board: 'group:don' },
  { discordUserId: 'manny', board: 'hidden' },
  { discordUserId: 'keegan', board: 'all' },
  { discordUserId: 'dual', board: 'all' }, { discordUserId: 'dual', board: 'group:don' }, // one human, two records
] });
const logs = [{ userId: 'caleb' }, { userId: 'jayden' }, { userId: 'mark' }, { userId: 'stranger' }];
const seen = (viewer, owner = false) => { const f = scopeFor(viewer, owner, boards); return (f ? logs.filter(f) : logs).map((l) => l.userId); };

test("Caleb's group sees only its own people", () => assert.deepEqual(seen('jayden'), ['caleb', 'jayden']));
test("Don's team sees only Don's team", () => assert.deepEqual(seen('mark'), ['mark']));
test('hidden and unknown viewers see nothing; owner and "all" see everything', () => {
  assert.deepEqual(seen('manny'), []);
  assert.deepEqual(seen('nobody'), []);
  assert.equal(seen('caleb', true).length, 4);
  assert.equal(seen('keegan').length, 4);
});
test('two records for one human: the stricter board wins', () => assert.deepEqual(seen('dual'), ['mark']));

// Danny 12/11: master in a crew chat shows that chat's org, whoever types it.
test("a crew chat's master shows the org most of its card is on, whoever types it", () => {
  const orgOf = (b) => (b === 'all' || b === 'group:a,b,c' ? 'ROS' : b); // "all" people sit on ROS's board
  const card = { members: ['caleb', 'jayden', 'keegan', 'mark'] };       // 3 ROS, 1 of Don's team
  const shown = [...logs, { userId: 'keegan' }, { userId: 'manny' }].filter(chatScope(card, boards, orgOf)).map((l) => l.userId);
  assert.deepEqual(shown, ['caleb', 'jayden', 'keegan']);
  assert.deepEqual(logs.filter(chatScope({ members: ['mark', 'caleb', 'dual'] }, boards, orgOf)).map((l) => l.userId), ['mark']);
});
test('a chat with no card, or no member Pulse knows, shows an empty master, never everyone', () => {
  assert.deepEqual(logs.filter(chatScope(null, boards)), []);
  assert.deepEqual(logs.filter(chatScope({ members: ['manny', 'stranger'] }, boards)), []);
});
