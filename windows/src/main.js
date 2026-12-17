'use strict';

const path = require('path');
const { execFile } = require('child_process');
const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, shell, clipboard, dialog } = require('electron');
const QRCode = require('qrcode');

const { AudioHost } = require('./audio-host');
const { AudioClient } = require('./audio-client');
const { TunnelManager } = require('./tunnel');
const { allowFirewallPorts, checkFirewallRuleExists } = require('./network-utils');

// Resolve the profile before taking Electron's single-instance lock. Legacy
// Sound Sync and the Bluetooth edition both use the "Sound Sync" profile.
const product = 'Sound Sync Iris';
// A portable upgrade must never delegate its launch to an older tray process.
const profile = path.join(app.getPath('appData'), product, 'portable', app.getVersion());
require('node:fs').mkdirSync(profile, {recursive:true});
app.setName(product);
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setAppUserModelId('com.soundsync.iris.desktop');

let mainWindow = null;
let tray = null;
let isQuitting = false;

let background=false;
ipcMain.handle('app:behind',(_ev,enabled)=>{background=!!enabled});
ipcMain.handle('host:manage',(_ev,id,action,value)=>host.manage(id,action,value));
let host = null;
let client = null;
let tunnel = null;

function getEnginePath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'native', 'wasapi_engine.exe');
  }
  return path.join(__dirname, '..', 'native', 'wasapi_engine.exe');
}

function getWebPlayerPath() {
  return path.join(__dirname, '..', 'web-player', 'index.html');
}

function getIconPath() {
  return path.join(__dirname, '..', 'assets', 'iris.png');
}

function listAudioDevices() {
  return new Promise((resolve) => {
    execFile(getEnginePath(), ['--list-devices'], { timeout: 6000, windowsHide: true }, (err, stdout) => {
      if (err) {
        resolve({ renderDevices: [], captureDevices: [], error: err.message });
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (e) {
        resolve({ renderDevices: [], captureDevices: [], error: e.message });
      }
    });
  });
}

function sendToUI(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 640,
    minHeight: 500,
    title: product,
    icon: getIconPath(),
    backgroundColor: '#131116',
    frame: false,
    titleBarStyle: 'hidden',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: ['--iris-version=' + app.getVersion()],
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    mainWindow.focus();
  });

  mainWindow.on('close', (e) => {
    const active = (host && host.running) || (client && client.connected);
    if (!isQuitting && tray && active && background) {
      e.preventDefault();
      mainWindow.hide();
    } else {
      isQuitting = true;
    }
  });
}

function createTray() {
  try {
    const icon = nativeImage.createFromPath(getIconPath()).resize({ width: 16, height: 16 });
    tray = new Tray(icon);
    tray.setToolTip(product + ' ' + app.getVersion());
    const menu = Menu.buildFromTemplate([
      { label: 'Open Sound Sync Iris', click: () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } } },
      { type: 'separator' },
      {
        label: 'Quit Sound Sync Iris',
        click: async () => {
          isQuitting = true;
          await cleanupAll();
          app.quit();
        }
      }
    ]);
    tray.setContextMenu(menu);
    tray.on('double-click', () => {
      if (mainWindow) { mainWindow.show(); mainWindow.focus(); }
    });
  } catch {}
}

async function cleanupAll() {
  if (tunnel) await tunnel.stop();
  if (host) await host.stop();
  if (client) {
    client.stopScanning();
    await client.disconnect();
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    const enginePath = getEnginePath();
    const webPlayerPath = getWebPlayerPath();

    host = new AudioHost({ enginePath, webPlayerPath });
    client = new AudioClient({ enginePath });
    tunnel = new TunnelManager(path.join(app.getPath('userData'), 'bin-cache'));

    host.on('state', (s) => sendToUI('host:state', s));
    host.on('meter', (m) => sendToUI('host:meter', m));
    host.on('log', (l) => sendToUI('app:log', l));

    client.on('state', (s) => sendToUI('client:state', s));
    client.on('meter', (m) => sendToUI('client:meter', m));
    client.on('discovered', (list) => sendToUI('client:discovered', list));
    client.on('error', (err) => sendToUI('client:error', err));

    tunnel.on('status', (s) => sendToUI('tunnel:status', s));

    client.startScanning();

    createWindow();
    createTray();

    mainWindow.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    mainWindow.webContents.on('will-navigate',e=>e.preventDefault());
    host.on('state',s=>{tray?.setToolTip(s.running?'Sound Sync Iris • Broadcasting '+s.sourceMode:'Sound Sync Iris • Idle');if(!s.running&&tunnel.status!=='idle')tunnel.stop()});
    client.on('state',s=>{if(s.connected)tray?.setToolTip(s.micSending?'Sound Sync Iris • Microphone live':'Sound Sync Iris • Listening')});
  }).catch((err) => {
    dialog.showErrorBox('Sound Sync Startup Error', String(err && err.stack ? err.stack : err));
    app.quit();
  });
}

