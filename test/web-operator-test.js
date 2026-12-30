#!/usr/bin/env node
'use strict';
// ECHOCAT Web: ?op=CALL picks the operator, and the page's own text (CW and
// PSK macros, re-spots) goes out under them. Rule: lib/web-operator.js.
// Run: node test/web-operator-test.js
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const W = require('../lib/web-operator');
const R = (f) => readSrc(path.join(__dirname, '..', f)).replace(/\r\n/g, '\n');
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
const ctx = { active: 'KD9WI', profiles: ['KD9WI', 'W9XYZ', 'LZ3AW/P'], stationCall: 'KD9WI' };

test('fromQuery: any case, slash calls, beside other parameters', () => {
  assert.strictEqual(W.fromQuery('?op=w9xyz'), 'W9XYZ');
  assert.strictEqual(W.fromQuery('?x=1&op=LZ3AW/P'), 'LZ3AW/P');
  assert.strictEqual(W.fromQuery('?op=lz3aw%2Fp'), 'LZ3AW/P');
});
test('fromQuery: none or not a callsign = nobody asked', () => {
  for (const q of ['', undefined, '?view=map', '?op=', '?op=ab', '?op=<img src=x>', '?op=ABCDEFGHIJKLM']) assert.strictEqual(W.fromQuery(q), '', String(q));
});
test('resolve: another operator, the active one, nobody', () => {
  assert.deepStrictEqual(W.resolve('w9xyz', ctx), { call: 'W9XYZ' });
  assert.deepStrictEqual(W.resolve('KD9WI', ctx), { call: '' });
  assert.deepStrictEqual(W.resolve('', ctx), { call: '' });
});
test('resolve: an unknown operator is an error naming who is logged for and the fix', () => {
  const r = W.resolve('N0CALL', ctx);
  assert.strictEqual(r.call, '');
  assert.ok(/N0CALL/.test(r.error) && /logged for KD9WI/.test(r.error) && /Add operator/.test(r.error), r.error);
});
test('resolve: a desktop with no operator profiles', () => {
  const none = { active: '', profiles: [], stationCall: 'KD9WI' };
  assert.deepStrictEqual(W.resolve('KD9WI', none), { call: '' });
  assert.ok(W.resolve('W9XYZ', none).error);
});
test('resolve: the desktop switched away from the asked operator, so they are named, not assumed', () => {
  assert.deepStrictEqual(W.resolve('KD9WI', Object.assign({}, ctx, { active: 'W9XYZ' })), { call: 'KD9WI' });
});
test('fillMyCall: both spellings; untouched when nobody is chosen', () => {
  assert.strictEqual(W.fillMyCall('CQ DE {MYCALL} {mycallsign} K', 'w9xyz'), 'CQ DE W9XYZ W9XYZ K');
  assert.strictEqual(W.fillMyCall('CQ DE {MYCALL} K', ''), 'CQ DE {MYCALL} K');
});
test('the page: inlined, applied on every operators message, a hand choice wins', () => {
  const js = R('renderer/remote.js');
  assert.ok(/<!-- web-operator-js -->/.test(R('renderer/remote.html')));
  assert.ok(/\['web-operator-js', 'web-operator\.js'\]/.test(R('lib/remote-server.js')));
  assert.ok(/applyUrlOperator\(\);\n\s*renderLogAsChoosers\(\);/.test(js));
  assert.ok(/logAsFromUrl = ''; \/\/ chosen by hand/.test(js));
});
test('desktop-sent modes keep the station call: JTTY and FT8 never take the page\'s choice', () => {
  const js = R('renderer/remote.js');
  assert.ok(/return JttyMacros\.substitute\(t, \{\n\s*myCall: myCallsign \|\| '',/.test(js));
  assert.ok(/const action = ft8InferReplyStep\(decode, myCallsign\);/.test(js));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
