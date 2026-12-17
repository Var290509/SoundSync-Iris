'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function on(channel, cb) {
  const fn = (_ev, data) => cb(data);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
}

contextBridge.exposeInMainWorld('soundSync', {
  version: process.argv.find(a=>a.startsWith('--iris-version='))?.split('=')[1],
  win: {
    minimize: () => ipcRenderer.invoke('win:minimize'),
    maximize: () => ipcRenderer.invoke('win:maximize'),
    close: () => ipcRenderer.invoke('win:close'),
    quit: () => ipcRenderer.invoke('win:quit')
  },
  audio: {
    listDevices: () => ipcRenderer.invoke('audio:listDevices')
  },
  app: {
    behind: on=>ipcRenderer.invoke('app:behind',on),
    makeQr: (text) => ipcRenderer.invoke('app:makeQr', text),
    copyText: (text) => ipcRenderer.invoke('app:copyText', text),
    openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
    checkFirewall: () => ipcRenderer.invoke('app:checkFirewall'),
    allowFirewall: () => ipcRenderer.invoke('app:allowFirewall'),
    onLog: (cb) => on('app:log', cb)
  },
  host: {
    manage:(id,action,value)=>ipcRenderer.invoke('host:manage',id,action,value),
    getState: () => ipcRenderer.invoke('host:getState'),
    start: (opts) => ipcRenderer.invoke('host:start', opts),
    stop: () => ipcRenderer.invoke('host:stop'),
    updateSettings: (opts) => ipcRenderer.invoke('host:updateSettings', opts),
    setClientControl: (clientId, volume, muted) =>
      ipcRenderer.invoke('host:setClientControl', { clientId, volume, muted }),
    kickClient: (clientId) => ipcRenderer.invoke('host:kickClient', clientId),
    onState: (cb) => on('host:state', cb),
    onMeter: (cb) => on('host:meter', cb)
  },
  tunnel: {
    start: route => ipcRenderer.invoke('tunnel:start',route),
    stop: () => ipcRenderer.invoke('tunnel:stop'),
    getStatus: () => ipcRenderer.invoke('tunnel:getStatus'),
    onStatus: (cb) => on('tunnel:status', cb)
  },
  client: {
    getState: () => ipcRenderer.invoke('client:getState'),
    connect: (opts) => ipcRenderer.invoke('client:connect', opts),
    disconnect: () => ipcRenderer.invoke('client:disconnect'),
    setOptions: (opts) => ipcRenderer.invoke('client:setOptions', opts),
    startMic: (id) => ipcRenderer.invoke('client:startMic', id),
    stopMic: () => ipcRenderer.invoke('client:stopMic'),
    rescan: () => ipcRenderer.invoke('client:rescan'),
    onState: (cb) => on('client:state', cb),
    onMeter: (cb) => on('client:meter', cb),
    onDiscovered: (cb) => on('client:discovered', cb),
    onError: (cb) => on('client:error', cb)
  }
});
