'use strict';

/* global hostAPI */
const api = window.hostAPI;
const $ = (id) => document.getElementById(id);

const el = {
  pill: $('statusPill'),
  statusText: $('statusText'),
  gamingBtn: $('gamingBtn'),
  monitorSelect: $('monitorSelect'),
  refreshBtn: $('refreshBtn'),
  outputIdx: $('outputIdx'),
  encoderSelect: $('encoderSelect'),
  fpsGroup: $('fpsGroup'),
  bitrateInput: $('bitrateInput'),
  portInput: $('portInput'),
  connCard: $('connCard'),
  ifaceSelect: $('ifaceSelect'),
  urlLink: $('urlLink'),
  copyBtn: $('copyBtn'),
  connHint: $('connHint'),
  qrImg: $('qrImg'),
  qrPlaceholder: $('qrPlaceholder'),
  message: $('messageBar'),
  ffmpegStatus: $('ffmpegStatus'),
  ffmpegText: $('ffmpegText'),
  testBtn: $('testBtn'),
  firewallBtn: $('firewallBtn'),
  startBtn: $('startBtn'),
  ver: $('ver'),
};

const state = {
  fps: 20,
  status: null,
  displays: [],
  ffmpeg: null,
  qrUrl: null,
  busy: false,
  lastErrorShown: null,
  messageTimer: null,
};

/* --------------------------------- Helpers -------------------------------- */

function showMessage(text, type = 'info', timeout = type === 'error' ? 0 : 6000) {
  clearTimeout(state.messageTimer);
  el.message.textContent = text;
  el.message.dataset.type = type;
  el.message.title = text;
  el.message.hidden = false;
  if (timeout) state.messageTimer = setTimeout(() => (el.message.hidden = true), timeout);
}

function hideMessage() {
  clearTimeout(state.messageTimer);
  el.message.hidden = true;
}

function option(value, label, selected = false) {
  const o = document.createElement('option');
  o.value = String(value);
  o.textContent = label;
  o.selected = selected;
  return o;
}

function collectConfig() {
  return {
    outputIndex: Number(el.outputIdx.value),
    encoder: el.encoderSelect.value,
    fps: state.fps,
    bitrate: Number(el.bitrateInput.value) || 2500,
    port: Number(el.portInput.value) || 3000,
    address: el.ifaceSelect.value || undefined,
  };
}

/* --------------------------------- Render --------------------------------- */

function displayLabel(d) {
  const role = d.primary ? 'Primary' : 'Secondary';
  const scale = d.scale !== 100 ? ` ${d.scale}%` : '';
  return `Index ${d.index} — ${d.width}x${d.height} [${role}] @ ${d.x},${d.y}${scale}`;
}

function renderDisplays(displays, outputIndex) {
  state.displays = displays;
  el.monitorSelect.replaceChildren();
  for (const d of displays) {
    el.monitorSelect.append(option(d.index, displayLabel(d), d.index === outputIndex));
  }
  el.monitorSelect.append(option('manual', 'Manual (pakai Output Index)', !displays.some((d) => d.index === outputIndex)));

  const max = Math.max(3, displays.length - 1);
  el.outputIdx.replaceChildren();
  for (let i = 0; i <= max; i++) {
    const d = displays[i];
    const hint = d ? ` (${d.width}x${d.height}${d.primary ? ', utama' : ''})` : '';
    el.outputIdx.append(option(i, `${i}${hint}`, i === outputIndex));
  }
}

function renderEncoders(encoders, selected, available) {
  el.encoderSelect.replaceChildren();
  for (const e of encoders) {
    const missing = available && available[e.key] === false;
    el.encoderSelect.append(option(e.key, missing ? `${e.label} — tidak ada` : e.label, e.key === selected));
  }
}

function renderAddresses(addresses, selected) {
  el.ifaceSelect.replaceChildren();
  if (!addresses.length) {
    el.ifaceSelect.append(option('127.0.0.1', '127.0.0.1 — Tidak ada jaringan LAN', true));
    return;
  }
  for (const a of addresses) {
    const label = `${a.recommended ? '★ ' : ''}${a.label}`;
    el.ifaceSelect.append(option(a.address, label, a.address === selected));
  }
}

function setFps(fps) {
  state.fps = [15, 20, 30].includes(Number(fps)) ? Number(fps) : 20;
  for (const b of el.fpsGroup.querySelectorAll('button')) {
    const active = Number(b.dataset.fps) === state.fps;
    b.classList.toggle('active', active);
    b.setAttribute('aria-checked', String(active));
  }
}

