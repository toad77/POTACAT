#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';
//
// Guest Passes made on this computer, without POTACAT Cloud (lib/local-pass.js):
//   1. issue / list / check / cancel, and what is kept on disk
//   2. PassEnforcement runs one with no request to Cloud, and ends it
//   3. the server: a guest's cookie signs in as the guest over a reverse proxy
//      and on the LAN, page and socket agreeing, and nothing a guest does (lose
//      the cookie, an ended pass, a password turned off) ends as the owner
//
// Run:  node test/local-pass-test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const WebSocket = require('ws');
const { LocalPasses, cleanAddress } = require('../lib/local-pass');
const { isLocalPassCode, extractGuestPassCode } = require('../lib/guest-pass');
const { PassEnforcement } = require('../lib/pass-enforcement');
const { RemoteServer } = require('../lib/remote-server');
const WebGate = require('../lib/echocat-web-gate');

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  ok  ' + name); }
  catch (err) { failed++; console.log('  FAIL ' + name + '\n      ' + (err && err.stack || err)); }
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-pass-'));
let n = 0;
const newFile = () => path.join(dir, `p${++n}.json`);
const T0 = Date.parse('2026-12-30T12:00:00Z');
const BODY = { operator_callsign: 'w9xyz', privilege_class: 'general', max_power_w: 50, duration_seconds: 3600 };
const OPTS = { address: 'https://radio.example.com', ownerCall: 'K1ABC' };
const split = (r) => { const m = /#pass=(.+)\.([a-f0-9]{64})$/.exec(r.share_url); return { code: m[1], secret: m[2] }; };

(async () => {
  console.log('the store');
  await check('a pass carries what the form asked for, and its link opens it', () => {
    const lp = new LocalPasses({ file: newFile(), now: () => T0 });
    const r = lp.issue(BODY, OPTS);
    const { code, secret } = split(r);
    assert.ok(r.share_url.startsWith('https://radio.example.com/#pass=local-'));
    const p = lp.validate(code, secret);
    assert.strictEqual(p.code, code);
    assert.deepStrictEqual([p.guest_callsign, p.owner_callsign, p.privilege_class, p.max_power_w], ['W9XYZ', 'K1ABC', 'general', 50]);
    assert.strictEqual(p.expires_at, '2026-12-30T13:00:00.000Z');
    assert.ok(isLocalPassCode(code) && WebGate.parsePassCookie(code + '.' + secret), 'fits the cookie');
    assert.strictEqual(extractGuestPassCode('otter-newt-mosaic-rooster') && isLocalPassCode('otter-newt-mosaic-rooster'), false);
  });
  await check('the secret is not on disk or in the list, and the pass survives a restart', () => {
    const file = newFile();
    const lp = new LocalPasses({ file, now: () => T0 });
    const { code, secret } = split(lp.issue(BODY, OPTS));
    assert.ok(!fs.readFileSync(file, 'utf-8').includes(secret));
    assert.ok(!/secret|hash/i.test(JSON.stringify(lp.list())));
    assert.strictEqual(new LocalPasses({ file, now: () => T0 }).validate(code, secret).code, code);
  });
  await check('a wrong secret and an unknown code answer alike', () => {
    const lp = new LocalPasses({ file: newFile(), now: () => T0 });
    const { code } = split(lp.issue(BODY, OPTS));
    const want = { code: null, notValid: true, reason: 'unknown', at: null };
    for (const s of ['0'.repeat(64), '', undefined, 'x']) assert.deepStrictEqual(lp.validate(code, s), want);
    assert.deepStrictEqual(lp.validate('local-aaaaaa-bbbbbb', '0'.repeat(64)), want);
  });
  await check('scheduled, active, expired, cancelled', () => {
    let now = T0;
    const file = newFile();
    const lp = new LocalPasses({ file, now: () => now });
    const { code, secret } = split(lp.issue({ ...BODY, duration_seconds: undefined, starts_at: '2026-12-30T14:00:00Z', expires_at: '2026-12-30T16:00:00Z' }, OPTS));
    assert.strictEqual(lp.validate(code, secret).reason, 'not_started');
    now = Date.parse('2026-12-30T15:00:00Z'); assert.strictEqual(lp.validate(code, secret).code, code);
    now = Date.parse('2026-12-30T16:00:00Z'); assert.strictEqual(lp.validate(code, secret).reason, 'expired');
    now = Date.parse('2026-12-30T15:00:00Z');
    assert.deepStrictEqual(lp.revoke(code), { revoked: true });
    assert.strictEqual(lp.validate(code, secret).reason, 'cancelled');
    assert.strictEqual(new LocalPasses({ file, now: () => now }).validate(code, secret).reason, 'cancelled', 'after a restart');
  });
  await check('bad input is refused in words, and nothing is saved', () => {
    const lp = new LocalPasses({ file: newFile(), now: () => T0 });
    const bad = [
      [{ ...BODY, operator_callsign: '' }, OPTS], [{ ...BODY, operator_callsign: 'BOB' }, OPTS],
      [{ ...BODY, privilege_class: 'novice' }, OPTS], [{ ...BODY, max_power_w: 0 }, OPTS], [{ ...BODY, max_power_w: 5000 }, OPTS],
      [{ ...BODY, duration_seconds: undefined }, OPTS], [{ ...BODY, duration_seconds: 31 * 86400 }, OPTS],
      [{ ...BODY, starts_at: '2026-12-29T00:00:00Z', expires_at: '2026-12-29T01:00:00Z' }, OPTS],
      [BODY, { ...OPTS, address: '' }], [BODY, { ...OPTS, address: 'http://radio.example.com' }],
    ];
    for (const [b, o] of bad) assert.ok(/ /.test(lp.issue(b, o).error || ''), JSON.stringify([b, o]));
    assert.strictEqual(lp.any(), false);
  });
  await check('the address is cut to its origin', () => {
    assert.strictEqual(cleanAddress(' radio.example.com/remote.html?x=1 '), 'https://radio.example.com');
    assert.strictEqual(cleanAddress('https://192.168.1.5:7300/'), 'https://192.168.1.5:7300');
    assert.strictEqual(cleanAddress('javascript:alert(1)'), '');
  });
  await check('a list that cannot be read keeps the proxy rule on', () => {
    const file = newFile(); fs.writeFileSync(file, '{broken');
    assert.strictEqual(new LocalPasses({ file }).any(), true);
  });

  console.log('PassEnforcement');
  const realFetch = globalThis.fetch;
  let cloudCalls = 0;
  globalThis.fetch = async () => { cloudCalls++; throw new Error('no network'); };
  await check('runs, limits and ends a local pass with no request to Cloud', async () => {
    const lp = new LocalPasses({ file: newFile() });
    const { code, secret } = split(lp.issue(BODY, OPTS));
    const pe = new PassEnforcement({ localLookup: (c) => lp.lookup(c), revalidateMs: 20 });
    let ended = null;
    pe.on('ended', (i) => { ended = i.reason; });
    await pe.loadPass(code, lp.validate(code, secret));
    assert.strictEqual(pe.getState(), 'active');
    assert.strictEqual(pe.onAirCallsign('K1ABC'), 'W9XYZ');
    assert.strictEqual(pe.interceptCatCommand({ type: 'tx_power', watts: 100 }).allowed, false, '100 W on a 50 W pass');
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual(pe.getState(), 'active', 'still good after re-reads');
    lp.revoke(code);
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual(ended, 'revoked');
    assert.strictEqual(cloudCalls, 0);
  });
  globalThis.fetch = realFetch;

  console.log('the server');
  const HOST = 'radio.example.com';
  const PROXY = { host: HOST, 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' };
  const PORT = 17391;
  async function withServer(requireToken, fn) {
    const lp = new LocalPasses({ file: newFile() });
    const rs = new RemoteServer();
    rs.setPassValidator((c, t) => (isLocalPassCode(c) ? lp.validate(c, t) : null));
    rs.setPassAuthCallback(async () => {});
    rs.setLocalPasses(lp);
    rs.start(PORT, requireToken ? 'sesame42' : '', { requireToken });
    await new Promise((r) => (rs.running && rs._server && rs._server.listening ? r() : setTimeout(r, 400)));
    const call = (method, p, headers, body) => new Promise((resolve, reject) => {
      const req = https.request({ host: '127.0.0.1', port: PORT, method, path: p, headers, rejectUnauthorized: false }, (res) => {
        let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d, headers: res.headers }));
      });
      req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
    });
    const page = async (h) => (/window\.__authMode="(\w+)"/.exec((await call('GET', '/', h)).body) || [])[1];
    const socket = (h) => new Promise((resolve) => {
      const ws = new WebSocket(`wss://127.0.0.1:${PORT}`, { rejectUnauthorized: false, headers: { origin: 'https://' + (h.host || HOST), ...h } });
      const got = { mode: null, ok: null };
      const done = () => { clearTimeout(t); ws.terminate(); resolve(got); };
      const t = setTimeout(done, 400);
      ws.on('message', (m) => {
        const j = JSON.parse(m);
        if (j.type === 'auth-mode') { got.mode = j.mode; ws.send(JSON.stringify({ type: 'hello', protocolVersion: 1, clientPlatform: 'web', clientVersion: 'test' })); }
        if (j.type === 'auth-ok') { got.ok = j; done(); }
      });
      ws.on('error', done);
    });
    const signIn = async (h, code, secret) => {
      const r = await call('POST', '/api/pass-gate', { origin: 'https://' + h.host, 'content-type': 'application/json', ...h }, { passCode: code, sessionId: secret });
      return { r, cookie: String((r.headers['set-cookie'] || [''])[0]).split(';')[0] };
    };
    try { await fn({ rs, lp, call, page, socket, signIn }); } finally { rs.stop(); await new Promise((r) => setTimeout(r, 100)); }
  }

  await check('over a proxy with the password on: guest by pass, password box without, ended pass is out', () => withServer(true, async (s) => {
    const { code, secret } = split(s.lp.issue(BODY, OPTS));
    const { r, cookie } = await s.signIn(PROXY, code, secret);
    assert.strictEqual(r.status, 200, r.body);
    assert.ok(/HttpOnly/.test(r.headers['set-cookie'][0]));
    const G = { ...PROXY, cookie };
    assert.strictEqual(await s.page(G), 'cookie');
    const w = await s.socket(G);
    assert.strictEqual(w.mode, 'cookie');
    assert.strictEqual(w.ok.passSession.maxPowerW, 50);
    assert.strictEqual(w.ok.passSession.ownerCallsign, 'K1ABC');
    // Without the cookie: the password, page and socket alike.
    assert.strictEqual(await s.page(PROXY), 'token');
    assert.deepStrictEqual(await s.socket(PROXY), { mode: 'token', ok: null });
    // Somebody else's page cannot ride it, nor plant one.
    assert.strictEqual((await s.socket({ ...G, origin: 'https://evil.example' })).ok, null);
    assert.strictEqual((await s.call('POST', '/api/pass-gate', { ...PROXY, origin: 'https://evil.example' }, { passCode: code, sessionId: secret })).status, 403);
    // Cancelled: at once, with no session running.
    s.lp.revoke(code);
    assert.strictEqual(await s.page(G), 'token');
    assert.deepStrictEqual(await s.socket(G), { mode: 'token', ok: null });
    const again = await s.signIn(PROXY, code, secret);
    assert.strictEqual(again.r.status, 404);
    assert.strictEqual(JSON.parse(again.r.body).reason, 'cancelled');
  }));

  await check('with the password off, neither a guest nor a stranger at the proxy is the owner', () => withServer(false, async (s) => {
    const LAN = { host: '192.168.1.5:7300' };
    assert.strictEqual(await s.page(PROXY), 'none', 'before any local pass: as it always was');
    const { code, secret } = split(s.lp.issue(BODY, OPTS));
    const { cookie } = await s.signIn(PROXY, code, secret);
    const w = await s.socket({ ...PROXY, cookie });
    assert.strictEqual(w.mode, 'cookie');
    assert.ok(w.ok.passSession, 'the guest is a guest');
    assert.strictEqual(await s.page(PROXY), 'token');
    assert.deepStrictEqual(await s.socket(PROXY), { mode: 'token', ok: null });
    assert.notStrictEqual((await s.call('GET', '/api/ptt/on', PROXY)).status, 200, 'no PTT over the proxy either');
    s.lp.revoke(code);
    assert.deepStrictEqual(await s.socket({ ...PROXY, cookie }), { mode: 'token', ok: null }, 'the ended pass');
    // The owner's own network is as it was.
    assert.strictEqual(await s.page(LAN), 'none');
    const own = await s.socket(LAN);
    assert.ok(own.mode === 'none' && own.ok && !own.ok.passSession, JSON.stringify(own));
  }));

  await check('a Cloud pass cookie away from the tunnel still means nothing', () => withServer(true, async (s) => {
    const cookie = `${WebGate.COOKIE_PASS}=otter-newt-mosaic-rooster.${'a'.repeat(64)}`;
    assert.strictEqual(await s.page({ ...PROXY, cookie }), 'token');
    assert.strictEqual((await s.socket({ ...PROXY, cookie })).mode, 'token');
  }));

  console.log('main.js wiring');
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf-8').replace(/\r\n/g, '\n');
  await check('local codes never reach Cloud, and a pass needs the password', () => {
    assert.ok(/if \(isLocalPassCode\(code\)\) return localPasses\.validate\(code, token\)/.test(main));
    assert.ok(/localLookup: \(code\) => localPasses\.lookup\(code\)/.test(main));
    assert.ok(/const uuid = local \? passQsoSaveLocal\(ctx, qsoData\) : passQsoOutbox\.add\(/.test(main), 'contacts');
    assert.ok(/function onOwnerIdleOffered\(session\) \{\n\s*if \(session && isLocalPassCode/.test(main), 'the radio-free notice');
    const issue = main.slice(main.indexOf("ipcMain.handle('local-pass-issue'"), main.indexOf("ipcMain.handle('local-pass-list'"));
    assert.ok(issue.indexOf('remoteRequireToken !== true') > 0 && issue.indexOf('remoteRequireToken !== true') < issue.indexOf('localPasses.issue('));
    assert.ok(/rs\.setLocalPasses\(localPasses\)/.test(main));
  });

  await check('ECHOCAT Web takes a pasted pass link in the password box (a proxy login drops the # part)', () => {
    const web = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'remote.js'), 'utf8');
    const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'remote.html'), 'utf8');
    const re = new RegExp(/LOCAL_PASS_RE = \/(.+)\/i;/.exec(web)[1], 'i');
    const link = 'https://radio.example.com/#pass=local-abcdef-ghijkl.' + 'a'.repeat(64);
    assert.strictEqual(re.exec(link)[1], 'local-abcdef-ghijkl');
    assert.ok(re.test(link + '\n') && re.test('#pass=' + link.split('#pass=')[1]));
    assert.ok(!re.test(link.slice(0, -1)) && !re.test('sesame42'));
    assert.ok(link.length <= Number(/id="token-input"[^>]*maxlength="(\d+)"/.exec(html)[1]), 'the box holds a whole link');
    assert.ok(/addEventListener\('paste'/.test(web) && /if \(tryPastedPass\(tokenInput\.value\)\) return;/.test(web));
  });

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
