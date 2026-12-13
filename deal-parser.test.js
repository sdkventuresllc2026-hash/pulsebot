const test = require('node:test');
const assert = require('node:assert/strict');
const { parseDealMessage, detectTextLogIntent, isQuickNaturalLog } = require('./deal-parser');

test('5 Gig variants', () => {
  for (const s of ['5g', '5G', '5 gb', '5gb', '5 gig', '5 gigs', '5gig', '5 gbps', '5000', '5000 mbps']) {
    const r = parseDealMessage(s);
    assert.equal(r.ok, true, s);
    assert.deepEqual(r.speeds, ['5gig'], s);
  }
  assert.deepEqual(parseDealMessage('1g 5g 2g').speeds, ['1gig', '5gig', '2gig']);
});

test('2 Gig variants', () => {
  for (const s of ['2g', '2G', '2 gb', '2GB', '2gb', '2 gig', '2 gigs', '2gig', '2 gbps', '2gbps', '2000', '2000 mbps', '2000mbps']) {
    const r = parseDealMessage(s);
    assert.equal(r.ok, true, s);
    assert.deepEqual(r.speeds, ['2gig'], s);
  }
});

test('1 Gig variants', () => {
  for (const s of ['1g', '1G', '1 gb', '1GB', '1gb', '1 gig', '1 gigs', '1gig', '1 gbps', '1gbps', '1000', '1000 mbps', '1000mbps']) {
    const r = parseDealMessage(s);
    assert.equal(r.ok, true, s);
    assert.deepEqual(r.speeds, ['1gig'], s);
  }
});

test('500 / 300 / 200 Mbps variants', () => {
  const five = ['500', '500m', '500M', '500 mb', '500MB', '500mb', '500 mbs', '500mbs', '500 mbps', '500mbps', '500 meg', '500 megs'];
  for (const s of five) {
    const r = parseDealMessage(s);
    assert.equal(r.ok, true, s);
    assert.deepEqual(r.speeds, ['500mb'], s);
  }
  const three = ['300', '300m', '300M', '300 mb', '300mb', '300 mbs', '300mbs', '300 mbps', '300 meg'];
  for (const s of three) {
    const r = parseDealMessage(s);
    assert.equal(r.ok, true, s);
    assert.deepEqual(r.speeds, ['300mb'], s);
  }
  const two = ['200', '200m', '200M', '200 mb', '200mb', '200 mbs', '200mbs', '200 mbps', '200 meg'];
  for (const s of two) {
    const r = parseDealMessage(s);
    assert.equal(r.ok, true, s);
    assert.deepEqual(r.speeds, ['200mb'], s);
  }
});

test('multiple deals', () => {
  assert.deepEqual(parseDealMessage('2 1g').speeds, ['1gig', '1gig']);
  assert.deepEqual(parseDealMessage('2x 1g').speeds, ['1gig', '1gig']);
  assert.deepEqual(parseDealMessage('2x 500').speeds, ['500mb', '500mb']);
  assert.deepEqual(parseDealMessage('1g 2g 500').speeds, ['1gig', '2gig', '500mb']);
  assert.deepEqual(parseDealMessage('3 500').speeds, ['500mb', '500mb', '500mb']);
  assert.deepEqual(parseDealMessage('1g 1g 2g').speeds, ['1gig', '1gig', '2gig']);
  assert.deepEqual(parseDealMessage('2 1g and 1 500').speeds, ['1gig', '1gig', '500mb']);
  assert.deepEqual(parseDealMessage('3x 1g, 1x 2g').speeds, ['1gig', '1gig', '1gig', '2gig']);
});

test('false positives', () => {
  for (const s of [
    '500 flyers',
    '200 doors',
    '300 houses',
    '1000 dollars',
    '2 people',
    '1 manager',
    'training at 1',
    'I need 500',
    'Can someone knock 200',
    'Sold one',
    '1 deal but no speed',
    'hello world',
    '',
    '   ',
  ]) {
    const r = parseDealMessage(s);
    assert.equal(r.ok, false, `expected fail: ${JSON.stringify(s)}`);
  }
});

