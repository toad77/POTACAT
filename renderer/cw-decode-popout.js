// SPDX-License-Identifier: Apache-2.0
//
// The CW Decoder window: listens to the radio's audio input and prints what
// lib/cw-decoder.js reads. It listens while it is open, until Stop. Sound-card
// audio only (the LAN / DAX / TCI feeds arrive from main and are not wired).
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const btn = $('listen');
  const out = $('text');
  const status = $('status');
  const pin = $('pin');
  const MAX_CHARS = 20000;

  let session = null; // { stream, ctx } while listening; replaced on every start

  function append(text) {
    const atEnd = out.scrollTop + out.clientHeight >= out.scrollHeight - 4;
    out.textContent = (out.textContent + text).slice(-MAX_CHARS);
    if (atEnd) out.scrollTop = out.scrollHeight;
  }

  function stop(message) {
    const s = session;
    session = null;
    if (s) {
      if (s.stream) s.stream.getTracks().forEach((t) => t.stop());
      if (s.ctx) s.ctx.close().catch(() => {});
    }
    btn.textContent = 'Start';
    status.textContent = message || 'Stopped';
  }

  async function start() {
    const mine = session = {};
    btn.textContent = 'Stop';
    status.textContent = 'Starting…';
    try {
      const s = await window.api.getSettings();
      if (session !== mine) return;
      if (['smartsdr', 'icom-network', 'yaesu-lan', 'tci'].includes(s.audioSource)) {
        stop('Needs USB / sound-card audio');
        return;
      }
      if (!s.remoteAudioInput) {
        stop('Set the radio’s Audio Input in Settings');
        return;
      }
      if (window.api.platform === 'darwin' && window.api.macMicCaptureStart) {
        await window.api.macMicCaptureStart('cw-decode').catch(() => {});
        if (session !== mine) return;
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: { exact: s.remoteAudioInput },
          channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        },
      });
      if (session !== mine) { stream.getTracks().forEach((t) => t.stop()); return; }
      mine.stream = stream;
      const ctx = mine.ctx = new AudioContext();
      await ctx.audioWorklet.addModule('jtcat-audio-worklet.js'); // downsamples to 12 kHz
      if (session !== mine) return;
      await ctx.resume();
      if (session !== mine) return;

      const decoder = new window.CwDecoder.CwDecoder({ sampleRate: 12000, onText: append });
      const node = new AudioWorkletNode(ctx, 'jtcat-processor', {
        processorOptions: { dsRatio: ctx.sampleRate / 12000 },
      });
      node.port.onmessage = (e) => {
        if (session !== mine) return;
        decoder.push(e.data);
        status.textContent = decoder.pitch ? `${decoder.pitch} Hz · ${decoder.wpm} WPM` : 'Listening…';
      };
      mine.source = ctx.createMediaStreamSource(stream); // held so it is not collected
      mine.source.connect(node);
      node.connect(ctx.destination); // the worklet writes no output: nothing is heard
      mine.node = node;
      stream.getAudioTracks()[0].addEventListener('ended', () => {
        if (session === mine) stop('Audio device disconnected');
      });
      status.textContent = 'Listening…';
    } catch (err) {
      if (session !== mine) return;
      console.warn('[CW decode]', err);
      stop('Could not open the audio input');
    }
  }

  btn.addEventListener('click', () => { if (session) stop(); else start(); });
  $('clear').addEventListener('click', () => { out.textContent = ''; });

  function showPin(on) {
    pin.setAttribute('aria-pressed', String(on));
    pin.title = on ? 'Kept on top: click to release' : 'Keep this window on top';
  }
  pin.addEventListener('click', () => {
    const on = pin.getAttribute('aria-pressed') !== 'true';
    showPin(on);
    window.api.setAlwaysOnTop(on);
  });
  window.api.getSettings().then((s) => showPin(s.cwDecodeAlwaysOnTop !== false)).catch(() => {});

  $('tb-min').addEventListener('click', () => window.api.minimize());
  $('tb-max').addEventListener('click', () => window.api.maximize());
  $('tb-close').addEventListener('click', () => window.api.close());

  start();
})();
