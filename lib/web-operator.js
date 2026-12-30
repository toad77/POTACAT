// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// Who is operating this ECHOCAT Web page. The address may name an operator:
//   https://shack.example:7300/?op=W9XYZ
// so every ham in the shack (or a friend coming in through the owner's own
// reverse proxy) keeps one bookmark and logs into their own logbook. It only
// picks from the operators set up on the desktop (S2C `operators`,
// lib/log-as.js does the logging). It is a choice, NOT a sign-in: whoever may
// open the page may pick any operator, exactly as with the chooser.
//
// Pure, dual-mode: `require` in the tests, `window.WebOperator` in ECHOCAT Web.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WebOperator = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function norm(c) { return String(c || '').toUpperCase().trim(); }

  /** The callsign ?op= asks for, or '' (none, or not a callsign: the same shape Add operator takes). */
  function fromQuery(search) {
    var call = '';
    try { call = norm(new URLSearchParams(String(search || '')).get('op')); } catch (e) { return ''; }
    return /^[A-Z0-9/]{3,12}$/.test(call) ? call : '';
  }

  /**
   * What the asked-for callsign means on this desktop:
   *   { call: '' }     the active operator (or nobody asked)
   *   { call: 'X' }    another operator set up there
   *   { call: '', error } not set up there: the page must say so, because
   *                    contacts would go to the active operator
   */
  function resolve(asked, ctx) {
    var call = norm(asked);
    var active = norm(ctx && ctx.active);
    var station = norm(ctx && ctx.stationCall);
    if (!call || call === (active || station)) return { call: '' };
    var known = ((ctx && ctx.profiles) || []).map(norm);
    if (known.indexOf(call) >= 0) return { call: call };
    return {
      call: '',
      error: call + ' is not an operator on this shack. Contacts are logged for ' + (active || station || 'the active operator') +
        '. Add ' + call + ' on the desktop: Settings > Summary > Add operator.',
    };
  }

  /** {MYCALL} / {mycallsign} for the chosen operator; left for the desktop to fill when none is chosen. */
  function fillMyCall(text, call) {
    var c = norm(call);
    return c ? String(text || '').replace(/\{(mycall|mycallsign)\}/gi, function () { return c; }) : String(text || '');
  }

  return { fromQuery: fromQuery, resolve: resolve, fillMyCall: fillMyCall };
});
