'use strict';

/**
 * H264Splitter — memecah aliran raw H.264 Annex-B dari stdout FFmpeg menjadi
 * Access Unit (satu frame utuh per pesan WebSocket).
 *
 * Kenapa perlu:
 *  - Satu pesan = satu frame → client bisa feed JMuxer dengan `duration` sehingga
 *    frame langsung ditampilkan (tanpa menunggu frame berikutnya).
 *  - Server tahu persis mana keyframe (IDR) → client baru / client yang tertinggal
 *    hanya mulai menerima dari IDR, jadi gambar tidak pernah rusak (grey/smear).
 *
 * Batas akhir NAL terakhir sebuah frame baru diketahui saat start code berikutnya
 * datang. Agar tidak menambah latensi 1 frame, sisa buffer di-flush otomatis bila
 * pipe idle beberapa milidetik (FFmpeg menulis 1 paket secara beruntun dengan
 * `-flush_packets 1`). Jika ternyata flush terlalu cepat (data lanjutan datang tanpa
 * start code), `onDesync` dipanggil agar semua client resync di IDR berikutnya.
 */

const START_CODE = Buffer.from([0, 0, 1]);

const NAL = {
  SLICE: 1,
  IDR: 5,
  SEI: 6,
  SPS: 7,
  PPS: 8,
  AUD: 9,
};

function nalType(nal, headerOffset) {
  return nal[headerOffset] & 0x1f;
}

function startCodeLength(buf, pos) {
  if (pos + 3 <= buf.length && buf[pos] === 0 && buf[pos + 1] === 0 && buf[pos + 2] === 1) return 3;
  if (
    pos + 4 <= buf.length &&
    buf[pos] === 0 &&
    buf[pos + 1] === 0 &&
    buf[pos + 2] === 0 &&
    buf[pos + 3] === 1
  ) {
    return 4;
  }
  return 0;
}

function isStartCodePrefix(buf) {
  if (buf.length === 0 || buf.length > 3) return false;
  if (buf.length === 1) return buf[0] === 0;
  if (buf.length === 2) return buf[0] === 0 && buf[1] === 0;
  return buf[0] === 0 && buf[1] === 0 && buf[2] === 0;
}

class H264Splitter {
  /**
   * @param {(au: {data: Buffer, isKey: boolean, hasParamSets: boolean}) => void} onAccessUnit
   * @param {{ idleFlushMs?: number, onDesync?: () => void }} [options]
   */
  constructor(onAccessUnit, options = {}) {
    this.onAccessUnit = onAccessUnit;
    this.onDesync = options.onDesync || (() => {});
    this.idleFlushMs = options.idleFlushMs ?? 12;
    this.reset();
  }

  reset() {
    clearTimeout(this._idleTimer);
    this._idleTimer = null;
    this.buf = Buffer.alloc(0);
    this._au = [];
    this._auHasVcl = false;
    this._auIsKey = false;
    this._auHasSps = false;
    this._auHasPps = false;
    this._flushedEarly = false;
    this.lastSps = null;
    this.lastPps = null;
  }

  /** @param {Buffer} chunk */
  push(chunk) {
    if (!chunk || !chunk.length) return;
    clearTimeout(this._idleTimer);
    this._idleTimer = null;

    let data = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;

    // Pastikan data dimulai dari start code Annex-B (atau prefix 1–3 byte nol).
    if (startCodeLength(data, 0) === 0) {
      if (isStartCodePrefix(data)) {
        this.buf = Buffer.from(data);
        return;
      }
      if (this._flushedEarly) {
        this._flushedEarly = false;
        this.onDesync();
      }
      const first = data.indexOf(START_CODE);
      if (first < 0) {
        // Simpan hingga 3 byte nol di ujung jika start code terbelah antar chunk.
        let keep = 0;
        for (let k = Math.min(3, data.length); k > 0; k--) {
          let allZero = true;
          for (let j = data.length - k; j < data.length; j++) {
            if (data[j] !== 0) {
              allZero = false;
              break;
            }
          }
          if (allZero) {
            keep = k;
            break;
          }
        }
        this.buf = keep ? Buffer.from(data.subarray(data.length - keep)) : Buffer.alloc(0);
        return;
      }
      const begin = first > 0 && data[first - 1] === 0 ? first - 1 : first;
      data = data.subarray(begin);
    }
    this._flushedEarly = false;

    let start = 0;
    for (;;) {
      const scLen = startCodeLength(data, start);
      if (!scLen) break;
      const payload = start + scLen;
      const next = data.indexOf(START_CODE, payload);
      if (next < 0) break;
      const end = data[next - 1] === 0 && next - 1 >= payload ? next - 1 : next;
      this._handleNal(data.subarray(start, end), scLen);
      start = end;
    }

    // Simpan NAL terakhir yang belum pasti lengkap (copy agar buffer induk bisa di-GC).
    this.buf = Buffer.from(data.subarray(start));

    if (this.buf.length && this.idleFlushMs >= 0) {
      const scLen = startCodeLength(this.buf, 0);
      if (scLen && this.buf.length > scLen) {
        this._idleTimer = setTimeout(() => this._idleFlush(), this.idleFlushMs);
      }
    }
  }

