'use strict';

/**
 * Encoder palsu untuk smoke test: menulis aliran H.264 Annex-B sintetis ke stdout.
 * GOP = fps frame; keyframe = AUD + SPS + PPS + IDR, frame lain = AUD + P-slice.
 *   node scripts/fake-encoder.js <fps>
 */
const fps = Number(process.argv[2]) || 20;
const SC = Buffer.from([0, 0, 0, 1]);
const aud = Buffer.from([0x09, 0xf0]);
const sps = Buffer.from([0x67, 0x42, 0xc0, 0x1f, 0xda, 0x01, 0x40, 0x16, 0xec, 0x04, 0x40]);
const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);

let n = 0;
function slice(type, size) {
  const b = Buffer.alloc(size, 0xab);
  b[0] = type === 5 ? 0x65 : 0x41;
  b[1] = 0x88; // first_mb_in_slice = 0
  b.writeUInt32BE(n, 2); // nomor frame (untuk verifikasi urutan)
  return b;
}

const timer = setInterval(() => {
  const key = n % fps === 0;
  const parts = [SC, aud];
  if (key) parts.push(SC, sps, SC, pps, SC, slice(5, 40000));
  else parts.push(SC, slice(1, 3000));
  const ok = process.stdout.write(Buffer.concat(parts));
  n++;
  if (!ok) process.stdout.once('drain', () => {});
}, 1000 / fps);

process.stdout.on('error', () => {
  clearInterval(timer);
  process.exit(0);
});
