// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
'use strict';
// Guest Passes made and checked on THIS computer, without POTACAT Cloud, for a
// shack reached through its owner's own network, VPN or reverse proxy.
//
// A local pass has the same profile a Cloud pass has, so everything that
// enforces one is unchanged: lib/pass-enforcement.js (class, power, expiry),
// the lease (the guest's call on the air), take-back and cancel. This file only
// replaces what Cloud did: issue, look up, check, cancel.
//
// The link is https://<shack>/#pass=<code>.<secret>. The secret is 256 random
// bits and sits in the fragment, so it reaches no proxy log. Only its SHA-256 is
// stored, which is why a link can be shown once and never again. There is no
// account behind it: the OWNER vouches for the callsign, and whoever has the
// link operates as that call.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { isLocalPassCode } = require('./guest-pass');

const SECRET_RE = /^[a-f0-9]{64}$/;
const CLASSES = ['tech', 'general', 'extra'];
const MAX_MS = 30 * 24 * 3600 * 1000;
const MIN_MS = 60 * 1000;
const KEEP_OVER_MS = 30 * 24 * 3600 * 1000; // an ended pass stays in the list this long

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();
const fail = (error) => ({ error });

/** 'radio.example.com' or a pasted page address -> 'https://radio.example.com'; '' when unusable. */
function cleanAddress(input) {
  let s = String(input || '').trim();
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && u.hostname && !u.username && !u.password ? u.origin : '';
  } catch { return ''; }
}

function cleanCall(v) { return String(v || '').toUpperCase().trim(); }

function randomLetters(n) {
  let s = '';
  for (let i = 0; i < n; i++) s += String.fromCharCode(97 + crypto.randomInt(26));
  return s;
}

class LocalPasses {
  /** @param {{file: string, now?: () => number, log?: (m: string) => void}} opts */
  constructor(opts) {
    this._file = opts.file;
    this._now = opts.now || Date.now;
    this._log = opts.log || (() => {});
    this._rows = [];
    try {
      const j = JSON.parse(fs.readFileSync(this._file, 'utf-8'));
      if (Array.isArray(j.passes)) this._rows = j.passes.filter((p) => p && isLocalPassCode(p.code) && p.secretHash);
    } catch (err) {
      if (err && err.code !== 'ENOENT') this._unreadable = true;
      if (this._unreadable) this._log('[pass] local passes could not be read: ' + (err.message || err));
    }
  }

