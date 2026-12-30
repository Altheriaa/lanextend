'use strict';

/**
 * stream-server.js — Express (static Web Client) + WebSocket (H.264 biner) + FFmpeg manager.
 * Modul ini sengaja tidak bergantung pada Electron agar bisa diuji terpisah:
 *   node scripts/smoke-test.js
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execFile } = require('child_process');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const { H264Splitter } = require('./h264-splitter');
const { isLanAddress } = require('./network');

const MAX_BUFFERED_BYTES = 512 * 1024; // Backpressure guard (Anti-Lag Buffer Guard)
const KILL_TIMEOUT_MS = 1500; // SIGTERM → SIGKILL fallback
const HEARTBEAT_MS = 2000;
const MAX_RESTARTS = 3;

/* ------------------------------------------------------------------ */
/* FFmpeg path & argumen                                               */
/* ------------------------------------------------------------------ */

/**
 * Dev: resources/bin/ffmpeg.exe (jika ada) → `ffmpeg` dari PATH.
 * Production (.exe): process.resourcesPath/bin/ffmpeg.exe jika ada.
 */
function resolveFfmpegPath() {
  const candidates = [];
  if (process.env.LANEXTEND_FFMPEG) candidates.push(process.env.LANEXTEND_FFMPEG);
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'bin', 'ffmpeg.exe'));
  candidates.push(path.join(__dirname, '..', 'resources', 'bin', 'ffmpeg.exe'));
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c)) return c;
    } catch (_) {
      /* ignore */
    }
  }
  return process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
}

