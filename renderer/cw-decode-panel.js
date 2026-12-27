// SPDX-License-Identifier: Apache-2.0
//
// The Decode button in the CW macro box: listens to the radio's audio input
// and prints what lib/cw-decoder.js reads. Off until pressed. Sound-card
// audio only (the LAN / DAX / TCI feeds arrive from main and are not wired).
(function () {
  'use strict';
  const btn = document.getElementById('cw-decode-btn');
  if (!btn || !window.CwDecoder) return;
  const out = document.getElementById('cw-decode-text');
  const status = document.getElementById('cw-decode-status');
  const clearBtn = document.getElementById('cw-decode-clear');
  const box = document.getElementById('cw-macro-bar');
  const MAX_CHARS = 2000;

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
    btn.textContent = 'Decode';
    btn.setAttribute('aria-pressed', 'false');
    status.textContent = message || '';
  }

  async function start() {
    const mine = session = {};
    btn.textContent = 'Stop';
    btn.setAttribute('aria-pressed', 'true');
    out.classList.remove('hidden');
    clearBtn.classList.remove('hidden');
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
  clearBtn.addEventListener('click', () => { out.textContent = ''; });
  // Selecting decoded text must not drag the box.
  out.addEventListener('mousedown', (e) => e.stopPropagation());
  // Closing the box releases the audio device.
  new MutationObserver(() => {
    if (session && box.classList.contains('hidden')) stop();
  }).observe(box, { attributes: true, attributeFilter: ['class'] });
})();
