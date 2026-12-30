'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULTS = Object.freeze({
  outputIndex: 1,
  fps: 20,
  encoder: 'cpu',
  bitrate: 2500,
  port: 3000,
  address: null, // IP LAN terakhir yang dipilih di dropdown Network Interface
  trayHintShown: false,
});

class ConfigStore {
  /** @param {string} dir folder userData Electron */
  constructor(dir) {
    this.file = path.join(dir, 'config.json');
    this.data = { ...DEFAULTS };
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && typeof raw === 'object') this.data = { ...DEFAULTS, ...raw };
    } catch (_) {
      this.data = { ...DEFAULTS };
    }
    return this.get();
  }

  get() {
    return { ...this.data };
  }

  set(partial) {
    this.data = { ...this.data, ...partial };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error('[config-store] gagal menyimpan:', err.message);
    }
    return this.get();
  }
}

module.exports = { ConfigStore, DEFAULTS };