const ENCODERS = {
  cpu: {
    label: 'CPU Ultrafast (libx264)',
    codec: 'libx264',
    pixFmt: 'yuv420p',
    args: ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-profile:v', 'baseline', '-bf', '0'],
  },
  qsv: {
    label: 'Intel QuickSync (h264_qsv)',
    codec: 'h264_qsv',
    pixFmt: 'nv12',
    args: ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-low_power', '1', '-bf', '0'],
  },
  nvenc: {
    label: 'NVIDIA NVENC (h264_nvenc)',
    codec: 'h264_nvenc',
    pixFmt: 'yuv420p',
    args: ['-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'ull', '-zerolatency', '1', '-bf', '0'],
  },
  amf: {
    label: 'AMD AMF (h264_amf)',
    codec: 'h264_amf',
    pixFmt: 'nv12',
    args: ['-c:v', 'h264_amf', '-usage', 'ultralowlatency', '-quality', 'speed', '-bf', '0'],
  },
};

function normalizeConfig(cfg = {}) {
  const fps = [15, 20, 30].includes(Number(cfg.fps)) ? Number(cfg.fps) : 20;
  const encoder = ENCODERS[cfg.encoder] ? cfg.encoder : 'cpu';
  const bitrate = Math.min(4000, Math.max(1500, Math.round(Number(cfg.bitrate) || 2500)));
  const port = Math.min(65535, Math.max(1024, Math.round(Number(cfg.port) || 3000)));
  const outputIndex = Math.min(15, Math.max(0, Math.round(Number(cfg.outputIndex) || 0)));
  return { fps, encoder, bitrate, port, outputIndex };
}

function buildCaptureInputArgs({ outputIndex, fps }) {
  return [
    '-f', 'lavfi',
    '-i', `ddagrab=output_idx=${outputIndex}:framerate=${fps}:draw_mouse=1,hwdownload,format=bgra`,
  ];
}

function buildEncoderArgs({ encoder, fps, bitrate }) {
  const enc = ENCODERS[encoder] || ENCODERS.cpu;
  const args = [
    ...enc.args,
    '-pix_fmt', enc.pixFmt,
    '-g', String(fps),
    '-b:v', `${bitrate}k`,
    '-maxrate', `${Math.round(bitrate * 1.2)}k`,
    '-bufsize', `${Math.round(bitrate * 0.6)}k`,
  ];
  // Pastikan SPS/PPS ikut di setiap keyframe (penting untuk client yang join di tengah).
  if (encoder !== 'cpu') args.push('-bsf:v', 'dump_extra');
  return args;
}

function buildFfmpegArgs(config) {
  const c = normalizeConfig(config);
  return [
    '-hide_banner',
    '-nostdin',
    '-loglevel', 'warning',
    ...buildCaptureInputArgs(c),
    '-an',
    ...buildEncoderArgs(c),
    '-flush_packets', '1',
    '-f', 'h264',
    'pipe:1',
  ];
}

/** Ringkas pesan error FFmpeg menjadi satu baris yang mudah dipahami. */
function summarizeFfmpegError(lines, config) {
  const text = lines.join('\n');
  if (/No such filter: 'ddagrab'|Unknown filter|Filter not found.*ddagrab/i.test(text)) {
    return 'FFmpeg tidak mendukung filter ddagrab. Gunakan FFmpeg 6.0+ (build Windows).';
  }
  if (/output_idx|Failed to get output|DXGI_ERROR_NOT_FOUND|Invalid output/i.test(text)) {
    return `Monitor dengan output_idx=${config.outputIndex} tidak ditemukan. Coba Output Index lain.`;
  }
  if (/Unknown encoder|Encoder .* not found/i.test(text)) {
    return `Encoder ${ENCODERS[config.encoder]?.codec || config.encoder} tidak tersedia di build FFmpeg ini.`;
  }
  if (/qsv|MFX|Intel/i.test(text) && config.encoder === 'qsv') {
    return 'Intel QuickSync gagal diinisialisasi (iGPU nonaktif?). Coba encoder CPU.';
  }
  if (/nvenc|CUDA|NVENC/i.test(text) && config.encoder === 'nvenc') {
    const drv = text.match(/minimum required Nvidia driver[^0-9]*([0-9.]+)/i);
    if (drv) {
      return `Driver NVIDIA terlalu lama untuk NVENC di FFmpeg ini (butuh ${drv[1]}+). Gunakan encoder CPU Ultrafast.`;
    }
    return 'NVIDIA NVENC gagal diinisialisasi (sesi encoder penuh / driver?). Coba encoder CPU/QSV.';
  }
  if (/amf|AMF/i.test(text) && config.encoder === 'amf') {
    return 'AMD AMF gagal diinisialisasi. Coba encoder CPU.';
  }
  if (/ACCESS_LOST|access lost/i.test(text)) {
    return 'Akses DXGI hilang (mode layar berubah / UAC / layar terkunci).';
  }
  const meaningful = lines.filter((l) => /error|failed|invalid|cannot|unable/i.test(l));
  const last = (meaningful.length ? meaningful : lines).slice(-1)[0];
  return last ? `FFmpeg: ${last.trim().slice(0, 200)}` : 'FFmpeg berhenti tanpa pesan.';
}

/* ------------------------------------------------------------------ */
/* Probe & test FFmpeg                                                 */
/* ------------------------------------------------------------------ */

function execFfmpeg(ffmpegPath, args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(
      ffmpegPath,
      args,
      { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') })
    );
  });
}

/** Cek keberadaan FFmpeg, versi, dukungan ddagrab, dan encoder yang dikompilasi. */
async function probeFfmpeg(ffmpegPath = resolveFfmpegPath()) {
  const ver = await execFfmpeg(ffmpegPath, ['-hide_banner', '-version']);
  if (ver.err && !ver.stdout) {
    return { found: false, path: ffmpegPath, message: 'FFmpeg tidak ditemukan. Taruh ffmpeg.exe di resources/bin atau PATH.' };
  }
  const version = (ver.stdout.match(/ffmpeg version (\S+)/) || [])[1] || 'unknown';
  const [filters, encoders] = await Promise.all([
    execFfmpeg(ffmpegPath, ['-hide_banner', '-filters']),
    execFfmpeg(ffmpegPath, ['-hide_banner', '-encoders']),
  ]);
  const hasDdagrab = /\bddagrab\b/.test(filters.stdout);
  const available = {};
  for (const [key, enc] of Object.entries(ENCODERS)) {
    available[key] = new RegExp(`\\b${enc.codec}\\b`).test(encoders.stdout);
  }
  return {
    found: true,
    path: ffmpegPath,
    version,
    hasDdagrab,
    encoders: available,
    message: hasDdagrab ? `FFmpeg ${version} • ddagrab OK` : `FFmpeg ${version} tanpa ddagrab (butuh 6.0+)`,
  };
}

