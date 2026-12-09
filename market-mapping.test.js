const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');

const {
  APPROVED_CHANNELS_PATH,
  addMarket,
  listMarkets,
  connectChannelToMarket,
  removeChannelFromMarket,
  marketForChannelId,
  inferMarketForLog,
  resolveMarket,
  ensureDefaultMarkets,
  deleteMarket,
  getMarketById,
  isApprovedDealChannel,
  ensureDealChannelRegistered,
  readApprovedChannelsData,
} = require('./deal-channels');
const { filterToday, filterByWeekId } = require('./stats');

function withChannelConfigFixture(fn) {
  const existed = fs.existsSync(APPROVED_CHANNELS_PATH);
  const original = existed ? fs.readFileSync(APPROVED_CHANNELS_PATH, 'utf8') : null;
  fs.writeFileSync(
    APPROVED_CHANNELS_PATH,
    JSON.stringify({ channels: [], disabledChannelIds: [], markets: [] }, null, 2),
    'utf8',
  );
  try {
    return fn();
  } finally {
    if (existed) fs.writeFileSync(APPROVED_CHANNELS_PATH, original, 'utf8');
    else fs.unlinkSync(APPROVED_CHANNELS_PATH);
  }
}

test('virginia market allows channel names like virginia without -deals suffix', () =>
  withChannelConfigFixture(() => {
    ensureDefaultMarkets('test');
    assert.equal(isApprovedDealChannel({ id: 'ch-va', name: '🛜virginia' }), true);
    assert.equal(isApprovedDealChannel({ id: 'ch-va2', name: 'virginia-deals' }), true);
    assert.equal(isApprovedDealChannel({ id: 'ch-x', name: 'random-chat' }), false);
  }));

test('ensureDealChannelRegistered persists greenville channel id', () =>
  withChannelConfigFixture(() => {
    ensureDefaultMarkets('test');
    const ch = { id: '999-greenville', name: '🛜greenville' };
    const reg = ensureDealChannelRegistered(ch, 'admin-1');
    assert.equal(reg.ok, true);
    assert.equal(reg.market.marketId, 'greenville');
    const data = readApprovedChannelsData();
    assert.ok(data.channels.some((c) => c.id === '999-greenville'));
    assert.ok(data.markets.find((m) => m.marketId === 'greenville')?.channelIds?.includes('999-greenville'));
    assert.equal(isApprovedDealChannel(ch), true);
  }));

test('channel to market mapping connect/remove works', () =>
  withChannelConfigFixture(() => {
    const created = addMarket({ marketName: 'New Haven CT', createdBy: 'admin-1' });
    assert.equal(created.market.marketId, 'new-haven-ct');
    assert.equal(listMarkets().length, 1);

    connectChannelToMarket({
      channel: { id: 'channel-1', name: 'new-haven-deals' },
      marketId: 'new-haven-ct',
      connectedBy: 'admin-1',
    });
    assert.equal(marketForChannelId('channel-1')?.marketName, 'New Haven CT');

    const removed = removeChannelFromMarket('channel-1');
    assert.equal(removed.removed, true);
    assert.equal(marketForChannelId('channel-1'), null);
  }));

test('infer market uses channel map before legacy log fields', () =>
  withChannelConfigFixture(() => {
    addMarket({ marketName: 'Mapped Market', marketId: 'mapped' });
    connectChannelToMarket({
      channel: { id: 'ch-mapped', name: 'mapped-deals' },
      marketId: 'mapped',
    });
    const inferred = inferMarketForLog({
      channelId: 'ch-mapped',
      marketId: 'west-virginia',
      marketName: 'West Virginia',
    });
    assert.equal(inferred.marketId, 'mapped');
    assert.equal(inferred.marketName, 'Mapped Market');
  }));

test('infer market from *-deals channel name when not mapped', () =>
  withChannelConfigFixture(() => {
    ensureDefaultMarkets('test');
    const inferred = inferMarketForLog({
      channelId: 'legacy-ch',
      channelName: 'virginia-deals',
      blitzName: 'virginia-deals',
    });
    assert.equal(inferred.marketId, 'virginia');
    assert.equal(inferred.marketName, 'Virginia');
  }));

