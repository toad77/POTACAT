'use strict';
// lib/cw-decoder.js against synthesized CW: speeds, pitches, noise, silence.
const assert = require('assert');
const { CwDecoder, MORSE } = require('../lib/cw-decoder');

const RATE = 12000;
const CODE = Object.fromEntries(Object.entries(MORSE).map(([k, v]) => [v, k]));

// Deterministic noise, so a failure reproduces.
function rng(seed) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function synth(text, { wpm = 20, pitch = 600, noise = 0, level = 0.5, jitter = 0, seed = 1 } = {}) {
  const rand = rng(seed);
  const gauss = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
  const dot = 1.2 / wpm;
  const keys = [[false, 0.5]];
  const units = (n) => dot * n * (1 + jitter * (rand() * 2 - 1));
  for (const word of text.split(' ')) {
    for (const ch of word) {
      for (const el of CODE[ch]) keys.push([true, units(el === '-' ? 3 : 1)], [false, units(1)]);
      keys[keys.length - 1][1] = units(3);
    }
    keys[keys.length - 1][1] = units(7);
  }
  keys.push([false, 1]);
  const out = [];
  let env = 0;
  for (const [down, secs] of keys) {
    for (let i = 0; i < Math.round(secs * RATE); i++) {
      env += ((down ? 1 : 0) - env) * (1 / (RATE * 0.003)); // soft keying edges
      out.push(env * level * Math.sin(2 * Math.PI * pitch * out.length / RATE) + noise * gauss());
    }
  }
  return out;
}

function decode(samples, opts) {
  let text = '';
  const d = new CwDecoder({ sampleRate: RATE, onText: (t) => { text += t; }, ...opts });
  for (let i = 0; i < samples.length; i += 4096) d.push(samples.slice(i, i + 4096));
  return { text: text.trim(), decoder: d };
}

const MSG = 'CQ POTA DE K3SBP K3SBP K';
let failed = 0;
function check(name, fn) {
  try { fn(); console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

for (const wpm of [12, 18, 25, 32]) {
  for (const pitch of [500, 700]) {
    check(`clean ${wpm} WPM at ${pitch} Hz`, () => {
      const { text, decoder } = decode(synth(MSG, { wpm, pitch }));
      // The first word may be spent finding the speed.
      assert.ok(text.endsWith('POTA DE K3SBP K3SBP K'), JSON.stringify(text));
      assert.ok(Math.abs(decoder.wpm - wpm) <= wpm * 0.2, `speed read ${decoder.wpm}`);
    });
  }
}
check('noisy, uneven sending', () => {
  const { text } = decode(synth(MSG, { wpm: 20, noise: 0.1, jitter: 0.1 }));
  assert.ok(text.includes('K3SBP K3SBP K'), JSON.stringify(text));
});
// The squelch must not mute a signal that can still be read.
check('weak signal in heavy noise still prints', () => {
  const { text } = decode(synth(MSG, { wpm: 20, noise: 0.7 }));
  assert.ok(text.includes('K3SBP'), JSON.stringify(text));
});
check('quiet audio', () => {
  const { text } = decode(synth(MSG, { wpm: 20, level: 0.02, noise: 0.002 }));
  assert.ok(text.includes('K3SBP K3SBP K'), JSON.stringify(text));
});
check('noise alone decodes to next to nothing', () => {
  const { text } = decode(synth(' ', {}).concat(synth('E', { level: 0, noise: 0.1 })).concat(
    Array.from({ length: RATE * 20 }, ((r) => () => (r() - 0.5) * 0.3)(rng(7)))));
  assert.ok(text.replace(/ /g, '').length <= 4, JSON.stringify(text));
});
// What a radio's CW filter sends on an empty frequency: hiss around one pitch.
function filteredNoise(secs, bw, seed) {
  const rand = rng(seed);
  let x = Array.from({ length: RATE * secs }, () => rand() - 0.5);
  const w = 2 * Math.PI * 700 / RATE;
  const a = Math.sin(w) * bw / 1400;
  for (let pass = 0; pass < 3; pass++) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    x = x.map((v) => {
      const y = (a * v - a * x2 + 2 * Math.cos(w) * y1 - (1 - a) * y2) / (1 + a);
      x2 = x1; x1 = v; y2 = y1; y1 = y;
      return y;
    });
  }
  return x;
}
for (const bw of [500, 250, 100]) {
  check(`hiss through a ${bw} Hz filter stays quiet`, () => {
    const { text } = decode(filteredNoise(60, bw, 3));
    assert.ok(text.replace(/ /g, '').length <= 4, JSON.stringify(text));
  });
}
check('digital silence decodes nothing', () => {
  assert.strictEqual(decode(new Array(RATE * 5).fill(0)).text, '');
});

if (failed) { console.log(`${failed} failed`); process.exit(1); }
