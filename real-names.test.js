const test = require('node:test');
const assert = require('node:assert');
const { tidy } = require('./real-names');

test('names: every word starts with a capital, the rest stays as typed (Danny 12/10)', () => {
  assert.equal(tidy('Andrew moody'), 'Andrew Moody');
  assert.equal(tidy('maxim mcinnis'), 'Maxim McInnis');
  assert.equal(tidy('Gabe Mcmurray'), 'Gabe McMurray');
  assert.equal(tidy("d'angelo simmons"), "D'Angelo Simmons");
  assert.equal(tidy('Kameron Yost — Selling Profile'), 'Kameron Yost');
  assert.equal(tidy('Ben McInnis'), 'Ben McInnis');
  assert.equal(tidy('jafet ascencion-martinez'), 'Jafet Ascencion-Martinez');
});