test('infer market falls back from channel map and supports unassigned', () =>
  withChannelConfigFixture(() => {
    addMarket({ marketName: 'Kinetic Tulsa', createdBy: 'admin-1' });
    connectChannelToMarket({
      channel: { id: 'channel-kinetic', name: 'kinetic-tulsa' },
      marketId: 'kinetic-tulsa',
      connectedBy: 'admin-1',
    });

    const mapped = inferMarketForLog({ channelId: 'channel-kinetic' });
    assert.equal(mapped.marketId, 'kinetic-tulsa');
    assert.equal(mapped.marketName, 'Kinetic Tulsa');

    const unassigned = inferMarketForLog({ channelId: 'unknown-channel' });
    assert.equal(unassigned.marketId, null);
    assert.equal(unassigned.marketName, 'Unassigned');
  }));

test('resolveMarket matches id, display name, and bootstraps virginia-deals', () =>
  withChannelConfigFixture(() => {
    const boot = ensureDefaultMarkets('test');
    assert.ok(boot.some((m) => m.marketId === 'virginia') || getMarketById('virginia'));

    const byName = resolveMarket('Virginia');
    assert.equal(byName?.market.marketId, 'virginia');
    assert.ok(['id', 'name', 'fuzzy'].includes(byName.matchedBy));

    const byId = resolveMarket('virginia');
    assert.equal(byId.market.marketId, 'virginia');
  }));

test('deleteMarket removes registry entry', () =>
  withChannelConfigFixture(() => {
    addMarket({ marketName: 'Virginia', marketId: 'virginia' });
    assert.equal(listMarkets().length, 1);
    const { market } = deleteMarket('Virginia');
    assert.equal(market.marketId, 'virginia');
    assert.equal(listMarkets().length, 0);
  }));

test('daily and weekly market views can be derived from market tags', () => {
  const now = new Date();
  // Stamp the ET date, not the UTC one. filterToday() matches in America/New_York, so between
  // 8pm ET and midnight ET the UTC date is already tomorrow and this test failed on the clock
  // rather than on the code.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const logs = [
    { userId: 'u1', date: today, weekId: 9, marketId: 'new-haven-ct', marketName: 'New Haven CT' },
    { userId: 'u2', date: today, weekId: 9, marketId: 'new-haven-ct', marketName: 'New Haven CT' },
    { userId: 'u3', date: today, weekId: 9, marketId: 'west-virginia', marketName: 'West Virginia' },
    { userId: 'u4', date: today, weekId: 8, marketId: 'west-virginia', marketName: 'West Virginia' },
  ];

  const dailyInMarket = filterToday(logs, 'America/New_York').filter((l) => l.marketId === 'new-haven-ct');
  const weeklyInMarket = filterByWeekId(logs, 9).filter((l) => l.marketId === 'new-haven-ct');
  const masterWeekly = filterByWeekId(logs, 9);

  assert.equal(dailyInMarket.length, 2);
  assert.equal(weeklyInMarket.length, 2);
  assert.equal(masterWeekly.length, 3);
});

