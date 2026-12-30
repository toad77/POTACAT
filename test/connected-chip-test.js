'use strict';
// The main window's chip that says who is connected through ECHOCAT
// (lib/connected-chip.js), the rows lib/remote-server.js makes for it, and
// ECHOCAT's port following the station through an operator switch.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { chip } = require('../lib/connected-chip');
const { RemoteServer } = require('../lib/remote-server');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');

assert.strictEqual(chip([]).show, false);
assert.strictEqual(chip(null).show, false);
assert.strictEqual(chip([{ name: 'A web browser' }]).text, 'A web browser connected');
const g = chip([{ name: 'A web browser', call: 'N0GST', guest: true }]);
assert.strictEqual(g.text, 'N0GST connected');
assert.ok(/N0GST \(A web browser\), Guest Pass/.test(g.title));
assert.strictEqual(g.tx, false);
const two = [{ name: 'An iPhone or iPad' }, { name: 'A web browser', call: 'N0GST', keyed: true }];
assert.deepStrictEqual([chip(two).text, chip(two).tx], ['N0GST transmitting', true]);
two[1].keyed = false;
assert.strictEqual(chip(two).text, '2 connected');

// The server's rows.
const srv = new RemoteServer();
const seen = [];
srv.on('clients-changed', (r) => seen.push(r));
const ws = () => ({ readyState: 1, _authenticated: true, _clientPlatform: 'web', send() {} });
const a = ws(); a._operatorCall = 'W9XYZ';
srv._clients.add(a);
srv._broadcastClientsList();
assert.deepStrictEqual(seen.pop(), [{ name: 'A web browser', call: 'W9XYZ', guest: false, keyed: false }]);
srv._pttActive = true; srv._pttOwnerWs = a;
srv._broadcastClientsList();
assert.strictEqual(seen.pop()[0].keyed, true);
srv._pttActive = false;
srv._clients.clear();
srv._broadcastClientsList();
assert.deepStrictEqual(seen.pop(), [], 'the last one leaving clears the chip');
assert.deepStrictEqual(srv.connectedRows(), []);

// A page's word for who it is: a callsign or nothing, and never from a guest.
assert.strictEqual(RemoteServer.operatorCallFrom({ call: 'w9xyz' }, false), 'W9XYZ');
assert.strictEqual(RemoteServer.operatorCallFrom({ call: '<b>hi' }, false), '');
assert.strictEqual(RemoteServer.operatorCallFrom({}, false), '');
assert.strictEqual(RemoteServer.operatorCallFrom({ call: 'W9XYZ' }, true), '');

// Wiring.
const main = read('main.js');
assert.ok(/remoteServer\.on\('clients-changed'/.test(main));
assert.ok(read('renderer/index.html').includes('id="echocat-clients-chip"'));
const sw = main.slice(main.indexOf('function switchProfile('), main.indexOf('let _profileSwitchRelaunchPending'));
assert.ok(sw.indexOf('keepStationPort(call)') > 0 && sw.indexOf('keepStationPort(call)') < sw.indexOf('commitProfileSwitch('), 'the port is carried over before the settings gate closes');
assert.ok(sw.indexOf("takeOverPass('desktop')") > 0 && sw.indexOf("takeOverPass('desktop')") < sw.indexOf('commitProfileSwitch('), 'a guest is paused before the settings are saved');
assert.ok(!/_cwPollResumeTimer = null;\s*cat\.resumePolling/.test(main), 'a key-up timer that outlives the CAT link must not throw: its error box held up the operator switch');
console.log('connected-chip: all passed');
