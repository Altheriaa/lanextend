'use strict';

/**
 * Generator ikon PNG tanpa dependensi (zlib bawaan Node).
 * Output: resources/icon.png (256), tray-idle(.@2x).png, tray-live(.@2x).png
 *   node scripts/make-icons.js
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT = path.join(__dirname, '..', 'resources');

/* ------------------------------ PNG encoder ------------------------------ */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function encodePng(size, rgba) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ------------------------------ Shapes (SDF) ------------------------------ */
function roundRect(px, py, x0, y0, x1, y1, r) {
  const cx = Math.max(x0 + r, Math.min(px, x1 - r));
  const cy = Math.max(y0 + r, Math.min(py, y1 - r));
  return Math.hypot(px - cx, py - cy) <= r;
}

function hex(c) {
  return [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
}

const C = {
  bodyTop: hex('#5b9bff'),
  bodyBot: hex('#2563eb'),
  screen: hex('#0b1220'),
  wave: hex('#7dd3fc'),
  stand: hex('#94a3b8'),
  live: hex('#ef4444'),
  white: hex('#ffffff'),
};

/** Warna pada koordinat ternormalisasi (0..1). Return [r,g,b,a] atau null. */
function sample(u, v, { live, small }) {
  // Badge LIVE (paling atas)
  if (live) {
    const d = Math.hypot(u - 0.8, v - 0.22);
    if (d <= 0.17) return d <= 0.13 ? [...C.live, 255] : [...C.white, 255];
  }
  // Monitor body
  if (roundRect(u, v, 0.06, 0.12, 0.94, 0.72, 0.08)) {
    if (roundRect(u, v, 0.13, 0.19, 0.87, 0.65, small ? 0.02 : 0.035)) {
      // Gelombang LAN di layar (3 busur ke atas)
      const cx = 0.5;
      const cy = 0.6;
      const d = Math.hypot(u - cx, v - cy);
      const ang = Math.atan2(cx - u, cy - v); // 0 = tepat ke atas
      if (Math.abs(ang) <= Math.PI / 4.2) {
        const rings = small ? [[0.12, 0.2], [0.27, 0.35]] : [[0.1, 0.15], [0.2, 0.25], [0.3, 0.35]];
        for (const [a, b] of rings) if (d >= a && d <= b) return [...C.wave, 255];
      }
      if (d <= (small ? 0.06 : 0.045)) return [...C.wave, 255];
      return [...C.screen, 255];
    }
    const t = (v - 0.12) / 0.6;
    return [
      Math.round(C.bodyTop[0] + (C.bodyBot[0] - C.bodyTop[0]) * t),
      Math.round(C.bodyTop[1] + (C.bodyBot[1] - C.bodyTop[1]) * t),
      Math.round(C.bodyTop[2] + (C.bodyBot[2] - C.bodyTop[2]) * t),
      255,
    ];
  }
  // Stand
  if (u >= 0.43 && u <= 0.57 && v >= 0.71 && v <= 0.82) return [...C.stand, 255];
  if (roundRect(u, v, 0.26, 0.8, 0.74, 0.88, 0.035)) return [...C.stand, 255];
  return null;
}

function render(size, opts) {
  const ss = 4;
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = sample((x + (sx + 0.5) / ss) / size, (y + (sy + 0.5) / ss) / size, opts);
          if (c) {
            r += c[0] * c[3];
            g += c[1] * c[3];
            b += c[2] * c[3];
            a += c[3];
          }
        }
      }
      const i = (y * size + x) * 4;
      if (a > 0) {
        buf[i] = Math.round(r / a);
        buf[i + 1] = Math.round(g / a);
        buf[i + 2] = Math.round(b / a);
      }
      buf[i + 3] = Math.round(a / (ss * ss));
    }
  }
  return encodePng(size, buf);
}

fs.mkdirSync(OUT, { recursive: true });
const files = {
  'icon.png': render(256, { live: false, small: false }),
  'tray-idle.png': render(16, { live: false, small: true }),
  'tray-idle@2x.png': render(32, { live: false, small: true }),
  'tray-live.png': render(16, { live: true, small: true }),
  'tray-live@2x.png': render(32, { live: true, small: true }),
};
for (const [name, data] of Object.entries(files)) {
  fs.writeFileSync(path.join(OUT, name), data);
  console.log(`✓ resources/${name} (${data.length} bytes)`);
}
