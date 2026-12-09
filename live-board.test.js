const test = require('node:test');
const assert = require('node:assert/strict');
const { replaceLiveBoard, isLiveBoard } = require('./live-board');

const BOT = 'pulse';
const board = (id, author = BOT, title = '🏆 All Markets · Today') => {
  const m = { id, author: { id: author }, embeds: [{ title }], deleted: false };
  m.delete = async () => { m.deleted = true; };
  return m;
};
const fakeChannel = (messages) => ({ id: 'crew1', messages: { fetch: async (id) => { const m = messages.find((x) => x.id === id); if (!m) throw new Error('Unknown Message'); return m; } } });
const memStore = (ids = {}) => ({ ids, load() { return { ...this.ids }; }, save(v) { this.ids = v; } });

test('live board: the new board deletes Pulse\'s previous one in that chat and is remembered', async () => {
  const old = board('m1'), fresh = board('m2');
  const store = memStore({ crew1: 'm1', other: 'x9' });
  assert.equal(await replaceLiveBoard(fakeChannel([old, fresh]), fresh, BOT, store), true);
  assert.equal(old.deleted, true);
  assert.deepEqual(store.ids, { crew1: 'm2', other: 'x9' });
});

test('live board: an old board already gone, or a failed delete, still keeps the new one', async () => {
  const fresh = board('m2');
  const store = memStore({ crew1: 'gone' });
  assert.equal(await replaceLiveBoard(fakeChannel([fresh]), fresh, BOT, store), false);
  assert.deepEqual(store.ids, { crew1: 'm2' });
  const locked = board('m3'); locked.delete = async () => { throw new Error('Missing Permissions'); };
  const next = board('m4');
  const s2 = memStore({ crew1: 'm3' });
  assert.equal(await replaceLiveBoard(fakeChannel([locked, next]), next, BOT, s2), false);
  assert.deepEqual(s2.ids, { crew1: 'm4' });
});

test('live board: never deletes a person\'s message, a deal confirmation or another board', async () => {
  for (const notBoard of [board('m1', 'rep'), board('m1', BOT, 'Logged 1 Gig'), board('m1', BOT, '🏆 Slidell · Today'), board('m1', BOT, '🏆 All Markets · This Week')]) {
    const fresh = board('m2');
    await replaceLiveBoard(fakeChannel([notBoard, fresh]), fresh, BOT, memStore({ crew1: 'm1' }));
    assert.equal(notBoard.deleted, false, JSON.stringify(notBoard.embeds));
  }
  const store = memStore({ crew1: 'm1' });
  assert.equal(await replaceLiveBoard(fakeChannel([]), board('w1', BOT, '🏆 All Markets · This Week'), BOT, store), false);
  assert.deepEqual(store.ids, { crew1: 'm1' }, 'a weekly board is not the live board and is not remembered');
  assert.equal(isLiveBoard(null, BOT), false);
});
