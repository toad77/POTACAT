#!/usr/bin/env node
'use strict';
// lib/cw-clip.js: the WAV that Save Clip writes, and the text inside it.
// Run: node test/cw-clip-test.js
const assert = require('assert');
const { CwClip } = require('../lib/cw-clip');

// Walk the RIFF chunks of a file.
function chunks(bytes) {
  const b = Buffer.from(bytes);
  assert.strictEqual(b.toString('latin1', 0, 4) + b.toString('latin1', 8, 12), 'RIFFWAVE');
  assert.strictEqual(b.readUInt32LE(4), b.length - 8);
  const out = {};
  for (let at = 12; at < b.length;) {
    const len = b.readUInt32LE(at + 4);
    out[b.toString('latin1', at, at + 4)] = b.subarray(at + 8, at + 8 + len);
    at += 8 + len + (len % 2);
  }
  return out;
}
const second = (v) => new Float32Array(100).fill(v);

for (const heading of ['odd', 'even']) {
  const c = new CwClip({ sampleRate: 100, maxSecs: 60 });
  c.push(second(0.5)); c.addText('C'); c.addText('Q');
  for (let i = 0; i < 11; i++) c.push(second(0));
  c.addText('DE'); c.push(second(2)); // over full scale
  const w = chunks(c.toWav(heading));
  assert.strictEqual(w['fmt '].readUInt32LE(4), 100);
  assert.strictEqual(w.data.length, 1300 * 2);
  assert.strictEqual(w.data.readInt16LE(0), 16384);
  assert.strictEqual(w.data.readInt16LE(w.data.length - 2), 32767, 'clipped, not wrapped');
  assert.strictEqual(w.LIST.toString('latin1', 0, 8), 'INFOICMT');
  const n = w.LIST.readUInt32LE(8);
  assert.strictEqual(w.LIST.toString('utf8', 12, 12 + n), heading + '\n0:00 CQ\n0:10 DE\0');
}

// Only the last maxSecs stay, and the text moves with the sound.
const long = new CwClip({ sampleRate: 100, maxSecs: 20 });
long.addText('OLD');
for (let i = 0; i < 50; i++) { long.push(second(i / 100)); if (i === 44) long.addText('NEW'); }
assert.strictEqual(long.seconds, 20);
assert.deepStrictEqual(long.lines(), ['0:10 NEW']);
assert.strictEqual(chunks(long.toWav('x')).data.readInt16LE(0), Math.round(0.3 * 32767));

// Nothing heard yet is still a valid file.
assert.strictEqual(chunks(new CwClip().toWav('x')).data.length, 0);
console.log('cw-clip: ok');