function setConfigEnabled(enabled) {
  for (const c of [el.monitorSelect, el.refreshBtn, el.outputIdx, el.encoderSelect, el.bitrateInput, el.portInput]) {
    c.disabled = !enabled;
  }
  el.fpsGroup.classList.toggle('disabled', !enabled);
  for (const b of el.fpsGroup.querySelectorAll('button')) b.disabled = !enabled;
}

async function renderQr(url) {
  if (!url) {
    state.qrUrl = null;
    el.qrImg.hidden = true;
    el.qrImg.removeAttribute('src');
    el.qrPlaceholder.hidden = false;
    return;
  }
  if (state.qrUrl === url) return;
  state.qrUrl = url;
  try {
    const dataUrl = await api.generateQR(url);
    if (state.qrUrl !== url) return;
    el.qrImg.src = dataUrl;
    el.qrImg.hidden = false;
    el.qrPlaceholder.hidden = true;
  } catch (err) {
    showMessage(`Gagal membuat QR: ${err.message}`, 'error');
  }
}

function applyStatus(s) {
  if (!s) return;
  state.status = s;
  const pillState = !s.running ? 'offline' : s.viewers > 0 ? 'live' : 'standby';
  el.pill.dataset.state = pillState;
  el.statusText.textContent = s.statusText;

  el.startBtn.textContent = s.running ? 'Stop Host' : 'Start Host';
  el.startBtn.classList.toggle('primary', !s.running);
  el.startBtn.classList.toggle('danger', s.running);
  el.startBtn.disabled = state.busy;
  el.gamingBtn.disabled = !s.running || state.busy;
  setConfigEnabled(!s.running && !state.busy);

  if (s.running && s.config) {
    setFps(s.config.fps);
    el.bitrateInput.value = s.config.bitrate;
    el.portInput.value = s.config.port;
    el.encoderSelect.value = s.config.encoder;
    el.outputIdx.value = String(s.config.outputIndex);
  }

  el.connCard.dataset.active = String(!!s.running);
  if (s.running && s.url) {
    el.urlLink.textContent = s.url;
    el.urlLink.title = `${s.url} — klik untuk preview di PC`;
    el.copyBtn.disabled = false;
    el.connHint.textContent =
      s.viewers > 0 ? `${s.viewers} client terhubung${s.capturing ? ' • capture aktif' : ''}` : 'Buka di Chrome/Safari Mac';
    if (el.ifaceSelect.value !== s.address) el.ifaceSelect.value = s.address;
  } else {
    el.urlLink.textContent = 'Start Host untuk mendapatkan URL';
    el.copyBtn.disabled = true;
    el.connHint.textContent = 'Buka di Chrome/Safari Mac';
  }
  renderQr(s.running ? s.url : null);

  if (s.lastError && s.lastError !== state.lastErrorShown) {
    state.lastErrorShown = s.lastError;
    showMessage(s.lastError, 'error');
  } else if (!s.lastError) {
    state.lastErrorShown = null;
  }
}

function applyFfmpeg(info) {
  state.ffmpeg = info;
  if (!info) {
    el.ffmpegStatus.dataset.state = 'checking';
    el.ffmpegText.textContent = 'Memeriksa FFmpeg…';
    return;
  }
  el.ffmpegStatus.dataset.state = !info.found ? 'error' : info.hasDdagrab ? 'ok' : 'warn';
  el.ffmpegText.textContent = info.message;
  el.ffmpegStatus.title = `${info.path || ''}\nKlik untuk memeriksa ulang`;
  if (info.encoders && state.encoders) {
    renderEncoders(state.encoders, el.encoderSelect.value, info.encoders);
  }
}

/* --------------------------------- Actions -------------------------------- */

async function refreshSystem() {
  const info = await api.getSystemInfo();
  const current = el.outputIdx.value !== '' ? Number(el.outputIdx.value) : info.config.outputIndex;
  renderDisplays(info.displays, current);
  renderAddresses(info.addresses, info.status.address);
  applyStatus(info.status);
}

