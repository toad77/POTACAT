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

function synth(text, { wpm = 20, pitch = 600, noise = 0, level = 0.5, jitter = 0, seed = 1,
  charGap = 3, wordGap = 7, fadeSecs = 0, fadeDepth = 0, tail = 1 } = {}) {
  const rand = rng(seed);
  const gauss = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
  const dot = 1.2 / wpm;
  const keys = [[false, 0.5]];
  const units = (n) => dot * n * (1 + jitter * (rand() * 2 - 1));
  for (const word of text.split(' ')) {
    for (const ch of word) {
      for (const el of CODE[ch]) keys.push([true, units(el === '-' ? 3 : 1)], [false, units(1)]);
      keys[keys.length - 1][1] = units(charGap);
    }
    keys[keys.length - 1][1] = units(wordGap);
  }
  keys.push([false, tail]);
  const out = [];
  let env = 0;
  for (const [down, secs] of keys) {
    for (let i = 0; i < Math.round(secs * RATE); i++) {
      env += ((down ? 1 : 0) - env) * (1 / (RATE * 0.003)); // soft keying edges
      // fadeDepth 0.9: the signal swings between full and a tenth.
      const fade = fadeSecs ? 1 - fadeDepth / 2 + fadeDepth / 2 * Math.cos(2 * Math.PI * out.length / RATE / fadeSecs) : 1;
      out.push(env * level * fade * Math.sin(2 * Math.PI * pitch * out.length / RATE) + noise * gauss());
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

// How many characters differ (edit distance).
function errors(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] !== b[j - 1] ? 1 : 0));
    }
    prev = row;
  }
  return prev[b.length];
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
// The first characters are held until the speed is known, so none are lost.
for (const wpm of [6, 8, 14, 30, 40]) {
  check(`first characters at ${wpm} WPM`, () => {
    assert.strictEqual(decode(synth('CQ DE K3SBP K', { wpm })).text, 'CQ DE K3SBP K');
  });
}
check('a message too short to show its speed prints after a pause', () => {
  assert.strictEqual(decode(synth('E E', { tail: 3 })).text, 'E E');
});
check('a slower sender after a long pause', () => {
  const { text } = decode(synth(MSG, { wpm: 28, tail: 7 }).concat(synth('W0MAB DE KF5RKR K', { wpm: 9 })));
  assert.ok(text.endsWith('W0MAB DE KF5RKR K'), JSON.stringify(text));
});
// What the FT-991A recordings sounded like: a 15 WPM signal a little above the
// hiss that comes through the radio's CW filter with it.
for (const seed of [1, 2, 3]) {
  check(`weak signal through a CW filter (${seed})`, () => {
    const want = 'CQ POTA DE K3SBP K3SBP K';
    const sig = synth(want, { wpm: 15, pitch: 700, level: 0.05 });
    const hiss = filteredNoise(Math.ceil(sig.length / RATE), 500, seed);
    const { text } = decode(sig.map((v, i) => v + hiss[i] * 0.3));
    assert.ok(errors(text, want) <= 3, JSON.stringify(text));
  });
}
// Waiting on a quiet frequency: hiss looks like very fast sending, and the
// first words were lost while the speed came back.
for (const seed of [1, 2, 3]) {
  check(`a call after 20 s of hiss (${seed})`, () => {
    const want = 'CQ POTA DE K3SBP K3SBP K';
    const sig = synth(want, { wpm: 16, pitch: 700, level: 0.05, tail: 3 });
    const lead = 20 * RATE;
    const all = filteredNoise(Math.ceil(sig.length / RATE) + 21, 300, seed).map((v) => v * 0.2);
    sig.forEach((v, i) => { all[lead + i] += v; });
    const { text } = decode(all);
    assert.ok(errors(text, want) <= 2, JSON.stringify(text));
  });
}
check('a noise blip before a slow signal does not set the speed', () => {
  const blip = synth('E', { wpm: 60, pitch: 700, level: 0.03, tail: 0.3 });
  const { text } = decode(blip.concat(synth('W0MAB DE K', { wpm: 7, pitch: 700, noise: 0.01 })));
  assert.ok(text.endsWith('W0MAB DE K'), JSON.stringify(text));
});
// Hand senders run letters together: SOTA printed as SOK, LAST as L<AS>T.
for (const charGap of [2.2, 2]) {
  check(`letters sent ${charGap} dots apart`, () => {
    const want = 'LAST SOTA ABT 2 WEEKS AGO';
    const { text } = decode(synth(want, { wpm: 16, pitch: 700, noise: 0.02, charGap, wordGap: 7 }));
    assert.strictEqual(text, want);
  });
}
check('quick shallow fading', () => {
  assert.strictEqual(decode(synth(MSG, { fadeSecs: 2, fadeDepth: 0.67, noise: 0.01 })).text, MSG);
});
check('slow deep fading', () => {
  assert.strictEqual(decode(synth(MSG, { fadeSecs: 5, fadeDepth: 0.9, noise: 0.01 })).text, MSG);
});
for (const [name, charGap, wordGap] of [['stretched', 6, 14], ['squeezed', 2.5, 4.5]]) {
  check(`${name} spacing`, () => {
    const { text } = decode(synth(MSG + ' UR 599 IN PA TNX 73', { charGap, wordGap }));
    // The first words may be spent learning the spacing.
    assert.ok(text.endsWith('K3SBP K UR 599 IN PA TNX 73'), JSON.stringify(text));
  });
}
// Slow on purpose: letters at 15 WPM with long gaps between them. Each gap is
// longer than a look for the pitch, and hiss in it must not win the filter.
for (const [charGap, wordGap] of [[7, 17], [10, 25]]) {
  for (const hiss of [0, 0.25]) {
    check(`letters ${charGap} dots apart${hiss ? ' in hiss' : ''}`, () => {
      const sig = synth('THE GROUND LEAD PLUG IS CONNECTED', { wpm: 15, pitch: 700, level: 0.05, charGap, wordGap, tail: 3 });
      const noise = filteredNoise(Math.ceil(sig.length / RATE), 300, 1);
      const { text } = decode(sig.map((v, i) => v + noise[i] * hiss));
      // The first words may be spent learning the spacing, and a burst of
      // hiss may hide one word gap.
      const end = 'LEAD PLUG IS CONNECTED';
      assert.ok(errors(text.trim().slice(-end.length), end) <= (hiss ? 4 : 0), JSON.stringify(text));
    });
  }
}
check('a much weaker station answers on another pitch', () => {
  const call = synth('CQ CQ DE W1AW K', { wpm: 18, pitch: 700, level: 0.05, tail: 1 });
  const all = call.concat(synth('W1AW DE K3SBP K', { wpm: 20, pitch: 560, level: 0.01, tail: 2 }));
  const hiss = filteredNoise(Math.ceil(all.length / RATE), 500, 1);
  const { text } = decode(all.map((v, i) => v + hiss[i] * 0.1));
  assert.strictEqual(text, 'CQ CQ DE W1AW K W1AW DE K3SBP K');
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
