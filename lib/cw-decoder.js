// SPDX-License-Identifier: Apache-2.0
//
// Receive-side CW (Morse) decoder for one signal in the rig's audio.
//
//   const d = new CwDecoder({ sampleRate: 12000, onText: (s) => ... });
//   d.push(samples);   // any chunk size
//
// How it works:
//   1. Pitch: every 250 ms, find the strongest steady tone from 300 to 1200 Hz.
//   2. Envelope: the tone's level in a window of about half a dot, every 4 ms.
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
  // Hiss mostly makes E, I, T and S, so characters of one or two marks, or of
  // dots alone, wait until a fuller one vouches for them within a few seconds.
  const SQUELCH = 4;
  const TRUST_MS = 3000;

  const WIN_DOTS = 0.7;       // slice length, in dots
  const MIN_WIN_MS = 16;
  const MAX_WIN_MS = 80;
  const LETTER_GAP = 1.6;     // dots of silence that end a character: hand senders often leave under 2
  const LEVELS = 1500;        // 6 s of levels: slow dashes fill a shorter look and hide the noise
  const MIN_LEVEL = 5e-6;     // below this is digital silence
  const PEAK_DECAY = 0.995;   // per 4 ms: follows a fade down in about a second
  const HOLD_MARKS = 20;      // learn the speed from at most this many marks
  const HOLD_SILENCE_MS = 2000; // or decode what there is after this silence
  const IDLE_MS = 10000;      // nothing readable for this long: forget the speed, it came from noise
  const SURE = 10;            // a character this strong needs no other to vouch for it
  const GAPS = 12;            // spacing follows this many gaps: senders slow down for a name, then speed up
  const NEAR_MS = 6000;       // a character this recent: the station is still sending
  const WEAK_LOOKS = 4;       // so a far weaker tone must win this many looks, not two
  const RELEARN_MS = 5000;    // a pause this long may bring another sender

  function power(buf, start, len, coeff, win) {
    let s1 = 0, s2 = 0;
    for (let i = 0; i < len; i++) {
      const s = buf[start + i] * (win ? win[i] : 1) + coeff * s1 - s2;
      s2 = s1; s1 = s;
    }
    // Rounding can take pure silence just below zero, and its root is NaN.
    return Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2);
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
      this.hop = Math.round(this.sampleRate * 0.004);
      this.hopMs = this.hop * 1000 / this.sampleRate;
      this.pitchLen = Math.round(this.sampleRate * 0.25);
      this.reset();
    }

    reset() {
      this.buf = [];
      this.past = [];       // the last moment of audio already decoded
      this.pitchBuf = [];
      this.pitch = this.fixedPitch;
      this.candidate = 0;
      this.fine = [];       // slow average of the power every 10 Hz
      this.dotMs = 1200 / this.startWpm;
      this._fitWindow();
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
      this.looks = 0;       // looks in a row the candidate pitch has won
      this.tone = 0;        // how strong the station's own looks are
      this.idleMs = 0;      // time since the last character that hiss seldom makes
      this.waiting = '';    // characters that nothing has vouched for yet
      this.waitMs = 0;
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
      this._fitWindow();
      let at = 0;
      while (at + this.winLen <= this.buf.length) {
        this._frame(at);
        at += this.hop;
      }
      if (at) {
        for (const v of this.buf.splice(0, at)) this.past.push(v);
        const extra = this.past.length - this.pitchLen * (WEAK_LOOKS + 1);
        if (extra > 0) this.past.splice(0, extra);
      }
    }

    // Another tone won: listen to the last moment again at the new pitch, so
    // its first character is not lost.
    _retune(looks) {
      // Held marks this fresh were noise, or this same tone heard off pitch.
      if (this.held && this.lastGap > 750) this._release();
      this.current = [];
      this.strength = [];
      this.buf = this.past.slice(-this.pitchLen * (looks + 1)).concat(this.buf);
      this.past = [];
      this.fine = [];
      this.down = false;
      this.pending = false;
      this.pendingMs = 0;
      this.runMs = 0;
      this.levelSum = 0;
      this.levelCount = 0;
      this._learn();
    }

    // The search is coarse, and long slices are only about 30 Hz wide: settle
    // on the exact tone from a slow average of finer looks.
    _refinePitch(buf) {
      const block = Math.round(this.sampleRate * 0.06);
      for (let i = MIN_HZ / 10 - 5; i <= MAX_HZ / 10 + 5; i++) {
        if (Math.abs(i * 10 - this.pitch) > 60) continue;
        let p = 0;
        for (let s = 0; s + block <= buf.length; s += block) p += power(buf, s, block, this._coeff(i * 10));
        this.fine[i] = (this.fine[i] || 0) * 0.85 + p;
      }
      const from = Math.ceil((this.pitch - 40) / 10), to = Math.floor((this.pitch + 40) / 10);
      let top = from;
      for (let i = from; i <= to; i++) if (this.fine[i] > this.fine[top]) top = i;
      const a = this.fine[top - 1] || 0, b = this.fine[top], c = this.fine[top + 1] || 0;
      const bend = a - 2 * b + c;
      const hz = Math.round(top * 10 + (bend < 0 ? 5 * (a - c) / bend : 0));
      if (Math.abs(hz - this.pitch) >= 3) this.pitch = hz;
    }

    // Listen in slices as long as the dots allow: a longer slice is a narrower
    // filter around the tone, so less of the hiss gets in.
    _fitWindow() {
      const ms = Math.min(MAX_WIN_MS, Math.max(MIN_WIN_MS, this.dotMs * WIN_DOTS));
      const len = Math.round(this.sampleRate * ms / 1000);
      if (this.win && Math.abs(len - this.winLen) < this.winLen * 0.1) return;
      this.winLen = len;
      this.win = new Float32Array(len);
      for (let i = 0; i < len; i++) this.win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (len - 1));
    }

    _coeff(hz) { return 2 * Math.cos(2 * Math.PI * hz / this.sampleRate); }

    // A new tone must win two looks in a row, so a click or a passing
    // signal does not move the filter off the station being copied. Between
    // widely spaced letters there is only hiss to look at: a tone far weaker
    // than the station needs more looks while the station is still sending.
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
      if (this.pitch && Math.abs(best.hz - this.pitch) <= 40) {
        this.candidate = 0;
        this.tone = Math.max(best.p, this.tone * 0.9);
        this._refinePitch(buf);
        return;
      }
      if (this.candidate && Math.abs(best.hz - this.candidate) <= 30) {
        const need = this.idleMs < NEAR_MS && best.p < this.tone * 0.25 ? WEAK_LOOKS : 2;
        if (++this.looks < need) return;
        this._retune(this.looks);
        this.tone = best.p;
        this.pitch = best.hz;
        this.candidate = 0;
        this.peak = 0;
        this.floor = 0;
        this.levels = [];
      } else {
        this.candidate = best.hz;
        this.looks = 1;
        if (!this.pitch) this.pitch = best.hz; // first tone: start at once
      }
    }

    _frame(at) {
      const level = Math.sqrt(power(this.buf, at, this.winLen, this._coeff(this.pitch), this.win)) / this.winLen;
      // Noise floor and peak from the last 6 s of levels.
      this.levels.push(level);
      if (this.levels.length > LEVELS) this.levels.shift();
      if (this.levels.length % 25 === 0 || !this.floor) {
        const sorted = this.levels.slice().sort((a, b) => a - b);
        this.floor = sorted[Math.floor(sorted.length * 0.25)];
      }
      this.peak = Math.max(level, this.peak * PEAK_DECAY);
      const clear = this.peak > this.floor * 4 && this.peak > MIN_LEVEL;
      const span = this.peak - this.floor;
      const threshold = this.floor + span * (this.down ? 0.4 : 0.55);
      const on = clear && level > threshold;
      if (on) { this.levelSum += level; this.levelCount++; }
      this._key(on);
    }

    _key(isDown) {
      this.runMs += this.hopMs;
      if (this.trustMs > 0) this.trustMs -= this.hopMs;
      if (this.waiting && (this.waitMs -= this.hopMs) <= 0) {
        this.waiting = '';
        this.wordOpen = false;
      }
      this.idleMs += this.hopMs;
      if (this.idleMs > IDLE_MS && !this.down && !this.current.length) {
        // Blips of noise look like very fast sending, and a slower sender
        // would lose the first words while the speed came back.
        this.idleMs = 0;
        this._setDot(1200 / this.startWpm);
        this._learn();
      }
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
      let held = this.held;
      this.held = null;
      if (!held || !held.length) return;
      // A blip of noise before the signal is far weaker than the signal.
      const strengths = held.map((h) => h.strength).sort((a, b) => a - b);
      const weak = strengths[strengths.length >> 1] / 4;
      while (held[0].strength < weak) held = held.slice(1);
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

    // Find the dot length that best explains the recent marks as dots and
    // dashes. Each mark votes only for lengths it fits, so noise blips and
    // broken dashes do not pull the answer. Returns true when it is found: a
    // run of all dots or all dashes leaves the speed alone.
    _trackSpeed() {
      if (this.marks.length < 4) return false;
      const near = (ms, want) => Math.exp(-((Math.log(ms / want) / 0.2) ** 2));
      let best = 0, bestScore = 0;
      for (let dot = MIN_DOT_MS; dot <= MAX_DOT_MS; dot *= 1.04) {
        let dots = 0, dashes = 0;
        for (const m of this.marks) { dots += near(m, dot); dashes += near(m, dot * 3); }
        const score = Math.min(dots, dashes) < 0.6 ? 0 : dots + dashes;
        if (score > bestScore) { bestScore = score; best = dot; }
      }
      if (bestScore < Math.max(2.5, this.marks.length * 0.45)) return false;
      const mean = (list) => list.reduce((x, y) => x + y, 0) / list.length;
      const dots = this.marks.filter((m) => m > best * 0.6 && m <= best * 1.73);
      const dashes = this.marks.filter((m) => m > best * 1.73 && m < best * 4.5);
      if (!dots.length || !dashes.length) return false;
      this._setDot((mean(dots) + mean(dashes) / 3) / 2);
      return true;
    }

    // Remember the gaps between characters and words, not the ones inside a
    // character or a pause in the sending.
    _noteGap(ms) {
      if (ms <= this.dotMs * LETTER_GAP || ms > this.dotMs * 20) return;
      this.gaps.push(ms);
      if (this.gaps.length > GAPS) this.gaps.shift();
    }

    // The gap that ends a word: five dots, or whatever this sender's spacing
    // says. The commonest gap is the one between letters; a clear step above it
    // is where words begin. A few false gaps from noise do not move either.
    _wordGap() {
      const usual = this.dotMs * 5;
      const g = this.gaps.slice().sort((a, b) => a - b);
      // Too few to compare, but all far too wide for word gaps this early.
      if (g.length < 6) return g.length > 2 && g[0] > this.dotMs * 6 ? g[0] * 1.6 : usual;
      let from = 0, count = 0;
      for (let i = 0; i < g.length; i++) {
        let end = i;
        while (end < g.length && g[end] <= g[i] * 1.4) end++;
        if (end - i > count) { count = end - i; from = i; }
      }
      let at = 0, best = 1.4;
      for (let i = from + count; i < g.length; i++) {
        if (g[i] / g[i - 1] > best) { best = g[i] / g[i - 1]; at = i; }
      }
      if (at) return Math.max(this.dotMs * 3.2, Math.sqrt(g[at] * g[at - 1]));
      const letter = g[from + (count >> 1)];
      return letter > this.dotMs * 4.5 ? letter * 1.6 : usual;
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
      if (this.current.length && ms > this.dotMs * LETTER_GAP) {
        const code = this.current.map((m) => (m > this.dotMs * 2 ? '-' : '.')).join('');
        this.current = [];
        // Squelch: hiss through a narrow filter rises and falls like keying,
        // but never stands as far above its own floor as a signal does.
        const mean = this.strength.reduce((a, b) => a + b, 0) / this.strength.length;
        this.strength = [];
        const char = MORSE[code] || '*';
        const full = code.length > 2 && code.includes('-');
        if (mean >= SQUELCH && full) {
          this.trustMs = TRUST_MS;
          this.idleMs = 0;
          this.wordOpen = true;
          this.onText(this.waiting + char);
          this.waiting = '';
        } else if (mean >= SURE || (mean >= SQUELCH && this.trustMs > 0)) {
          this.wordOpen = true;
          this.onText(this.waiting + char);
          this.waiting = '';
        } else if (mean >= SQUELCH) {
          this.wordOpen = true;
          this.waiting += char;
          this.waitMs = TRUST_MS;
        }
      }
      if (this.wordOpen && ms > this._wordGap()) {
        this.wordOpen = false;
        if (this.waiting) this.waiting += ' ';
        else this.onText(' ');
      }
    }
  }

  return { CwDecoder, MORSE };
}));