async function toggleHost() {
  if (state.busy) return;
  state.busy = true;
  el.startBtn.disabled = true;
  try {
    if (state.status && state.status.running) {
      el.startBtn.textContent = 'Menghentikan…';
      const res = await api.stopHost();
      hideMessage();
      state.busy = false;
      applyStatus(res.status);
    } else {
      el.startBtn.textContent = 'Menyalakan…';
      hideMessage();
      const res = await api.startHost(collectConfig());
      state.busy = false;
      applyStatus(res.status);
      if (!res.ok) showMessage(res.error, 'error');
      else if (state.ffmpeg && !state.ffmpeg.found) showMessage(state.ffmpeg.message, 'error');
      else showMessage('Host aktif. Buka URL di Mac lalu tekan Fullscreen.', 'success');
    }
  } catch (err) {
    state.busy = false;
    showMessage(err.message || String(err), 'error');
    applyStatus(state.status);
  }
}

async function enterGamingMode() {
  const res = await api.enterGamingMode();
  if (!res.ok) showMessage(res.error, 'error');
}

async function copyUrl() {
  const url = state.status && state.status.url;
  if (!url) return;
  await api.copyText(url);
  el.copyBtn.textContent = 'Tersalin ✓';
  setTimeout(() => (el.copyBtn.textContent = 'Copy URL'), 1400);
}

async function runTest() {
  el.testBtn.disabled = true;
  el.testBtn.textContent = 'Menguji…';
  showMessage('Menguji capture & encoder (10 frame)…', 'info', 0);
  try {
    const res = await api.testCapture(collectConfig());
    showMessage(res.message, res.ok ? 'success' : 'error');
  } catch (err) {
    showMessage(err.message || String(err), 'error');
  } finally {
    el.testBtn.disabled = false;
    el.testBtn.textContent = 'Uji Capture';
  }
}

async function addFirewall() {
  el.firewallBtn.disabled = true;
  showMessage('Menunggu persetujuan Administrator (UAC)…', 'info', 0);
  try {
    const res = await api.addFirewallRule(Number(el.portInput.value) || 3000);
    showMessage(res.message, res.ok ? 'success' : 'error');
  } finally {
    el.firewallBtn.disabled = false;
  }
}

async function loadFfmpeg(refresh) {
  applyFfmpeg(null);
  applyFfmpeg(await api.getFfmpegInfo(refresh));
}

/* ---------------------------------- Events -------------------------------- */

el.fpsGroup.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-fps]');
  if (b && !b.disabled) setFps(b.dataset.fps);
});

el.monitorSelect.addEventListener('change', () => {
  if (el.monitorSelect.value !== 'manual') el.outputIdx.value = el.monitorSelect.value;
});

el.outputIdx.addEventListener('change', () => {
  const idx = Number(el.outputIdx.value);
  el.monitorSelect.value = state.displays.some((d) => d.index === idx) ? String(idx) : 'manual';
});

el.ifaceSelect.addEventListener('change', () => api.saveConfig({ address: el.ifaceSelect.value }));
el.refreshBtn.addEventListener('click', refreshSystem);
el.startBtn.addEventListener('click', toggleHost);
el.gamingBtn.addEventListener('click', enterGamingMode);
el.copyBtn.addEventListener('click', copyUrl);
el.urlLink.addEventListener('click', (e) => {
  e.preventDefault();
  if (state.status && state.status.url) api.openUrl(state.status.url);
});
el.testBtn.addEventListener('click', runTest);
el.firewallBtn.addEventListener('click', addFirewall);
el.ffmpegStatus.addEventListener('click', () => loadFfmpeg(true));
el.message.addEventListener('click', hideMessage);

for (const input of [el.bitrateInput, el.portInput]) {
  input.addEventListener('change', () => {
    const min = Number(input.min);
    const max = Number(input.max);
    const v = Math.round(Number(input.value));
    input.value = String(Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : min);
  });
}

/* ----------------------------------- Init --------------------------------- */

async function init() {
  const info = await api.getSystemInfo();
  el.ver.textContent = `v${info.version}`;
  state.encoders = info.encoders;
  renderEncoders(info.encoders, info.config.encoder, info.ffmpeg && info.ffmpeg.encoders);
  renderDisplays(info.displays, info.config.outputIndex);
  renderAddresses(info.addresses, info.status.address);
  setFps(info.config.fps);
  el.bitrateInput.value = info.config.bitrate;
  el.portInput.value = info.config.port;
  applyStatus(info.status);

  api.onStatusUpdate(applyStatus);
  api.onError((msg) => {
    state.lastErrorShown = msg;
    showMessage(msg, 'error');
  });
  api.onDisplaysChanged(() => refreshSystem());

  if (info.ffmpeg) applyFfmpeg(info.ffmpeg);
  else loadFfmpeg(false);
}

init().catch((err) => showMessage(`Gagal memuat: ${err.message}`, 'error'));
