// SPDX-License-Identifier: Apache-2.0
//
// Receive-side CW (Morse) decoder for one signal in the rig's audio.
//
//   const d = new CwDecoder({ sampleRate: 12000, onText: (s) => ... });
//   d.push(samples);   // any chunk size
//
// How it works:
//   1. Pitch: every 250 ms, find the strongest steady tone from 300 to 1200 Hz.
//   2. Envelope: the tone's level in a 16 ms window, every 4 ms.
//   3. Key up/down: a threshold between the tracked signal peak and noise
//      floor, with hysteresis. Nothing decodes unless the peak stands clear.
//   4. Timing: the dot length follows the sender, from recent mark lengths.
//      The first marks are held until they show the speed, then decoded.
//   5. Spacing: the word gap follows the sender too, from recent gaps.
//
// Holding the first marks, following the spacing and letting the peak fall
// quickly in a fade are ideas from CW-CAT (github.com/Waffleslop/cw-cat, MIT).
//
// Pure, dual-mode: require() in tests, window.CwDecoder in the window.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CwDecoder = api;
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MORSE = {
    '.-': 'A', '-...': 'B', '-.-.': 'C', '-..': 'D', '.': 'E', '..-.': 'F', '--.': 'G',
    '....': 'H', '..': 'I', '.---': 'J', '-.-': 'K', '.-..': 'L', '--': 'M', '-.': 'N',
    '---': 'O', '.--.': 'P', '--.-': 'Q', '.-.': 'R', '...': 'S', '-': 'T', '..-': 'U',
    '...-': 'V', '.--': 'W', '-..-': 'X', '-.--': 'Y', '--..': 'Z',
    '-----': '0', '.----': '1', '..---': '2', '...--': '3', '....-': '4', '.....': '5',
    '-....': '6', '--...': '7', '---..': '8', '----.': '9',
    '.-.-.-': '.', '--..--': ',', '..--..': '?', '-..-.': '/', '-...-': '=',
    '.-.-.': '+', '-....-': '-', '.--.-.': '@', '---...': ':', '.----.': "'",
    '-.--.': '(', '-.--.-': ')', '...-.-': '<SK>', '-.-.-': '<KA>', '.-...': '<AS>',
  };

  const MIN_HZ = 300;
  const MAX_HZ = 1200;
  const STEP_HZ = 20;
  const MIN_DOT_MS = 24;   // 50 WPM
  const MAX_DOT_MS = 240;  // 5 WPM

  // Squelch: how many times the noise floor a character's marks must average.
  // Hiss mostly makes E, I and T, so a character of one or two marks needs
  // more, unless a longer one was printed in the last few seconds.
  const SQUELCH = 4;
  const SQUELCH_SHORT = 5;
  const TRUST_MS = 3000;

  const PEAK_DECAY = 0.995;   // per 4 ms: follows a fade down in about a second
  const HOLD_MARKS = 20;      // learn the speed from at most this many marks
  const HOLD_SILENCE_MS = 2000; // or decode what there is after this silence
  const RELEARN_MS = 5000;    // a pause this long may bring another sender

  function power(buf, start, len, coeff, win) {
    let s1 = 0, s2 = 0;
    for (let i = 0; i < len; i++) {
      const s = buf[start + i] * (win ? win[i] : 1) + coeff * s1 - s2;
      s2 = s1; s1 = s;
    }
    return s1 * s1 + s2 * s2 - coeff * s1 * s2;
  }

  class CwDecoder {
    /**
     * opts.sampleRate  Hz of the pushed audio (default 12000)
     * opts.pitch       fixed tone in Hz; 0 or absent = find it
     * opts.wpm         starting speed guess (default 20)
     * opts.onText      called with each decoded character or word space
     */
    constructor(opts = {}) {
      this.sampleRate = opts.sampleRate || 12000;
      this.onText = opts.onText || (() => {});
      this.fixedPitch = opts.pitch || 0;
      this.startWpm = opts.wpm || 20;
      this.winLen = Math.round(this.sampleRate * 0.016);
      this.hop = Math.round(this.sampleRate * 0.004);
      this.hopMs = this.hop * 1000 / this.sampleRate;
      this.win = new Float32Array(this.winLen);
      for (let i = 0; i < this.winLen; i++) {
        this.win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (this.winLen - 1));
      }
      this.pitchLen = Math.round(this.sampleRate * 0.25);
      this.reset();
    }

    reset() {
      this.buf = [];
      this.pitchBuf = [];
      this.pitch = this.fixedPitch;
      this.candidate = 0;
      this.dotMs = 1200 / this.startWpm;
      this._learn();
      this.peak = 0;
      this.floor = 0;
      this.down = false;
      this.pending = false; // a state change not yet long enough to believe
      this.pendingMs = 0;
      this.runMs = 0;
      this.current = [];    // mark lengths of the character being received
      this.levelSum = 0;    // tone level summed over the current mark
      this.levelCount = 0;
      this.strength = [];   // each mark's mean level over the noise floor
      this.wordOpen = false;
      this.lastGap = 0;
      this.trustMs = 0;     // time left in which short characters pass easily
      this.levels = [];
    }

    // Start learning a sender's speed and spacing: hold marks until known.
    _learn() {
      this.marks = [];      // recent mark lengths
      this.gaps = [];       // recent gaps between characters and words
      this.held = [];       // { gap, ms, strength } waiting for the speed; null = known
    }

    get wpm() { return Math.round(1200 / this.dotMs); }

    push(samples) {
      for (let i = 0; i < samples.length; i++) {
        this.buf.push(samples[i]);
        this.pitchBuf.push(samples[i]);
        if (this.pitchBuf.length >= this.pitchLen) {
          if (!this.fixedPitch) this._findPitch(this.pitchBuf);
          this.pitchBuf = [];
        }
      }
      // Until there is a tone, keep the last half second, so the element
      // that revealed the pitch is decoded too.
      if (!this.pitch) {
        const extra = this.buf.length - this.pitchLen * 2;
        if (extra > 0) this.buf.splice(0, extra);
        return;
      }
      let at = 0;
      while (at + this.winLen <= this.buf.length) {
        this._frame(at);
        at += this.hop;
      }
      if (at) this.buf.splice(0, at);
    }

    _coeff(hz) { return 2 * Math.cos(2 * Math.PI * hz / this.sampleRate); }

    // A new tone must win two looks in a row, so a click or a passing
    // signal does not move the filter off the station being copied.
    _findPitch(buf) {
      const found = [];
      for (let hz = MIN_HZ; hz <= MAX_HZ; hz += STEP_HZ) {
        // short blocks, summed: ~50 Hz wide, so the 20 Hz grid has no holes
        let p = 0;
        const block = Math.round(this.sampleRate * 0.02);
        for (let s = 0; s + block <= buf.length; s += block) p += power(buf, s, block, this._coeff(hz));
        found.push({ hz, p });
      }
      const best = found.reduce((a, b) => (b.p > a.p ? b : a));
      const median = found.map((f) => f.p).sort((a, b) => a - b)[found.length >> 1];
      if (!(best.p > median * 6)) { this.candidate = 0; return; }
      if (this.pitch && Math.abs(best.hz - this.pitch) <= 30) { this.candidate = 0; return; }
      if (this.candidate && Math.abs(best.hz - this.candidate) <= 30) {
        this._release();
        this.pitch = best.hz;
        this._learn();
        this.candidate = 0;
        this.peak = 0;
        this.floor = 0;
        this.levels = [];
      } else {
        this.candidate = best.hz;
        if (!this.pitch) this.pitch = best.hz; // first tone: start at once
      }
    }

    _frame(at) {
      const level = Math.sqrt(power(this.buf, at, this.winLen, this._coeff(this.pitch), this.win));
      // Noise floor and peak from the last 3 s of levels.
      this.levels.push(level);
      if (this.levels.length > 750) this.levels.shift();
      if (this.levels.length % 25 === 0 || !this.floor) {
        const sorted = this.levels.slice().sort((a, b) => a - b);
        this.floor = sorted[Math.floor(sorted.length * 0.25)];
      }
      this.peak = Math.max(level, this.peak * PEAK_DECAY);
      const clear = this.peak > this.floor * 4 && this.peak > 1e-3;
      const span = this.peak - this.floor;
      const threshold = this.floor + span * (this.down ? 0.4 : 0.55);
      const on = clear && level > threshold;
      if (on) { this.levelSum += level; this.levelCount++; }
      this._key(on);
    }

    _key(isDown) {
      this.runMs += this.hopMs;
      if (this.trustMs > 0) this.trustMs -= this.hopMs;
      if (isDown !== this.down) {
        this.pending = true;
        this.pendingMs += this.hopMs;
        // Flips shorter than a quarter dot are noise spikes or dropouts.
        if (this.pendingMs >= Math.max(12, this.dotMs * 0.25)) {
          const ran = this.runMs - this.pendingMs;
          if (this.down) this._mark(ran, this.levelSum / (this.levelCount || 1) / (this.floor || 1e-9));
          if (!isDown) { this.levelSum = 0; this.levelCount = 0; }
          this.down = isDown;
          this.runMs = this.pendingMs;
          this.pending = false;
          this.pendingMs = 0;
        }
      } else {
        this.pending = false;
        this.pendingMs = 0;
      }
      if (!this.down && !this.pending) this._gap(this.runMs);
    }

    _mark(ms, strength) {
      const gap = this.lastGap;
      this.lastGap = 0;
      // Far longer than any dash: a carrier or a tune-up, not a character.
      if (ms > MAX_DOT_MS * 4.5) { this.current = []; this.strength = []; return; }
      let known = false;
      if (strength >= SQUELCH) { // hiss must not set the speed
        this.marks.push(ms);
        if (this.marks.length > 24) this.marks.shift();
        known = this._trackSpeed();
      }
      if (this.held) {
        this.held.push({ gap, ms, strength });
        if (known || this.held.length >= HOLD_MARKS) this._release();
        return;
      }
      this._noteGap(gap);
      this.current.push(ms);
      this.strength.push(strength);
    }

    // Decode the held marks, now that the speed is known or will not be.
    _release() {
      const held = this.held;
      this.held = null;
      if (!held || !held.length) return;
      const lens = held.map((h) => h.ms);
      const longest = Math.max(...lens), shortest = Math.min(...lens);
      const gaps = held.slice(1).map((h) => h.gap);
      if (gaps.length && longest < shortest * 2) {
        // All dots or all dashes: the gap inside a character is one dot.
        const gap = Math.min(...gaps);
        const mark = lens.reduce((a, b) => a + b, 0) / lens.length;
        if (mark < gap * 1.8) this._setDot(mark);
        else if (mark < gap * 4.5) this._setDot(mark / 3);
      }
      held.forEach((h, i) => {
        if (i) { this._space(h.gap); this._noteGap(h.gap); }
        this.current.push(h.ms);
        this.strength.push(h.strength);
      });
    }

    _setDot(ms) { this.dotMs = Math.min(MAX_DOT_MS, Math.max(MIN_DOT_MS, ms)); }

    // Split recent marks into short and long (two-means on the log length).
    // Only trust the split when the two groups look like dots and dashes;
    // a run of all dots or all dashes leaves the speed alone.
    // Returns true when the split was found.
    _trackSpeed() {
      if (this.marks.length < 4) return false;
      const logs = this.marks.map(Math.log);
      let lo = Math.min(...logs), hi = Math.max(...logs);
      if (hi - lo < Math.log(2)) return false;
      let short = [], long = [];
      for (let n = 0; n < 8; n++) {
        short = []; long = [];
        for (const v of logs) (Math.abs(v - lo) <= Math.abs(v - hi) ? short : long).push(v);
        lo = short.reduce((a, b) => a + b, 0) / short.length;
        hi = long.reduce((a, b) => a + b, 0) / long.length;
      }
      if (hi - lo < Math.log(2)) return false;
      this._setDot((Math.exp(lo) + Math.exp(hi) / 3) / 2);
      return true;
    }

    // Remember the gaps between characters and words, not the ones inside a
    // character or a pause in the sending.
    _noteGap(ms) {
      if (ms <= this.dotMs * 2 || ms > this.dotMs * 20) return;
      this.gaps.push(ms);
      if (this.gaps.length > 40) this.gaps.shift();
    }

    // The gap that ends a word: five dots, or where this sender's gaps split
    // into two groups. Senders stretch or squeeze their spacing.
    _wordGap() {
      const usual = this.dotMs * 5;
      const g = this.gaps.slice().sort((a, b) => a - b);
      if (g.length < 6) return usual;
      let at = 0, best = 1.4;
      for (let i = 2; i < g.length; i++) {
        if (g[i] / g[i - 1] > best) { best = g[i] / g[i - 1]; at = i; }
      }
      if (at) return Math.max(this.dotMs * 3.2, Math.sqrt(g[at] * g[at - 1]));
      // One group, wider than normal: these are all gaps between characters.
      const middle = g[g.length >> 1];
      return middle > this.dotMs * 4.5 ? middle * 1.6 : usual;
    }

    // Called through every gap with its length so far.
    _gap(ms) {
      this.lastGap = ms;
      if (this.held) {
        if (!this.held.length || ms < HOLD_SILENCE_MS) return;
        this._release();
      }
      this._space(ms);
      if (ms > RELEARN_MS) this._learn();
    }

    _space(ms) {
      if (this.current.length && ms > this.dotMs * 2) {
        const code = this.current.map((m) => (m > this.dotMs * 2 ? '-' : '.')).join('');
        this.current = [];
        // Squelch: hiss through a narrow filter rises and falls like keying,
        // but never stands as far above its own floor as a signal does.
        const mean = this.strength.reduce((a, b) => a + b, 0) / this.strength.length;
        this.strength = [];
        const long = code.length > 2;
        if (mean >= (long || this.trustMs > 0 ? SQUELCH : SQUELCH_SHORT)) {
          if (long) this.trustMs = TRUST_MS;
          this.wordOpen = true;
          this.onText(MORSE[code] || '*');
        }
      }
      if (this.wordOpen && ms > this._wordGap()) {
        this.wordOpen = false;
        this.onText(' ');
      }
    }
  }

  return { CwDecoder, MORSE };
}));
