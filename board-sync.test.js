const test = require('node:test');
const assert = require('node:assert/strict');
const { planBoardSync, formatBoardSync, uniqueMarketId, crewTopic } = require('./board-sync');

test('crew chat topic, word for word (Danny 12/11)', () => {
  assert.equal(crewTopic({ city: 'Clayton', state: 'NC', isp: 'T-Fiber' }, true),
    'Clayton, NC. Log a deal: post the speed, like 1g or 2g, with a screenshot from your T-Mobile order dashboard showing the TMO ID.');
  assert.equal(crewTopic({ city: 'Dayton', state: 'OH', isp: 'Kinetic' }, false), 'Dayton, OH. Log a deal: post the speed, like 1g or 2x 1g.');
  assert.equal(crewTopic({ marketName: 'Greensboro' }, true),
    'Log a deal: post the speed, like 1g or 2g, with a screenshot from your T-Mobile order dashboard showing the TMO ID.');
  assert.equal(crewTopic(null, false), 'Log a deal: post the speed, like 1g or 2x 1g.');
});

const market = (marketId, marketName, extra = {}) => ({ marketId, marketName, blitzId: null, chat: marketId, ...extra });

test('a card renamed on the board renames the chat it is tied to by id', () => {
  const plan = planBoardSync({
    cards: [{ id: 'c1', name: 'Clayton 02', members: ['r1'] }],
    markets: [market('clayton-01', 'Clayton 01', { blitzId: 'c1', chat: '🔥clayton-01' })],
    chatMembers: { 'clayton-01': ['r1'] },
  });
  assert.deepEqual(plan.renames, [{ marketId: 'clayton-01', chat: '🔥clayton-01', from: 'Clayton 01', to: 'Clayton 02', toChat: '🔥clayton-02' }]);
  assert.deepEqual([plan.creates, plan.removes, plan.adds], [[], [], []]);
});

test('a first exact name match links the card id and never renames; a name taken by another chat blocks the rename', () => {
  const linked = planBoardSync({ cards: [{ id: 'c1', name: 'pampa', members: [] }], markets: [market('pampa', 'Pampa')] });
  assert.deepEqual(linked.links, [{ marketId: 'pampa', blitzId: 'c1' }]);
  assert.deepEqual(linked.renames, []);
  const blocked = planBoardSync({ cards: [{ id: 'c1', name: 'Pampa' }], markets: [market('x', 'Old', { blitzId: 'c1' }), market('pampa', 'Pampa')] });
  assert.equal(blocked.renames[0].blocked, true);
});

test('a card with no chat gets a new one, and everyone on it is added there', () => {
  const plan = planBoardSync({ cards: [{ id: 'c9', name: 'Lexington SC', members: ['r1', 'm1'] }], markets: [market('pampa', 'Pampa')], managerIds: new Set(['m1']) });
  assert.deepEqual(plan.creates, [{ cardId: 'c9', name: 'Lexington SC', marketId: null, chat: 'lexington-sc' }]);
  assert.deepEqual(plan.adds.map((a) => [a.userId, a.chat, a.manager]).sort(), [['m1', 'lexington-sc', true], ['r1', 'lexington-sc', false]]);
});

test('a market whose chat was deleted is reopened under the same market, not a new one', () => {
  const plan = planBoardSync({ cards: [{ id: 'c1', name: 'Asheboro' }], markets: [market('asheboro', 'Asheboro', { chat: null })] });
  assert.deepEqual(plan.creates, [{ cardId: 'c1', name: 'Asheboro', marketId: 'asheboro', chat: 'asheboro' }]);
});

test('trim: Caleb (a manager not on the card) leaves Don\'s Carolinas chat; Don stays', () => {
  const plan = planBoardSync({
    cards: [{ id: 'don', name: 'Carolinas', members: ['don', 'r1'] }],
    markets: [market('carolinas', 'Carolinas', { blitzId: 'don' })],
    chatMembers: { carolinas: ['don', 'r1', 'caleb'] },
    managerIds: new Set(['don', 'caleb']),
  });
  assert.deepEqual(plan.removes, [{ marketId: 'carolinas', chat: 'carolinas', userId: 'caleb' }]);
  assert.deepEqual(plan.adds, []);
});