// Owner 2026-11-30: #jacksonville-nc (Dlo's crew) showed as "Michigan" on the All Markets board. The Michigan market still
// carries the old slug "jacksonville" and listed the chat too, and "jacksonville-nc" contains "jacksonville".
test('a chat listed under two markets, or matched by name, goes to the market named like the chat', () => {
  const existed = fs.existsSync(APPROVED_CHANNELS_PATH);
  const original = existed ? fs.readFileSync(APPROVED_CHANNELS_PATH, 'utf8') : null;
  fs.writeFileSync(APPROVED_CHANNELS_PATH, JSON.stringify({ channels: [], disabledChannelIds: [], markets: [
    { marketId: 'jacksonville', marketName: 'Michigan', channelIds: ['MI', 'JX'] },
    { marketId: 'jacksonville-nc', marketName: 'Jacksonville NC', channelIds: ['JX'] },
  ] }), 'utf8');
  try {
    const { marketForChannel, inferMarketFromChannelName } = require('./deal-channels');
    assert.equal(inferMarketForLog({ channelId: 'JX', channelName: 'jacksonville-nc' }).marketName, 'Jacksonville NC');
    assert.equal(marketForChannel({ id: 'JX', name: 'jacksonville-nc' }).marketName, 'Jacksonville NC');
    assert.equal(inferMarketFromChannelName('jacksonville-nc').marketName, 'Jacksonville NC');
    assert.equal(inferMarketForLog({ channelName: 'jacksonville-nc' }).marketName, 'Jacksonville NC');
    assert.equal(inferMarketForLog({ channelId: 'MI', channelName: 'michigan' }).marketName, 'Michigan');
    // Every deal message re-registers its chat by name. That used to file #jacksonville-nc back under Michigan
    // (undoing the 11/20 move). Now it lands on Jacksonville NC and leaves Michigan with only its own chat.
    ensureDealChannelRegistered({ id: 'JX', name: 'jacksonville-nc' }, 'test');
    assert.deepEqual(getMarketById('jacksonville').channelIds, ['MI']);
    assert.deepEqual(getMarketById('jacksonville-nc').channelIds, ['JX']);
  } finally {
    if (existed) fs.writeFileSync(APPROVED_CHANNELS_PATH, original, 'utf8');
    else fs.unlinkSync(APPROVED_CHANNELS_PATH);
  }
});

test('#jacksonville-nc renamed #jacksonville stays Jacksonville NC; Michigan gives up the old id once', () => {
  const existed = fs.existsSync(APPROVED_CHANNELS_PATH);
  const original = existed ? fs.readFileSync(APPROVED_CHANNELS_PATH, 'utf8') : null;
  fs.writeFileSync(APPROVED_CHANNELS_PATH, JSON.stringify({ channels: [], disabledChannelIds: [], markets: [
    { marketId: 'jacksonville', marketName: 'Michigan', channelIds: ['MI'], repUserIds: ['r1'] },
    { marketId: 'jacksonville-nc', marketName: 'Jacksonville', channelIds: ['JX'] },
  ] }), 'utf8');
  try {
    const { changeMarketId } = require('./deal-channels');
    // Before the id change: the chat is filed by its channel id, not by the name that equals Michigan's old id.
    ensureDealChannelRegistered({ id: 'JX', name: 'jacksonville' }, 'test');
    assert.deepEqual(getMarketById('jacksonville-nc').channelIds, ['JX']);
    assert.deepEqual(getMarketById('jacksonville').channelIds, ['MI']);
    assert.equal(changeMarketId('jacksonville', 'michigan', 'Wrong Name').ok, false);
    assert.equal(changeMarketId('jacksonville', 'jacksonville-nc', 'Michigan').ok, false);
    assert.equal(changeMarketId('jacksonville', 'michigan', 'Michigan').ok, true);
    assert.equal(getMarketById('jacksonville'), null);
    assert.deepEqual(getMarketById('michigan').repUserIds, ['r1']);
    assert.equal(inferMarketForLog({ channelId: 'MI', channelName: 'michigan' }).marketId, 'michigan');
    ensureDealChannelRegistered({ id: 'JX', name: 'jacksonville' }, 'test');
    assert.equal(inferMarketForLog({ channelId: 'JX', channelName: 'jacksonville' }).marketName, 'Jacksonville');
    assert.equal(resolveMarket('Jacksonville').market.marketId, 'jacksonville-nc');
    assert.equal(changeMarketId('jacksonville', 'michigan', 'Michigan').ok, false); // second run does nothing
  } finally {
    if (existed) fs.writeFileSync(APPROVED_CHANNELS_PATH, original, 'utf8');
    else fs.unlinkSync(APPROVED_CHANNELS_PATH);
  }
});