/** Uji capture + encode singkat (10 frame) tanpa menyalakan server. */
async function testCapture(config, ffmpegPath = resolveFfmpegPath()) {
  const c = normalizeConfig(config);
  const args = [
    '-hide_banner', '-nostdin', '-loglevel', 'error',
    ...buildCaptureInputArgs(c),
    '-frames:v', '10', '-an',
    ...buildEncoderArgs(c),
    '-f', 'null', '-',
  ];
  const started = Date.now();
  const res = await execFfmpeg(ffmpegPath, args, 15000);
  const lines = res.stderr.split(/\r?\n/).filter(Boolean);
  if (res.err) {
    return { ok: false, message: summarizeFfmpegError(lines, c) };
  }
  const label = ENCODERS[c.encoder].label;
  return { ok: true, message: `OK — output_idx ${c.outputIndex} + ${label} (${Date.now() - started} ms)` };
}

/* ------------------------------------------------------------------ */
/* Stream Server                                                       */
/* ------------------------------------------------------------------ */

class StreamServer {
  /**
   * @param {object} opts
   * @param {object} opts.config  { port, fps, encoder, bitrate, outputIndex }
   * @param {string} [opts.ffmpegPath]
   * @param {string} [opts.webClientDir]
   * @param {string} [opts.pidFile]  file untuk mencatat PID ffmpeg (pembersihan zombie)
   * @param {(count:number)=>void} [opts.onViewerCountChange]
   * @param {(message:string)=>void} [opts.onError]
   * @param {(state:object)=>void} [opts.onStateChange]
   * @param {(line:string)=>void} [opts.onLog]
   */
  constructor(opts) {
    this.config = normalizeConfig(opts.config);
    this.ffmpegPath = opts.ffmpegPath || resolveFfmpegPath();
    this.webClientDir = opts.webClientDir || path.join(__dirname, 'web-client');
    this.pidFile = opts.pidFile || null;
    this.onViewerCountChange = opts.onViewerCountChange || (() => {});
    this.onError = opts.onError || (() => {});
    this.onStateChange = opts.onStateChange || (() => {});
    this.onLog = opts.onLog || (() => {});
    // Untuk pengujian: ganti perintah capture (default: ffmpeg + ddagrab).
    this.commandFactory =
      opts.commandFactory || ((cfg) => ({ command: this.ffmpegPath, args: buildFfmpegArgs(cfg) }));

    this.server = null;
    this.wss = null;
    this.clients = new Map(); // ws → { waitingKey, alive, ip }
    this.ffmpeg = null;
    this._stoppingFfmpeg = null;
    this._startSeq = 0;
    this.restartTimer = null;
    this.restartCount = 0;
    this.heartbeat = null;
    this.running = false;
    this.lastError = null;
    this.stats = { frames: 0, bytes: 0, startedAt: 0 };

    this.splitter = new H264Splitter((au) => this._broadcast(au), {
      onDesync: () => {
        for (const st of this.clients.values()) st.waitingKey = true;
      },
    });
  }

  get viewerCount() {
    return this.clients.size;
  }

  getStatus() {
    return {
      running: this.running,
      port: this.config.port,
      config: { ...this.config },
      viewers: this.clients.size,
      capturing: !!this.ffmpeg,
      lastError: this.lastError,
    };
  }

