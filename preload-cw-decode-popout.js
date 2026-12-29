const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  getSettings: () => ipcRenderer.invoke('get-settings'),
  setAlwaysOnTop: (on) => ipcRenderer.send('cw-decode-set-always-on-top', on),
  // macOS microphone permission (lib/mac-mic-access.js; main decides, off macOS a no-op).
  macMicCaptureStart: (surface) => ipcRenderer.invoke('mac-mic-capture-start', surface),
  // Macros: the main window owns them, fills in {call} and the rest, and sends.
  macrosWanted: () => ipcRenderer.send('cw-decode-macros-wanted'),
  onMacros: (cb) => ipcRenderer.on('cw-decode-macros', (_e, list) => cb(list)),
  sendCw: (text) => ipcRenderer.send('cw-decode-send', text),
  cwCancel: () => ipcRenderer.send('cw-cancel'),
  onNotice: (cb) => ipcRenderer.on('cw-decode-notice', (_e, message) => cb(message)),
  cwSetWpm: (wpm) => ipcRenderer.send('cw-set-wpm', wpm),
  onCwWpmChanged: (cb) => ipcRenderer.on('cw-wpm-changed', (_e, wpm) => cb(wpm)),
  clipWanted: () => ipcRenderer.invoke('cw-decode-clip-wanted'),
  onClipWanted: (cb) => ipcRenderer.on('cw-decode-clip', (_e, on) => cb(on)),
  saveClip: (wav) => ipcRenderer.invoke('cw-decode-save-clip', wav),
  minimize: () => ipcRenderer.send('cw-decode-popout-minimize'),
  maximize: () => ipcRenderer.send('cw-decode-popout-maximize'),
  close: () => ipcRenderer.send('cw-decode-popout-close'),
});