test('never removes Owner, Administrator or the bot, and never someone the OS cannot see', () => {
  const plan = planBoardSync({
    cards: [{ id: 'c1', name: 'Pampa', members: ['r1', 'owner'] }],
    markets: [market('pampa', 'Pampa', { blitzId: 'c1' })],
    chatMembers: { pampa: ['r1', 'owner', 'admin', 'bot', 'unlinked', 'gone'] },
    exemptIds: new Set(['owner', 'admin', 'bot']),
    linkedIds: new Set(['r1', 'owner', 'admin', 'bot', 'gone']),
  });
  assert.deepEqual(plan.removes.map((r) => r.userId), ['gone']);
  assert.deepEqual(plan.adds, []); // the Owner on a card is not seated either
});

test('a manager on two cards keeps both chats and gets the one they are missing', () => {
  const markets = [market('a', 'A', { blitzId: 'ca' }), market('b', 'B', { blitzId: 'cb' })];
  const cards = [{ id: 'ca', name: 'A', members: ['m1'] }, { id: 'cb', name: 'B', members: ['m1'] }];
  const both = planBoardSync({ cards, markets, chatMembers: { a: ['m1'], b: ['m1'] }, managerIds: new Set(['m1']) });
  assert.deepEqual([both.removes, both.adds], [[], []]);
  const one = planBoardSync({ cards, markets, chatMembers: { a: ['m1'], b: [] }, managerIds: new Set(['m1']) });
  assert.deepEqual(one.adds.map((a) => [a.userId, a.marketId]), [['m1', 'b']]);
});

test('a rep moved to another card leaves the old chat and joins the new one', () => {
  const plan = planBoardSync({
    cards: [{ id: 'ca', name: 'A', members: [] }, { id: 'cb', name: 'B', members: ['r1'] }],
    markets: [market('a', 'A', { blitzId: 'ca' }), market('b', 'B', { blitzId: 'cb' })],
    chatMembers: { a: ['r1'], b: [] },
  });
  assert.deepEqual(plan.removes.map((r) => [r.userId, r.marketId]), [['r1', 'a']]);
  assert.deepEqual(plan.adds.map((a) => [a.userId, a.marketId, a.manager]), [['r1', 'b', false]]);
});

test('no blitzes field (old OS) = empty plan', () => {
  const plan = planBoardSync({ cards: undefined, markets: [market('a', 'A')], chatMembers: { a: ['x'] } });
  assert.deepEqual(plan, { renames: [], creates: [], removes: [], adds: [], links: [], carriers: [] });
  assert.equal(formatBoardSync(plan), '');
});

test('a chat with no active card is untouched, and never claimed by name when another active card owns it', () => {
  const plan = planBoardSync({
    cards: [{ id: 'c1', name: 'Pampa', members: ['r1'] }, { id: 'c2', name: 'Hammond', members: [] }],
    markets: [market('pampa', 'Pampa', { blitzId: 'c1' }), market('old', 'Old Town'), market('hammond', 'Hammond', { blitzId: 'c1' })],
    chatMembers: { pampa: ['r1'], old: ['stranger'], hammond: [] },
  });
  assert.ok(!plan.removes.some((r) => r.marketId === 'old'));
  assert.deepEqual(plan.creates.map((c) => c.name), ['Hammond']); // the hammond market is tied to card c1, so Hammond gets its own
});

test('preview and live text: plain lines, real names, grouped per chat', () => {
  const plan = {
    renames: [{ chat: 'clayton-01', toChat: 'clayton-02' }],
    creates: [{ chat: 'lexington-sc' }],
    removes: [{ chat: 'carolinas', userId: '1' }, { chat: 'carolinas', userId: '2' }],
    adds: [{ chat: 'lexington-sc', userId: '3' }],
  };
  const names = { 1: 'Caleb Head', 2: 'Jay Colon', 3: 'Ben Foran' };
  const lines = ['Rename: #clayton-01 to #clayton-02', 'New chat: #lexington-sc', 'Remove from #carolinas: Caleb Head, Jay Colon', 'Add to #lexington-sc: Ben Foran'];
  assert.equal(formatBoardSync(plan, { personName: (id) => names[id] }), ['Board sync preview (nothing changed yet)', ...lines].join('\n'));
  assert.equal(formatBoardSync(plan, { personName: (id) => names[id], preview: false }), ['Board sync', ...lines].join('\n'));
});

