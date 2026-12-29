#!/usr/bin/env node
'use strict';
// The CW Decoder window (renderer/cw-decode-popout.*): both buttons open it,
// and every message its page sends is answered in main.js.
// Run: node test/cw-decode-window-test.js
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const read = (f) => readSrc(path.join(__dirname, '..', f));
const main = read('main.js');

const index = read('renderer/index.html');
const app = read('renderer/app.js');
for (const id of ['view-cw-decode-btn', 'cw-decode-btn']) {
  assert.ok(index.includes(`id="${id}"`), `${id} is in the main window`);
}
assert.ok(/\['view-cw-decode-btn', 'cw-decode-btn'\][^\n]*cwDecodePopoutOpen\(\)/.test(app), 'both buttons open the window');
assert.ok(/cwDecodePopoutOpen: \(\) => ipcRenderer\.send\('cw-decode-popout-open'\)/.test(read('preload.js')));

const preload = read('preload-cw-decode-popout.js');
const sent = [...preload.matchAll(/ipcRenderer\.(?:send|invoke)\('([\w-]+)'/g)].map((m) => m[1]);
assert.ok(sent.length >= 6);
for (const ch of ['cw-decode-popout-open', ...sent]) {
  assert.ok(new RegExp(`ipcMain\\.(on|handle)\\('${ch}'`).test(main), `main.js answers ${ch}`);
}
const page = read('renderer/cw-decode-popout.js');
for (const [, name] of page.matchAll(/window\.api\.(\w+)/g)) {
  assert.ok(new RegExp(`\\b${name}:`).test(preload), `the preload offers ${name}`);
}

// Its macros transmit: the main window fills them in and sends them, so this
// page never expands or keys a text itself.
assert.ok(!/send-cw-text/.test(preload), 'the window asks the main window to send');
assert.ok(/onCwDecodeSend\(\(text\) => \{\n\s*const out = expandDesktopCwMacros\(text\);\n\s*if \(out\) window\.api\.sendCwText\(out\);/.test(app));
assert.ok(/async function updateCwMacroBar\(\) \{\n\s*pushCwDecodeMacros\(\)/.test(app), 'a macro edit or a mode change reaches the window');
assert.ok(/ipcRenderer\.send\('cw-cancel'\)/.test(preload), 'Stop TX uses the one cancel');

// Save Clip is off until the operator asks for it, and then no sound is kept.
assert.ok(/id="save"[^>]* hidden>/.test(read('renderer/cw-decode-popout.html')));
assert.ok(/handle\('cw-decode-clip-wanted', \(\) => settings\.cwDecodeSaveClip === true\)/.test(main));
assert.ok(/let clip = null;/.test(page) && /if \(clip\) \{\n\s*clip\.push\(/.test(page));
console.log('cw-decode-window: ok');
