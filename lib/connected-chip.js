// lib/connected-chip.js: the main window's "someone is connected" chip.
//
// Whoever is on ECHOCAT (a Guest Pass guest, a friend using an operator's
// password, the owner's own phone) can move the dial and key the radio, and
// the person at the desk saw nothing but a small dot inside Settings.
// lib/remote-server.js emits 'clients-changed' with the connected devices;
// this turns them into the chip's words.
//
// rows: [{ name, call, guest, keyed }]
//   call   a guest's on-air call, or the operator picked on ECHOCAT Web, or ''
//   keyed  this device holds PTT
//
// Pure, dual-mode: `require` in the tests, `window.ConnectedChip` in the app.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ConnectedChip = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function who(r) { return String((r && (r.call || r.name)) || 'A device'); }

  function line(r) {
    var call = String(r.call || ''), name = String(r.name || '');
    var parts = [call && name ? call + ' (' + name + ')' : who(r)];
    if (r.guest) parts.push('Guest Pass');
    if (r.keyed) parts.push('transmitting');
    return parts.join(', ');
  }

  /** { show, text, tx, title }: the chip for these connected devices. */
  function chip(rows) {
    var list = (Array.isArray(rows) ? rows : []).filter(Boolean);
    if (!list.length) return { show: false, text: '', tx: false, title: '' };
    var keyed = list.filter(function (r) { return r.keyed; })[0];
    var text = keyed ? who(keyed) + ' transmitting'
      : list.length === 1 ? who(list[0]) + ' connected'
        : list.length + ' connected';
    return { show: true, text: text, tx: !!keyed, title: 'Connected through ECHOCAT:\n' + list.map(line).join('\n') };
  }

  return { chip: chip };
});