  _save(rows) {
    // Written first, adopted after: a failed write never leaves a pass that
    // works until the next restart, or a cancel that is forgotten by it.
    fs.mkdirSync(path.dirname(this._file), { recursive: true });
    const tmp = this._file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ passes: rows }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this._file);
    this._rows = rows;
  }

  _find(code) {
    const c = String(code || '').toLowerCase();
    return this._rows.find((p) => p.code === c) || null;
  }

  _status(p) {
    const now = this._now();
    if (p.cancelledAt) return 'revoked';
    if (Date.parse(p.expires_at) <= now) return 'expired';
    if (p.starts_at && Date.parse(p.starts_at) > now) return 'scheduled';
    return 'active';
  }

  _shape(p) {
    return {
      code: p.code, owner_callsign: p.owner_callsign, guest_callsign: p.guest_callsign,
      station_callsign: p.guest_callsign, operator_callsign: p.guest_callsign, control_operator_callsign: null,
      privilege_class: p.privilege_class, max_power_w: p.max_power_w, allowed_modes: null,
      starts_at: p.starts_at || null, expires_at: p.expires_at, is_anonymous: false, allow_anonymous: false,
      status: this._status(p), local: true,
    };
  }

  /**
   * Make a pass. body: what the Share My Rig form sends Cloud (operator_callsign,
   * privilege_class, max_power_w, duration_seconds or starts_at + expires_at).
   * @returns {{error: string}|object} the pass with share_url (the only time the secret is available)
   */
  issue(body, { address, ownerCall } = {}) {
    const b = body || {};
    const base = cleanAddress(address);
    if (!base) return fail('Enter the https:// address your guest will open.');
    const guest = cleanCall(b.operator_callsign);
    if (!/^(?=.*[0-9])(?=.*[A-Z])[A-Z0-9/]{3,15}$/.test(guest)) return fail('Enter your guest\'s callsign. It goes on the air while they operate.');
    if (!CLASSES.includes(b.privilege_class)) return fail('Pick a license class.');
    const watts = Number(b.max_power_w);
    if (!(Number.isFinite(watts) && watts >= 1 && watts <= 1500)) return fail('Pick a power from 1 to 1500 W.');
    const now = this._now();
    let start = now, end;
    if (b.starts_at || b.expires_at) { start = Date.parse(b.starts_at); end = Date.parse(b.expires_at); }
    else end = now + Number(b.duration_seconds) * 1000;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return fail('Pick how long the pass lasts.');
    if (end <= now) return fail('The end time has already passed.');
    if (end - start < MIN_MS || end - start > MAX_MS) return fail('A pass lasts from 1 minute to 30 days.');

    let code;
    do { code = `local-${randomLetters(6)}-${randomLetters(6)}`; } while (this._find(code));
    const secret = crypto.randomBytes(32).toString('hex');
    const row = {
      code, secretHash: sha256(secret).toString('hex'), owner_callsign: cleanCall(ownerCall), guest_callsign: guest,
      privilege_class: b.privilege_class, max_power_w: Math.floor(watts),
      starts_at: start > now ? new Date(start).toISOString() : null, expires_at: new Date(end).toISOString(),
      createdAt: new Date(now).toISOString(), cancelledAt: null,
    };
    const over = (p) => (p.cancelledAt ? Date.parse(p.cancelledAt) : Date.parse(p.expires_at));
    this._save([row, ...this._rows.filter((p) => over(p) > now - KEEP_OVER_MS)]);
    return { ...this._shape(row), share_url: `${base}/#pass=${code}.${secret}` };
  }

  list() { return this._rows.map((p) => this._shape(p)); }

  /** Has this station lent itself out this way (a pass is on the list, even an
   *  ended one)? A list that cannot be read counts as yes: the safe answer. */
  any() { return this._rows.length > 0 || !!this._unreadable; }

  /** @returns {{revoked: true}|{error: string}} */
  revoke(code) {
    const p = this._find(code);
    if (!p) return fail('That pass is not on this computer.');
    if (!p.cancelledAt) this._save(this._rows.map((x) => (x === p ? { ...x, cancelledAt: new Date(this._now()).toISOString() } : x)));
    return { revoked: true };
  }

  /** Cloud's answer to "what is this pass" for a local code, as {status, body}; null = not a local code. */
  lookup(code) {
    if (!isLocalPassCode(code)) return null;
    const p = this._find(code);
    if (!p) return { status: 404, body: { error: 'not_found' } };
    const st = this._status(p);
    if (st === 'active') return { status: 200, body: this._shape(p) };
    const over = {
      revoked: { reason: 'cancelled', at: p.cancelledAt },
      expired: { reason: 'expired', at: p.expires_at },
      scheduled: { reason: 'not_started', at: p.starts_at },
    }[st];
    return { status: 410, body: { error: 'pass_over', ...over } };
  }

  /** The guest's credential, answered as lib/pass-validate.js answers for Cloud. */
  validate(code, secret) {
    const p = this._find(code);
    const good = p && SECRET_RE.test(String(secret || ''))
      && crypto.timingSafeEqual(sha256(secret), Buffer.from(p.secretHash, 'hex'));
    // A wrong secret and an unknown code answer alike.
    if (!good) return { code: null, notValid: true, reason: 'unknown', at: null };
    const r = this.lookup(code);
    return r.status === 200 ? r.body : { code: null, notValid: true, reason: r.body.reason, at: r.body.at };
  }
}

module.exports = { LocalPasses, cleanAddress };
