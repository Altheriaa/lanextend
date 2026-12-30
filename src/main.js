'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  ipcMain,
  screen,
  clipboard,
  nativeImage,
  shell,
} = require('electron');
const QRCode = require('qrcode');
const { ConfigStore } = require('./config-store');
const {
  StreamServer,
  ENCODERS,
  normalizeConfig,
  probeFfmpeg,
  testCapture,
  cleanupOrphanFfmpeg,
  resolveFfmpegPath,
} = require('./stream-server');
const { getLanAddresses } = require('./network');

/* -------------------------------------------------------------------------- */
/* Optimasi beban: UI sederhana tidak butuh GPU → GPU UI 0% saat Gaming Mode.  */
/* -------------------------------------------------------------------------- */
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.setAppUserModelId('com.lanextend.host');

const RESOURCES_DIR = path.join(__dirname, '..', 'resources');
const HOST_UI = path.join(__dirname, 'host-ui', 'index.html');
const WEB_CLIENT_DIR = path.join(__dirname, 'web-client');

let mainWindow = null;
let tray = null;
let store = null;
let server = null;
let ffmpegInfo = null;
let ffmpegProbe = null;
let isQuitting = false;
let quitCleanupDone = false;
let logFile = null;
let pidFile = null;

/* --------------------------------- Logging -------------------------------- */

function log(line) {
  const msg = `[${new Date().toISOString()}] ${line}`;
  if (!app.isPackaged) console.log(msg);
  if (!logFile) return;
  fs.appendFile(logFile, `${msg}\n`, () => {});
}

function rotateLog() {
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 1024 * 1024) {
      fs.renameSync(logFile, `${logFile}.old`);
    }
  } catch (_) {
    /* ignore */
  }
}

/* --------------------------------- Status --------------------------------- */

function statusText() {
  if (!server || !server.running) return 'Offline';
  const n = server.viewerCount;
  return n === 0 ? 'Standby - Menunggu Mac' : `Streaming - ${n} Client`;
}

function pickAddress(addresses = getLanAddresses()) {
  const saved = store.get().address;
  if (saved && addresses.some((a) => a.address === saved)) return saved;
  const best = addresses.find((a) => !a.isVirtual) || addresses[0];
  return best ? best.address : '127.0.0.1';
}

function getStatus() {
  const s = server ? server.getStatus() : { running: false, viewers: 0, capturing: false, lastError: null };
  const port = server ? server.config.port : store.get().port;
  const address = pickAddress();
  return {
    ...s,
    port,
    address,
    url: s.running ? `http://${address}:${port}` : null,
    statusText: statusText(),
  };
}

function broadcastStatus() {
  const status = getStatus();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('host:status', status);
  updateTray(status);
}

/* ---------------------------------- Window -------------------------------- */

function createWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }

  mainWindow = new BrowserWindow({
    width: 440,
    height: 580,
    useContentSize: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    title: 'LanExtend Host',
    icon: nativeImage.createFromPath(path.join(RESOURCES_DIR, 'icon.png')),
    backgroundColor: '#0b0e14',
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0b0e14', symbolColor: '#9aa4b2', height: 36 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  mainWindow.setMenu(null);
  mainWindow.loadFile(HOST_UI);
  mainWindow.once('ready-to-show', () => mainWindow && mainWindow.show());

  // Tombol X saat server aktif = Gaming Mode (jendela dihancurkan, server tetap jalan).
  mainWindow.on('close', () => {
    if (!isQuitting && server && server.running) maybeShowTrayHint();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault());
}

/** Pola Destroy-Window-on-Tray: renderer Chromium benar-benar dimatikan. */
function enterGamingMode() {
  if (!server || !server.running) {
    return { ok: false, error: 'Start Host dulu sebelum masuk Gaming Mode.' };
  }
  maybeShowTrayHint();
  const win = mainWindow;
  mainWindow = null;
  if (win && !win.isDestroyed()) setImmediate(() => win.destroy());
  log('Masuk Gaming Mode (jendela UI dihancurkan)');
  return { ok: true };
}

function maybeShowTrayHint() {
  if (!tray || store.get().trayHintShown) return;
  try {
    tray.displayBalloon({
      iconType: 'info',
      title: 'LanExtend tetap berjalan',
      content: 'Server aktif di System Tray. Klik ikon tray untuk membuka pengaturan.',
    });
  } catch (_) {
    /* ignore */
  }
  store.set({ trayHintShown: true });
}

/* ----------------------------------- Tray --------------------------------- */

function trayImage(live) {
  const img = nativeImage.createFromPath(path.join(RESOURCES_DIR, live ? 'tray-live.png' : 'tray-idle.png'));
  return img.isEmpty() ? nativeImage.createFromPath(path.join(RESOURCES_DIR, 'icon.png')).resize({ width: 16 }) : img;
}

let trayLive = null;
function updateTray(status = getStatus()) {
  if (!tray) return;
  const live = status.running && status.viewers > 0;
  if (live !== trayLive) {
    tray.setImage(trayImage(live));
    trayLive = live;
  }
  tray.setToolTip(`LanExtend — ${status.statusText}${status.url ? `\n${status.url}` : ''}`);
  const menu = Menu.buildFromTemplate([
    { label: `Status: ${status.statusText}`, enabled: false },
    ...(status.lastError ? [{ label: `⚠ ${status.lastError.slice(0, 60)}`, enabled: false }] : []),
    { type: 'separator' },
    { label: 'Buka Pengaturan', click: () => createWindow() },
    status.running
      ? { label: 'Stop Host', click: () => stopHost() }
      : { label: 'Start Host', click: () => startHost(store.get()) },
    {
      label: 'Salin URL Client',
      enabled: !!status.url,
      click: () => status.url && clipboard.writeText(status.url),
    },
    { type: 'separator' },
    { label: 'Keluar', click: () => quitApp() },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  tray = new Tray(trayImage(false));
  tray.on('click', () => createWindow());
  tray.on('double-click', () => createWindow());
  updateTray();
}

/* ------------------------------- Host control ------------------------------ */

async function startHost(rawConfig = {}) {
  const cfg = normalizeConfig({ ...store.get(), ...rawConfig });
  const partial = { ...cfg };
  if (rawConfig.address) partial.address = rawConfig.address;
  store.set(partial);

  if (server) {
    await server.stop();
    server = null;
  }

  const instance = new StreamServer({
    config: cfg,
    ffmpegPath: resolveFfmpegPath(),
    webClientDir: WEB_CLIENT_DIR,
    pidFile,
    onViewerCountChange: () => broadcastStatus(),
    onError: (message) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('host:error', message);
    },
    onStateChange: () => broadcastStatus(),
    onLog: log,
  });

  try {
    await instance.start();
    server = instance;
    log(`Host aktif: ${JSON.stringify(cfg)}`);
    broadcastStatus();
    return { ok: true, status: getStatus() };
  } catch (err) {
    log(`Gagal start host: ${err.message}`);
    broadcastStatus();
    return { ok: false, error: err.message, status: getStatus() };
  }
}

async function stopHost() {
  if (server) {
    const s = server;
    server = null;
    await s.stop();
  }
  broadcastStatus();
  return { ok: true, status: getStatus() };
}

function quitApp() {
  isQuitting = true;
  app.quit();
}

/* ---------------------------------- System -------------------------------- */

function getDisplays() {
  const primaryId = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d, index) => ({
    index,
    id: d.id,
    label: d.label || '',
    width: Math.round(d.size.width * d.scaleFactor),
    height: Math.round(d.size.height * d.scaleFactor),
    x: d.bounds.x,
    y: d.bounds.y,
    scale: Math.round(d.scaleFactor * 100),
    refresh: Math.round(d.displayFrequency || 0),
    primary: d.id === primaryId,
  }));
}

function getFfmpegInfo(refresh = false) {
  if (refresh || !ffmpegProbe) {
    ffmpegProbe = probeFfmpeg(resolveFfmpegPath())
      .then((info) => {
        ffmpegInfo = info;
        log(`FFmpeg probe: ${info.message} (${info.path})`);
        return info;
      })
      .catch((err) => {
        ffmpegInfo = { found: false, message: err.message };
        return ffmpegInfo;
      });
  }
  return ffmpegProbe;
}

function addFirewallRule(port) {
  const p = normalizeConfig({ port }).port;
  const inner =
    "Remove-NetFirewallRule -DisplayName 'LanExtend Local Server' -ErrorAction SilentlyContinue; " +
    `New-NetFirewallRule -DisplayName 'LanExtend Local Server' -Direction Inbound -Protocol TCP -LocalPort ${p} -Profile Private -Action Allow`;
  const encoded = Buffer.from(inner, 'utf16le').toString('base64');
  const outer = `Start-Process powershell -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList '-NoProfile','-EncodedCommand','${encoded}'`;
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-Command', outer], { windowsHide: true }, (err) => {
      if (err) resolve({ ok: false, message: 'Dibatalkan atau gagal (butuh izin Administrator).' });
      else
        resolve({
          ok: true,
          message: `Aturan firewall port ${p} (Private) ditambahkan. Pastikan profil jaringan = Private.`,
        });
    });
  });
}