app.on('before-quit', async () => {
  isQuitting = true;
  await cleanupAll();
});

// Window Controls
ipcMain.handle('win:minimize', () => mainWindow && mainWindow.minimize());
ipcMain.handle('win:maximize', () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});
ipcMain.handle('win:close', () => mainWindow && mainWindow.close());
ipcMain.handle('win:quit', async () => {
  isQuitting = true;
  await cleanupAll();
  app.quit();
});

// Devices & Utilities
ipcMain.handle('audio:listDevices', () => listAudioDevices());
ipcMain.handle('app:makeQr', async (_ev, text) => {
  if (!text) return '';
  return QRCode.toDataURL(String(text), {
    margin: 2,
    width: 280,
    color: { dark: '#0f172a', light: '#f8fafc' }
  });
});
ipcMain.handle('app:copyText', (_ev, text) => {
  clipboard.writeText(String(text || ''));
  return true;
});
ipcMain.handle('app:openExternal', (_ev, url) => /^https:\/\//.test(url)?shell.openExternal(String(url)):false);
ipcMain.handle('app:checkFirewall', () => checkFirewallRuleExists());
ipcMain.handle('app:allowFirewall', () => allowFirewallPorts(48102, 48101, 48100, process.execPath));

// Host Controls
ipcMain.handle('host:getState', () => host.getState());
ipcMain.handle('host:start', async (_ev, opts) => {
  // Stop client mode if active to avoid audio feedback loop
  if (client && (client.connected||client.connecting)) await client.disconnect();
  try { return await host.start(opts); }
  catch (err) {
    if (err.code==='EADDRINUSE') throw Error('The broadcast port is in use. Quit the other Sound Sync copy from the tray and try again.');
    throw err;
  }
});
ipcMain.handle('host:stop', async () => {
  await tunnel.stop();
  return host.stop();
});
ipcMain.handle('host:updateSettings', (_ev, opts) => {
  if(opts.roomPin!==undefined&&tunnel.status!=='idle'&&opts.roomPin.trim().length<12)throw Error('Anywhere requires a 12-character room PIN');
  return host.updateSettings(opts);
});
ipcMain.handle('host:setClientControl', (_ev, { clientId, volume, muted }) =>
  host.setClientControl(clientId, { volume, muted })
);
ipcMain.handle('host:kickClient', (_ev, clientId) => host.kickClient(clientId));

// Tunnel (Anywhere Mode)
ipcMain.handle('tunnel:start', async (_event, route) => {
  if (!host.running) return {error:'Start a broadcast before enabling Anywhere.'};
  if(host.roomPin.length<12)return {error:'Use a room PIN of at least 12 characters for Anywhere.'};
  try {
    return await tunnel.start(host.wsPort,host.roomId,route==='lhr'?'lhr':'standard');
  } catch {
    return {error:tunnel.lastError||'Anywhere could not start. Local sharing is still available.'};
  }
});
ipcMain.handle('tunnel:stop', () => tunnel.stop());
ipcMain.handle('tunnel:getStatus', () => ({
  verified: tunnel.verified,
  status: tunnel.status,
  publicUrl: tunnel.publicUrl,
  wssUrl: tunnel.wssUrl,
  slug: tunnel.slug,
  error: tunnel.lastError
}));

// Client Controls
ipcMain.handle('client:getState', () => client.getState());
ipcMain.handle('client:connect', async (_ev, opts) => {
  if (host && host.running) {
    await tunnel.stop();
    await host.stop();
  }
  return client.connect(opts);
});
ipcMain.handle('client:disconnect', () => client.disconnect());
ipcMain.handle('client:setOptions', (_ev, opts) => client.setPlaybackOptions(opts));
ipcMain.handle('client:startMic', (_ev, captureDeviceId) => client.startMicSend(captureDeviceId));
ipcMain.handle('client:stopMic', () => client.stopMicSend());
ipcMain.handle('client:rescan', () => {
  client._probeLan();
  return Array.from(client.discoveredHosts.values());
});