  /** Keluarkan NAL & AU yang masih tertahan di buffer (EOF / akhir stream). */
  flush() {
    clearTimeout(this._idleTimer);
    this._idleTimer = null;
    if (this.buf.length) {
      const scLen = startCodeLength(this.buf, 0);
      let end = this.buf.length;
      if (scLen) {
        while (end > scLen && this.buf[end - 1] === 0) end--;
        if (end > scLen) this._handleNal(this.buf.subarray(0, end), scLen);
      }
      this.buf = Buffer.alloc(0);
    }
    if (this._auHasVcl) this._emit();
  }

  _idleFlush() {
    this._idleTimer = null;
    if (!this.buf.length) return;
    const scLen = startCodeLength(this.buf, 0);
    if (!scLen || this.buf.length <= scLen) return;
    let end = this.buf.length;
    while (end > scLen && this.buf[end - 1] === 0) end--; // buang sisa start code parsial
    if (end <= scLen) return;
    this._handleNal(this.buf.subarray(0, end), scLen);
    this.buf = Buffer.alloc(0);
    this._flushedEarly = true;
    if (this._auHasVcl) this._emit();
  }

  _handleNal(nal, scLen) {
    if (nal.length <= scLen) return;
    const type = nalType(nal, scLen);
    const isVcl = type === NAL.SLICE || type === NAL.IDR;
    // first_mb_in_slice == 0 ⇔ bit pertama setelah header NAL bernilai 1 (ue(v) = 0)
    const firstSlice = isVcl && nal.length > scLen + 1 && (nal[scLen + 1] & 0x80) !== 0;
    const startsNewAu =
      type === NAL.AUD || type === NAL.SPS || type === NAL.PPS || type === NAL.SEI || firstSlice;

    if (this._auHasVcl && startsNewAu) this._emit();

    if (type === NAL.SPS) {
      this.lastSps = Buffer.from(nal);
      this._auHasSps = true;
    } else if (type === NAL.PPS) {
      this.lastPps = Buffer.from(nal);
      this._auHasPps = true;
    }

    this._au.push(nal);
    if (isVcl) this._auHasVcl = true;
    if (type === NAL.IDR) this._auIsKey = true;
  }

  _emit() {
    const data = Buffer.concat(this._au);
    const au = {
      data,
      isKey: this._auIsKey,
      hasParamSets: this._auHasSps && this._auHasPps,
    };
    this._au = [];
    this._auHasVcl = false;
    this._auIsKey = false;
    this._auHasSps = false;
    this._auHasPps = false;
    this.onAccessUnit(au);
  }

  /** Bungkus AU keyframe dengan SPS/PPS terakhir bila belum ada di dalamnya. */
  withParamSets(au) {
    if (au.hasParamSets || !this.lastSps || !this.lastPps) return au.data;
    return Buffer.concat([this.lastSps, this.lastPps, au.data]);
  }

  destroy() {
    clearTimeout(this._idleTimer);
    this._idleTimer = null;
    this.buf = Buffer.alloc(0);
    this._au = [];
  }
}

module.exports = { H264Splitter, NAL };