test('new market ids never reuse a taken id', () => {
  assert.equal(uniqueMarketId('Clayton', new Set(['clayton', 'clayton-2'])), 'clayton-3');
  assert.equal(uniqueMarketId('Lexington SC', new Set()), 'lexington-sc');
});

test('a card never claims a chat by its old market id: "Carolinas" card vs #baton-rouge (id carolinas) gets a new chat', () => {
  const plan = planBoardSync({
    cards: [{ id: 'don', name: 'Carolinas', members: ['kai'] }],
    markets: [market('carolinas', 'Baton Rouge', { chat: 'baton-rouge' })],
    chatMembers: { carolinas: ['br1', 'br2'] },
  });
  assert.deepEqual(plan.links, []);
  assert.deepEqual(plan.renames, []);
  assert.equal(plan.removes.length, 0, 'nobody leaves Baton Rouge');
  assert.deepEqual(plan.creates, [{ cardId: 'don', name: 'Carolinas', marketId: null, chat: 'carolinas' }]);
});

test('cardSeatText: what /market add says about the card', () => {
  const { cardSeatText } = require('./board-sync');
  assert.equal(cardSeatText(null), 'This chat has no blitz card, so nothing else changes.');
  assert.equal(cardSeatText({ ok: true, added: true, card: 'Jacksonville NC' }, 'Jacksonville NC'), 'Also put on the Jacksonville NC card, so the chat keeps them.');
  assert.equal(cardSeatText({ ok: true, already: true }, 'Clayton'), 'Already on the Clayton card.');
  assert.match(cardSeatText({ ok: true, added: false, reason: 'not linked to an active person' }, 'Clayton'), /^⚠ Could not put them on the Clayton card \(not linked to an active person\)\. Add them on fibersales\.co/);
  assert.match(cardSeatText({ ok: false, message: 'HTTP 500' }, 'Clayton'), /\(HTTP 500\)/);
});

test('proofGaps flags a T-Fiber chat whose deals never reached the app', () => {
  const { proofGaps } = require('./board-sync');
  const dayOf = (l) => l.date;
  const chats = [
    { name: 'Lexington', channelIds: ['1'], isp: null, cardIsp: 'T-Fiber' },
    { name: 'Cumming', channelIds: ['2'], isp: 'T-Fiber', cardIsp: 'T-Fiber' },
    { name: 'Ohio', channelIds: ['3'], isp: 'Kinetic', cardIsp: 'Kinetic' },
  ];
  const logs = [
    { channelId: '1', date: '2026-12-09' }, { channelId: '1', date: '2026-12-09' },
    { channelId: '2', date: '2026-12-09' }, { channelId: '2', date: '2026-12-09', tfiberProofStatus: 'ORDER_CREATED' },
    { channelId: '3', date: '2026-12-09' }, { channelId: '3', date: '2026-12-09' },
    { channelId: '1', date: '2026-12-08' },
  ];
  assert.deepEqual(proofGaps(logs, chats, '2026-12-09', dayOf), [{ chat: 'Lexington', deals: 2 }]);
  // One deal is not enough to flag; a removed deal does not count.
  assert.deepEqual(proofGaps([{ channelId: '1', date: '2026-12-09' }, { channelId: '1', date: '2026-12-09', removed: true }], chats, '2026-12-09', dayOf), []);
});

test('planBoardSync fills a missing carrier from the card and never overwrites one', () => {
  const { planBoardSync } = require('./board-sync');
  const plan = planBoardSync({
    cards: [{ id: 'a', name: 'Lexington', isp: 'T-Fiber', members: [] }, { id: 'b', name: 'Ohio', isp: 'T-Fiber', members: [] }],
    markets: [{ marketId: 'lexington', marketName: 'Lexington', isp: null, blitzId: 'a', chat: 'lexington' }, { marketId: 'ohio', marketName: 'Ohio', isp: 'Kinetic', blitzId: 'b', chat: 'ohio' }],
    chatMembers: {}, exemptIds: new Set(), managerIds: new Set(), linkedIds: new Set(),
  });
  assert.deepEqual(plan.carriers, [{ marketId: 'lexington', isp: 'T-Fiber' }]);
});