  _emitState() {
    this.onStateChange(this.getStatus());
  }

  /* ----------------------------- HTTP / WS ----------------------------- */

  start() {
    if (this.running) return Promise.resolve(this.getStatus());

    const app = express();
    app.disable('x-powered-by');

    // Hanya layani client dari jaringan lokal.
    app.use((req, res, next) => {
      if (!isLanAddress(req.socket.remoteAddress)) return res.status(403).send('LAN only');
      res.setHeader('Cache-Control', 'no-store');
      next();
    });

    const jmuxerFile = require.resolve('jmuxer/dist/jmuxer.min.js');
    app.get('/lib/jmuxer.min.js', (req, res) => res.type('application/javascript').sendFile(jmuxerFile));
    app.get('/api/info', (req, res) =>
      res.json({ fps: this.config.fps, encoder: this.config.encoder, viewers: this.clients.size })
    );
    app.use(express.static(this.webClientDir, { index: 'index.html', etag: false }));

    this.server = http.createServer(app);
    this.server.keepAliveTimeout = 5000;
    this.wss = new WebSocketServer({ server: this.server, path: '/ws', perMessageDeflate: false, maxPayload: 64 * 1024 });
    this.wss.on('connection', (ws, req) => this._onConnection(ws, req));

    return new Promise((resolve, reject) => {
      const onError = (err) => {
        this.server.removeListener('listening', onListening);
        this._teardownHttp();
        const msg =
          err.code === 'EADDRINUSE'
            ? `Port ${this.config.port} sudah dipakai aplikasi lain.`
            : err.code === 'EACCES'
              ? `Tidak punya izin membuka port ${this.config.port}.`
              : `Gagal menyalakan server: ${err.message}`;
        reject(new Error(msg));
      };
      const onListening = () => {
        this.server.removeListener('error', onError);
        this.server.on('error', (err) => this._reportError(`Server error: ${err.message}`));
        this.running = true;
        this.lastError = null;
        this.heartbeat = setInterval(() => this._heartbeat(), HEARTBEAT_MS);
        this.onLog(`Server aktif di port ${this.config.port}`);
        this._emitState();
        resolve(this.getStatus());
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.config.port, '0.0.0.0');
    });
  }

  _onConnection(ws, req) {
    const ip = req.socket.remoteAddress;
    if (!isLanAddress(ip)) {
      ws.close(1008, 'LAN only');
      return;
    }
    const st = { waitingKey: true, alive: true, ip, dropped: 0 };
    this.clients.set(ws, st);
    ws.on('pong', () => {
      st.alive = true;
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      try {
        const msg = JSON.parse(String(data));
        if (msg && msg.type === 'resync') st.waitingKey = true;
      } catch (_) {
        /* ignore */
      }
    });
    const cleanup = () => {
      if (!this.clients.delete(ws)) return;
      this.onLog(`Viewer terputus (${ip}). Sisa: ${this.clients.size}`);
      this.onViewerCountChange(this.clients.size);
      if (this.clients.size === 0) this.stopFFmpeg();
      this._emitState();
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);

    this._sendJson(ws, { type: 'config', fps: this.config.fps, encoder: this.config.encoder });
    if (this.lastError && !this.ffmpeg) this._sendJson(ws, { type: 'error', message: this.lastError });

    this.onLog(`Viewer terhubung (${ip}). Total: ${this.clients.size}`);
    this.onViewerCountChange(this.clients.size);
    this.restartCount = 0;
    if (!this.ffmpeg) this.startFFmpeg();
    this._emitState();
  }

