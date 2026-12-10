const test = require('node:test');
const assert = require('node:assert/strict');
const { replaceLiveBoard, isLiveBoard, boardFile } = require('./live-board');

const BOT = 'pulse';
const pic = (id, name, author = BOT) => {
  const m = { id, author: { id: author }, embeds: [], attachments: new Map([['a', { name }]]), deleted: false };
  m.delete = async () => { m.deleted = true; };
  return m;
};
const oldText = (id) => { const m = { id, author: { id: BOT }, embeds: [{ title: '🏆 All Markets · Today' }], deleted: false }; m.delete = async () => { m.deleted = true; }; return m; };
const fakeChannel = (messages) => ({ id: 'crew1', messages: { fetch: async (id) => { const m = messages.find((x) => x.id === id); if (!m) throw new Error('Unknown Message'); return m; } } });
const memStore = (ids = {}) => ({ ids, load() { return { ...this.ids }; }, save(v) { this.ids = v; } });

test('live board: file names by kind', () => {
  assert.equal(boardFile('daily', 'master'), 'sales-daily-all.png');
  assert.equal(boardFile('weekly', 'market'), 'sales-weekly-crew.png');
});

test('live board: a new board deletes Pulse\'s previous one of the same kind in that chat and is remembered', async () => {
  const old = pic('m1', 'sales-daily-crew.png'), fresh = pic('m2', 'sales-daily-crew.png');
  const store = memStore({ 'crew1:sales-daily-crew.png': 'm1', other: 'x9' });
  assert.equal(await replaceLiveBoard(fakeChannel([old, fresh]), fresh, BOT, store), true);
  assert.equal(old.deleted, true);
  assert.deepEqual(store.ids, { 'crew1:sales-daily-crew.png': 'm2', other: 'x9' });
});

test('live board: never deletes another kind of board, a person\'s message or a missing one', async () => {
  const person = pic('m1', 'sales-daily-crew.png', 'rep'), next = pic('m2', 'sales-daily-crew.png');
  await replaceLiveBoard(fakeChannel([person, next]), next, BOT, memStore({ 'crew1:sales-daily-crew.png': 'm1' }));
  assert.equal(person.deleted, false, 'a person\'s message under a stored id is never deleted');
  for (const other of [pic('m1', 'sales-weekly-crew.png'), pic('m1', 'sales-daily-all.png'), pic('m1', 'card.png')]) {
    const fresh = pic('m2', 'sales-daily-crew.png');
    await replaceLiveBoard(fakeChannel([other, fresh]), fresh, BOT, memStore({ 'crew1:sales-weekly-crew.png': 'm1' }));
    assert.equal(other.deleted, false, JSON.stringify([...other.attachments.values()]));
  }
  const fresh = pic('m2', 'sales-daily-crew.png');
  const store = memStore({ 'crew1:sales-daily-crew.png': 'gone' });
  assert.equal(await replaceLiveBoard(fakeChannel([fresh]), fresh, BOT, store), false);
  assert.equal(store.ids['crew1:sales-daily-crew.png'], 'm2');
  assert.equal(isLiveBoard(null, BOT), false);
});

test('live board: the first master today picture clears the last 12/9 text board saved under the plain chat id', async () => {
  const old = oldText('m1'), fresh = pic('m2', 'sales-daily-all.png');
  const store = memStore({ crew1: 'm1' });
  assert.equal(await replaceLiveBoard(fakeChannel([old, fresh]), fresh, BOT, store), true);
  assert.equal(old.deleted, true);
  assert.deepEqual(store.ids, { 'crew1:sales-daily-all.png': 'm2' });
});

test('live board: a text card (the picture failed) is saved under its kind, and the next picture deletes it', async () => {
  const text = { id: 't1', author: { id: BOT }, embeds: [{ title: 'Clayton, sales today' }], deleted: false };
  text.delete = async () => { text.deleted = true; };
  const store = memStore({});
  await replaceLiveBoard(fakeChannel([text]), text, BOT, store, 'sales-daily-crew.png');
  assert.deepEqual(store.ids, { 'crew1:sales-daily-crew.png': 't1' });
  const fresh = pic('m2', 'sales-daily-crew.png');
  assert.equal(await replaceLiveBoard(fakeChannel([text, fresh]), fresh, BOT, store), true);
  assert.equal(text.deleted, true);
});
