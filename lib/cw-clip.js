// SPDX-License-Identifier: Apache-2.0
//
// Save Clip in the CW Decoder window: the last few minutes of what the
// decoder heard, and what it printed, as one WAV file. The text travels in the
// file's comment (a standard LIST/INFO chunk), with the time of each line, so
// a tester has one file to send. Kept in memory until it is saved.
// Pure, dual-mode: require() in tests, window.CwClip in the window.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CwClip = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const LINE_SECS = 10; // the text is written in lines this long

  function clock(secs) {
    const s = Math.floor(secs);
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }

  class CwClip {
    constructor({ sampleRate = 12000, maxSecs = 300 } = {}) {
      this.sampleRate = sampleRate;
      this.maxSamples = maxSecs * sampleRate;
      this.chunks = [];   // Int16Array, oldest first
      this.start = 0;     // samples dropped so far: where chunks[0] begins
      this.end = 0;       // samples heard so far
      this.printed = [];  // { at: sample, text }
    }

    get seconds() { return (this.end - this.start) / this.sampleRate; }

    push(samples) {
      const pcm = new Int16Array(samples.length);
      for (let i = 0; i < samples.length; i++) {
        pcm[i] = Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767);
      }
      this.chunks.push(pcm);
      this.end += pcm.length;
      while (this.end - this.start - this.chunks[0].length >= this.maxSamples) {
        this.start += this.chunks.shift().length;
      }
      while (this.printed.length && this.printed[0].at < this.start) this.printed.shift();
    }

    addText(text) { this.printed.push({ at: this.end, text }); }

    // "0:20 CQ CQ DE" per ten seconds that printed something.
    lines() {
      const out = [];
      let last = -1;
      for (const p of this.printed) {
        const n = Math.floor((p.at - this.start) / this.sampleRate / LINE_SECS);
        if (n !== last) { out.push(clock(n * LINE_SECS) + ' '); last = n; }
        out[out.length - 1] += p.text;
      }
      return out;
    }

    // The WAV file. heading: a line or two above the decoded text.
    toWav(heading) {
      const note = new TextEncoder().encode([heading, ...this.lines()].join('\n') + '\0');
      const noteLen = note.length + (note.length % 2);
      const samples = this.end - this.start;
      const listLen = 4 + 8 + noteLen;
      const bytes = new Uint8Array(12 + 24 + 8 + listLen + 8 + samples * 2);
      const view = new DataView(bytes.buffer);
      let at = 0;
      const tag = (s) => { for (const c of s) bytes[at++] = c.charCodeAt(0); };
      const u32 = (v) => { view.setUint32(at, v, true); at += 4; };
      const u16 = (v) => { view.setUint16(at, v, true); at += 2; };
      tag('RIFF'); u32(bytes.length - 8); tag('WAVE');
      tag('fmt '); u32(16); u16(1); u16(1); u32(this.sampleRate); u32(this.sampleRate * 2); u16(2); u16(16);
      tag('LIST'); u32(listLen); tag('INFO'); tag('ICMT'); u32(note.length);
      bytes.set(note, at); at += noteLen;
      tag('data'); u32(samples * 2);
      for (const c of this.chunks) for (let i = 0; i < c.length; i++) { view.setInt16(at, c[i], true); at += 2; }
      return bytes;
    }
  }

  return { CwClip };
});