/* ------------------------------------ IPC --------------------------------- */

function registerIpc() {
  ipcMain.handle('host:get-system-info', () => {
    const displays = getDisplays();
    const config = store.get();
    // Pada pemakaian pertama (belum ada config.json), pilih otomatis monitor sekunder jika ada.
    if (!fs.existsSync(store.file)) {
      const secondary = displays.find((d) => !d.primary);
      config.outputIndex = secondary ? secondary.index : displays.length ? 0 : 1;
    }
    return {
      displays,
      addresses: getLanAddresses(),
      config,
      status: getStatus(),
      encoders: Object.entries(ENCODERS).map(([key, e]) => ({ key, label: e.label })),
      ffmpeg: ffmpegInfo,
      version: app.getVersion(),
    };
  });
  ipcMain.handle('host:get-ffmpeg-info', (_e, refresh) => getFfmpegInfo(!!refresh));
  ipcMain.handle('host:generate-qr', (_e, url) =>
    QRCode.toDataURL(String(url || ''), {
      margin: 1,
      width: 240,
      errorCorrectionLevel: 'M',
      color: { dark: '#0b0e14', light: '#ffffff' },
    })
  );
  ipcMain.handle('host:start', (_e, config) => startHost(config || {}));
  ipcMain.handle('host:stop', () => stopHost());
  ipcMain.handle('host:gaming-mode', () => enterGamingMode());
  ipcMain.handle('host:test-capture', (_e, config) => testCapture(config || store.get(), resolveFfmpegPath()));
  ipcMain.handle('host:save-config', (_e, partial) => {
    const allowed = {};
    if (partial && typeof partial.address === 'string') allowed.address = partial.address;
    const next = store.set(allowed);
    broadcastStatus();
    return next;
  });
  ipcMain.handle('host:copy', (_e, text) => {
    clipboard.writeText(String(text || ''));
    return true;
  });
  ipcMain.handle('host:open-url', (_e, url) => {
    if (/^https?:\/\//.test(String(url))) shell.openExternal(String(url));
    return true;
  });
  ipcMain.handle('host:add-firewall', (_e, port) => addFirewallRule(port));
}

/* --------------------------------- Lifecycle ------------------------------ */

function bootstrap() {
  store = new ConfigStore(app.getPath('userData'));
  logFile = path.join(app.getPath('userData'), 'lanextend.log');
  pidFile = path.join(app.getPath('userData'), 'ffmpeg.pid');
  rotateLog();

  registerIpc();

  app.whenReady().then(async () => {
    const killed = await cleanupOrphanFfmpeg(pidFile);
    if (killed) log('Membersihkan ffmpeg.exe sisa sesi sebelumnya');
    createTray();
    createWindow();
    getFfmpegInfo();

    const notifyDisplays = () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('host:displays-changed');
    };
    screen.on('display-added', notifyDisplays);
    screen.on('display-removed', notifyDisplays);
    screen.on('display-metrics-changed', notifyDisplays);
  });

  app.on('second-instance', () => createWindow());

  // Jangan quit saat semua jendela tertutup bila server masih aktif (Gaming Mode).
  app.on('window-all-closed', () => {
    if (isQuitting) return;
    if (server && server.running) return;
    quitApp();
  });

  app.on('before-quit', (e) => {
    isQuitting = true;
    if (server && !quitCleanupDone) {
      e.preventDefault();
      const s = server;
      server = null;
      s.stop()
        .catch(() => {})
        .finally(() => {
          quitCleanupDone = true;
          app.quit();
        });
    }
  });

  app.on('will-quit', () => {
    if (tray) {
      tray.destroy();
      tray = null;
    }
  });

  const killFfmpegSync = () => {
    if (server) server.killSync();
  };
  process.on('exit', killFfmpegSync);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      killFfmpegSync();
      quitApp();
    });
  }
  process.on('uncaughtException', (err) => {
    log(`uncaughtException: ${err && err.stack ? err.stack : err}`);
  });
  process.on('unhandledRejection', (err) => {
    log(`unhandledRejection: ${err && err.stack ? err.stack : err}`);
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  bootstrap();
}
