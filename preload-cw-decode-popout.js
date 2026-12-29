const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  getSettings: () => ipcRenderer.invoke('get-settings'),
  setAlwaysOnTop: (on) => ipcRenderer.send('cw-decode-set-always-on-top', on),
  // macOS microphone permission (lib/mac-mic-access.js; main decides, off macOS a no-op).
  macMicCaptureStart: (surface) => ipcRenderer.invoke('mac-mic-capture-start', surface),
  minimize: () => ipcRenderer.send('cw-decode-popout-minimize'),
  maximize: () => ipcRenderer.send('cw-decode-popout-maximize'),
  close: () => ipcRenderer.send('cw-decode-popout-close'),
});