  _sendJson(ws, obj) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  _heartbeat() {
    for (const [ws, st] of this.clients) {
      if (!st.alive) {
        // Mac hilang dari jaringan tanpa menutup socket → putuskan agar FFmpeg berhenti.
        ws.terminate();
        continue;
      }
      st.alive = false;
      try {
        ws.ping();
      } catch (_) {
        /* ignore */
      }
      this._sendJson(ws, { type: 'status', viewers: this.clients.size, capturing: !!this.ffmpeg });
    }
  }

  _broadcast(au) {
    this.stats.frames++;
    this.stats.bytes += au.data.length;
    let keyPayload = null;
    for (const [ws, st] of this.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
        // Jaringan macet: buang frame & tunggu keyframe berikutnya agar delay tidak menumpuk.
        if (!st.waitingKey) st.dropped++;
        st.waitingKey = true;
        continue;
      }
      if (st.waitingKey) {
        if (!au.isKey) continue;
        st.waitingKey = false;
        if (!keyPayload) keyPayload = this.splitter.withParamSets(au);
        ws.send(keyPayload, { binary: true });
        continue;
      }
      ws.send(au.data, { binary: true });
    }
  }

  /* ------------------------------- FFmpeg ------------------------------- */

  async startFFmpeg() {
    if (this.ffmpeg || !this.running) return;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;

    // Tunggu proses FFmpeg lama selesai melepas DXGI sebelum spawn baru (rapid reconnect).
    const seq = ++this._startSeq;
    if (this._stoppingFfmpeg) {
      await this._stoppingFfmpeg;
      if (!this.running || this.clients.size === 0 || this.ffmpeg || seq !== this._startSeq) return;
    }

    const { command, args } = this.commandFactory(this.config);
    this.onLog(`Menjalankan: ${command} ${args.join(' ')}`);
    this.splitter.reset();
    for (const st of this.clients.values()) st.waitingKey = true;

    let proc;
    try {
      proc = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      this._reportError(`Gagal menjalankan FFmpeg: ${err.message}`);
      return;
    }
    this.ffmpeg = proc;
    this.stats = { frames: 0, bytes: 0, startedAt: Date.now() };
    const stderrLines = [];

    this._writePid(proc.pid);

    proc.stdout.on('data', (chunk) => {
      if (this.ffmpeg === proc) this.splitter.push(chunk);
    });
    proc.stdout.on('end', () => {
      if (this.ffmpeg === proc) this.splitter.flush();
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (text) => {
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        stderrLines.push(line);
        if (stderrLines.length > 30) stderrLines.shift();
        this.onLog(`[ffmpeg] ${line}`);
      }
    });
    proc.on('error', (err) => {
      stderrLines.push(err.code === 'ENOENT' ? 'FFmpeg tidak ditemukan' : err.message);
    });
    proc.on('close', (code, signal) => {
      const intentional = proc._lanextendStopping;
      clearTimeout(proc._killTimer);
      if (this.ffmpeg === proc) {
        this.ffmpeg = null;
        this.splitter.reset();
        this._writePid(null);
      } else if (!this.ffmpeg) {
        this._writePid(null);
      }
      this.onLog(`FFmpeg berhenti (code=${code}, signal=${signal || '-'})`);
      if (!intentional) {
        const ranLong = Date.now() - this.stats.startedAt > 10000;
        if (ranLong) this.restartCount = 0;
        const msg = stderrLines.some((l) => l === 'FFmpeg tidak ditemukan')
          ? 'FFmpeg tidak ditemukan. Taruh ffmpeg.exe di resources/bin atau tambahkan ke PATH.'
          : summarizeFfmpegError(stderrLines, this.config);
        this._reportError(msg);
        for (const ws of this.clients.keys()) this._sendJson(ws, { type: 'error', message: msg });
        if (this.running && this.clients.size > 0 && this.restartCount < MAX_RESTARTS) {
          this.restartCount++;
          this.restartTimer = setTimeout(() => this.startFFmpeg(), 2000);
        }
      }
      this._emitState();
    });

    this._emitState();
  }

  /** Hentikan FFmpeg: SIGTERM, lalu SIGKILL jika belum berhenti dalam 1,5 detik. */
  stopFFmpeg() {
    this._startSeq++;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const proc = this.ffmpeg;
    if (!proc) return this._stoppingFfmpeg || Promise.resolve();
    proc._lanextendStopping = true;
    this.ffmpeg = null;
    this.splitter.reset();
    const p = new Promise((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
      proc.once('close', () => resolve());
      try {
        proc.kill('SIGTERM');
      } catch (_) {
        /* ignore */
      }
      proc._killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          try {
            proc.kill('SIGKILL');
          } catch (_) {
            /* ignore */
          }
          if (process.platform === 'win32' && proc.pid) {
            execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
          }
        }
        resolve();
      }, KILL_TIMEOUT_MS);
    }).finally(() => {
      if (this._stoppingFfmpeg === p) this._stoppingFfmpeg = null;
    });
    this._stoppingFfmpeg = p;
    return p;
  }

  /** Versi sinkron untuk handler `process.on('exit')`. */
  killSync() {
    const proc = this.ffmpeg;
    if (proc && proc.exitCode === null) {
      try {
        proc.kill('SIGKILL');
      } catch (_) {
        /* ignore */
      }
    }
    this._writePid(null);
  }

  _writePid(pid) {
    if (!this.pidFile) return;
    try {
      if (pid) fs.writeFileSync(this.pidFile, String(pid));
      else if (fs.existsSync(this.pidFile)) fs.unlinkSync(this.pidFile);
    } catch (_) {
      /* ignore */
    }
  }

  _reportError(message) {
    this.lastError = message;
    this.onLog(`ERROR: ${message}`);
    this.onError(message);
  }

  _teardownHttp() {
    clearInterval(this.heartbeat);
    this.heartbeat = null;
    if (this.wss) {
      for (const ws of this.wss.clients) ws.terminate();
      this.wss.close();
      this.wss = null;
    }
    if (this.server) {
      const srv = this.server;
      this.server = null;
      try {
        srv.closeAllConnections?.();
      } catch (_) {
        /* ignore */
      }
      return new Promise((resolve) => {
        try {
          srv.close(() => resolve());
        } catch (_) {
          resolve();
        }
      });
    }
    return Promise.resolve();
  }

  async stop() {
    if (!this.running && !this.server) return;
    this.running = false;
    const stopping = this.stopFFmpeg();
    for (const ws of this.clients.keys()) {
      this._sendJson(ws, { type: 'stopped' });
      try {
        ws.close(1001, 'Host stopped');
      } catch (_) {
        /* ignore */
      }
    }
    this.clients.clear();
    const closingHttp = this._teardownHttp();
    await Promise.all([stopping, closingHttp]);
    this.splitter.destroy();
    this.onViewerCountChange(0);
    this.onLog('Server dihentikan');
    this._emitState();
  }
}

/** Matikan ffmpeg sisa sesi sebelumnya (crash) berdasarkan PID file. */
function cleanupOrphanFfmpeg(pidFile) {
  return new Promise((resolve) => {
    let pid;
    try {
      pid = parseInt(fs.readFileSync(pidFile, 'utf8'), 10);
    } catch (_) {
      return resolve(false);
    }
    const done = (killed) => {
      try {
        fs.unlinkSync(pidFile);
      } catch (_) {
        /* ignore */
      }
      resolve(killed);
    };
    if (!pid || process.platform !== 'win32') return done(false);
    execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true }, (err, stdout) => {
      if (err || !/ffmpeg/i.test(String(stdout))) return done(false);
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => done(true));
    });
  });
}

module.exports = {
  StreamServer,
  ENCODERS,
  normalizeConfig,
  buildFfmpegArgs,
  resolveFfmpegPath,
  probeFfmpeg,
  testCapture,
  cleanupOrphanFfmpeg,
  summarizeFfmpegError,
};
