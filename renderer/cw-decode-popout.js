// SPDX-License-Identifier: Apache-2.0
//
// The CW Decoder window: listens to the radio's audio input and prints what
// lib/cw-decoder.js reads. It listens while it is open, until Pause. Sound-card
// audio only (the LAN / DAX / TCI feeds arrive from main and are not wired).
// Its macros are sent by the main window, which fills in {call} and the rest.
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const btn = $('listen');
  const out = $('text');
  const status = $('status');
  const pin = $('pin');
  const MAX_CHARS = 20000;

  let session = null; // { stream, ctx } while listening; replaced on every start

  // The last minutes of sound and text, in memory only, for Save Clip. Null
  // unless Settings asks for it: then no sound is kept at all.
  let clip = null;
  function setClip(on) {
    if (on === !!clip) return;
    clip = on ? new window.CwClip.CwClip({ sampleRate: 12000, maxSecs: 300 }) : null;
    $('save').hidden = !on;
    $('save').disabled = true;
  }
  window.api.clipWanted().then(setClip);
  window.api.onClipWanted(setClip);

  function append(text) {
    if (clip) clip.addText(text);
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
    btn.textContent = 'Listen';
    status.textContent = message || 'Paused';
  }

  async function start() {
    const mine = session = {};
    btn.textContent = 'Pause';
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
        if (clip) {
          clip.push(e.data); // first: the text below belongs to this sound
          $('save').disabled = false;
        }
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
  window.api.getSettings().then((s) => {
    showPin(s.cwDecodeAlwaysOnTop !== false);
    showWpm(s.cwWpm || 20);
  }).catch(() => {});

  // Sending: the main window's CW macros, a line of text, Stop and the speed.
  const tx = $('tx');
  const line = $('line');
  const notice = $('notice');
  let wpm = 20;
  let noticeTimer = null;

  function showTx(on) {
    tx.classList.toggle('hidden', !on);
    $('show-tx').setAttribute('aria-pressed', String(on));
  }
  showTx(localStorage.getItem('cwDecodeMacros') !== 'false');
  $('show-tx').addEventListener('click', () => {
    const on = tx.classList.contains('hidden');
    showTx(on);
    localStorage.setItem('cwDecodeMacros', String(on));
  });

  function say(message, ok) {
    notice.textContent = message;
    notice.classList.toggle('ok', !!ok);
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice.textContent = ''; }, 6000);
  }

  function send(text) {
    notice.textContent = '';
    window.api.sendCw(text);
  }
  window.api.onMacros((list) => {
    $('macros').replaceChildren(...list.map((m) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = m.label;
      b.title = 'Transmit: ' + m.text;
      b.addEventListener('click', () => send(m.text));
      return b;
    }));
  });
  window.api.macrosWanted();
  window.api.onNotice((message) => say(message));

  $('save').addEventListener('click', async () => {
    if (!clip) return;
    const wav = clip.toWav('POTACAT CW Decoder, ' + new Date().toISOString().slice(0, 16).replace('T', ' ') + 'Z. ' + status.textContent);
    const r = await window.api.saveClip(wav).catch((err) => ({ ok: false, error: err.message }));
    if (r.ok) say('Saved ' + r.name, true);
    else if (!r.canceled) say('Could not save the clip: ' + r.error);
  });

  $('send').addEventListener('click', () => {
    if (line.value.trim()) send(line.value.trim());
    line.value = '';
  });
  line.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('send').click(); });
  $('cancel').addEventListener('click', () => { window.api.cwCancel(); line.value = ''; });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('cancel').click(); });

  function showWpm(v) {
    wpm = Math.max(5, Math.min(50, v));
    $('wpm').textContent = wpm;
  }
  const stepWpm = (by) => { showWpm(wpm + by); window.api.cwSetWpm(wpm); };
  $('slower').addEventListener('click', () => stepWpm(-1));
  $('faster').addEventListener('click', () => stepWpm(1));
  window.api.onCwWpmChanged(showWpm);

  $('tb-min').addEventListener('click', () => window.api.minimize());
  $('tb-max').addEventListener('click', () => window.api.maximize());
  $('tb-close').addEventListener('click', () => window.api.close());

  start();
})();