test('comma and and separators', () => {
  const r = parseDealMessage('1g, 2g');
  assert.equal(r.ok, true);
  assert.deepEqual(r.speeds, ['1gig', '2gig']);
});

test('detectTextLogIntent flags full log phrases only', () => {
  assert.equal(detectTextLogIntent('log 1gig'), 'log');
  assert.equal(detectTextLogIntent('leaderboard'), null);
  assert.equal(detectTextLogIntent('lb'), null);
  assert.equal(detectTextLogIntent('1gig'), null);
});

test('isQuickNaturalLog allows multi-deal shorthand lines', () => {
  assert.equal(isQuickNaturalLog(parseDealMessage('1g')), true);
  assert.equal(isQuickNaturalLog(parseDealMessage('2x 1g')), true);
  assert.equal(isQuickNaturalLog(parseDealMessage('1g, 2g')), true);
  assert.equal(isQuickNaturalLog(parseDealMessage('1g 2g 500')), true);
});

test('uncertain stays strict', () => {
  assert.equal(parseDealMessage('1 g').ok, false);
  assert.equal(parseDealMessage('gig').ok, false);
  assert.equal(parseDealMessage('2x500').ok, false);
});

// ---------- missed deal reply and mixed speeds (Danny 2026-12-09) ----------
const { looksLikeDealAttempt, missedReplyDue, MISSED_REPLY } = require('./deal-parser');
test('missed deal: "1 gigg" with a screenshot gets the reply; chat never does', () => {
  assert.equal(parseDealMessage('1 gigg').ok, false);
  assert.equal(looksLikeDealAttempt('1 gigg', true), true);
  assert.equal(looksLikeDealAttempt('1 gigg', false), true, 'gig alone is speed-like');
  assert.equal(looksLikeDealAttempt('1gigg', false), true);
  assert.equal(looksLikeDealAttempt('that was gigantic', false), false);
  for (const chat of ['Re do it', 'atta kid', 'cc otw', 'who else is hungry']) assert.equal(looksLikeDealAttempt(chat, false), false, chat);
  assert.equal(looksLikeDealAttempt('i knocked 120 doors on maple street before lunch today', false), false, 'a long sentence is chat');
  assert.equal(looksLikeDealAttempt('Just sell them the 1GIG', false), false, 'coaching line (12/12)');
  assert.equal(looksLikeDealAttempt('https://tenor.com/view/good-job-gif-2504', false), false, 'a GIF link (12/12)');
  assert.equal(looksLikeDealAttempt('1 gig 300', false), true, 'three word try still gets help');
  assert.equal(looksLikeDealAttempt('here is my 1 gig sale', true), true, 'longer caption with a screenshot');
  assert.equal(MISSED_REPLY, "Didn't catch that. Post the speed like 1g with the screenshot.");
});

test('missed deal: "2g" with a screenshot logs normally, so no reply path', () => {
  assert.deepEqual(parseDealMessage('2g'), { ok: true, speeds: ['2gig'] });
});

test('missed deal: one reply per person per 10 minutes', () => {
  const seen = new Map();
  assert.equal(missedReplyDue(seen, 'a', 0), true);
  assert.equal(missedReplyDue(seen, 'a', 9 * 60_000), false);
  assert.equal(missedReplyDue(seen, 'b', 9 * 60_000), true, 'per person');
  assert.equal(missedReplyDue(seen, 'a', 10 * 60_000), true);
});

test('mixed speeds in one message log as separate deals', () => {
  assert.deepEqual(parseDealMessage('1g and 500').speeds, ['1gig', '500mb']);
  assert.deepEqual(parseDealMessage('2g + 500').speeds, ['2gig', '500mb']);
  assert.deepEqual(parseDealMessage('1g & 500').speeds, ['1gig', '500mb']);
  assert.deepEqual(parseDealMessage('1g+500').speeds, ['1gig', '500mb']);
  assert.equal(parseDealMessage('1g + dinner').ok, false, 'every piece must still be a speed');
});
