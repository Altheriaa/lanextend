'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('hostAPI', {
  getSystemInfo: () => ipcRenderer.invoke('host:get-system-info'),
  getFfmpegInfo: (refresh = false) => ipcRenderer.invoke('host:get-ffmpeg-info', refresh),
  generateQR: (url) => ipcRenderer.invoke('host:generate-qr', url),
  startHost: (config) => ipcRenderer.invoke('host:start', config),
  stopHost: () => ipcRenderer.invoke('host:stop'),
  enterGamingMode: () => ipcRenderer.invoke('host:gaming-mode'),
  testCapture: (config) => ipcRenderer.invoke('host:test-capture', config),
  saveConfig: (partial) => ipcRenderer.invoke('host:save-config', partial),
  copyText: (text) => ipcRenderer.invoke('host:copy', text),
  openUrl: (url) => ipcRenderer.invoke('host:open-url', url),
  addFirewallRule: (port) => ipcRenderer.invoke('host:add-firewall', port),
  onStatusUpdate: (callback) => subscribe('host:status', callback),
  onError: (callback) => subscribe('host:error', callback),
  onDisplaysChanged: (callback) => subscribe('host:displays-changed', callback),
});
