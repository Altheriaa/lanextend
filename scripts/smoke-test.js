'use strict';

/**
 * Smoke test tanpa Electron:
 *   1. Unit test H264Splitter (pemecahan Access Unit, chunk acak, idle flush)
 *   2. Utilitas jaringan & builder argumen FFmpeg
 *   3. Integrasi StreamServer (HTTP, WebSocket, on-demand capture, cleanup proses)
 *   4. (Opsional) Integrasi FFmpeg asli dengan testsrc + uji ddagrab bila ffmpeg tersedia
 *
 *   npm test
 */

const assert = require('assert');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');
const WebSocket = require('ws');
const { H264Splitter } = require('../src/h264-splitter');
const { getLanAddresses, isLanAddress } = require('../src/network');
const {
  StreamServer,
  buildFfmpegArgs,
  normalizeConfig,
  probeFfmpeg,
  testCapture,
  resolveFfmpegPath,
} = require('../src/stream-server');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.log(`  ✗ ${name}\n    ${err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n    ') : err}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ----------------------------- Synthetic stream ---------------------------- */
const SC4 = Buffer.from([0, 0, 0, 1]);
const SC3 = Buffer.from([0, 0, 1]);
function frame(i, key) {
  const parts = [SC4, Buffer.from([0x09, 0xf0])];
  if (key) parts.push(SC4, Buffer.from([0x67, 0x42, 0xc0, 0x1f, 0xda]), SC3, Buffer.from([0x68, 0xce, 0x3c, 0x80]));
  const s = Buffer.alloc(key ? 5000 : 600, 0x5a);
  s[0] = key ? 0x65 : 0x41;
  s[1] = 0x88;
  s.writeUInt32BE(i, 2);
  parts.push(SC3, s);
  // slice kedua (multi-slice): first_mb != 0 → tetap frame yang sama
  const s2 = Buffer.alloc(300, 0x5a);
  s2[0] = key ? 0x65 : 0x41;
  s2[1] = 0x40;
  parts.push(SC4, s2);
  return Buffer.concat(parts);
}
function frameId(au) {
  // cari slice pertama (0x65/0x41 diikuti 0x88)
  for (let i = 0; i < au.length - 6; i++) {
    if ((au[i] === 0x65 || au[i] === 0x41) && au[i + 1] === 0x88 && au[i - 1] === 1) return au.readUInt32BE(i + 2);
  }
  return -1;
}

async function unitTests() {
  console.log('\n[1] H264Splitter');

  await test('memecah aliran menjadi 1 AU per frame (chunk acak, tanpa idle flush)', () => {
    const frames = [];
    for (let i = 0; i < 40; i++) frames.push(frame(i, i % 10 === 0));
    const stream = Buffer.concat(frames);
    const aus = [];
    const sp = new H264Splitter((au) => aus.push(au), { idleFlushMs: -1 });
    let pos = 0;
    let seed = 7;
    while (pos < stream.length) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      const len = 1 + (seed % 4000);
      sp.push(stream.subarray(pos, pos + len));
      pos += len;
    }
    // Keluarkan AU terakhir di EOF
    sp.flush();
    assert.strictEqual(aus.length, 40);
    aus.forEach((au, i) => {
      assert.strictEqual(frameId(au.data), i, `urutan frame ${i}`);
      assert.strictEqual(au.isKey, i % 10 === 0);
      assert.strictEqual(au.hasParamSets, i % 10 === 0);
      assert.ok(au.data.equals(frames[i]) || au.data.equals(frames[i].subarray(0)), `isi AU ${i} identik`);
    });
    sp.destroy();
  });

  await test('idle flush mengeluarkan frame terakhir tanpa menunggu frame berikutnya', async () => {
    const aus = [];
    const sp = new H264Splitter((au) => aus.push(au), { idleFlushMs: 4 });
    sp.push(frame(0, true));
    await sleep(30);
    assert.strictEqual(aus.length, 1);
    assert.ok(aus[0].data.equals(frame(0, true)));
    sp.push(frame(1, false));
    await sleep(30);
    assert.strictEqual(aus.length, 2);
    assert.strictEqual(frameId(aus[1].data), 1);
    sp.destroy();
  });

  await test('flush prematur terdeteksi → onDesync dipanggil', async () => {
    let desync = 0;
    const sp = new H264Splitter(() => {}, { idleFlushMs: 2, onDesync: () => desync++ });
    const f = frame(0, true);
    sp.push(f.subarray(0, 3000));
    await sleep(25);
    sp.push(f.subarray(3000, 3500)); // lanjutan tanpa start code
    assert.strictEqual(desync, 1);
    sp.destroy();
  });

  await test('start code terbelah 1 byte per chunk tidak memicu desync', () => {
    let desync = 0;
    const aus = [];
    const sp = new H264Splitter((au) => aus.push(au), { idleFlushMs: -1, onDesync: () => desync++ });
    const f0 = frame(0, true);
    const f1 = frame(1, false);
    const stream = Buffer.concat([f0, f1]);
    // Kirim 1 byte per chunk untuk 30 byte pertama (membelah start code)
    for (let i = 0; i < 30; i++) sp.push(stream.subarray(i, i + 1));
    sp.push(stream.subarray(30));
    sp.flush();
    assert.strictEqual(desync, 0);
    assert.strictEqual(aus.length, 2);
    assert.ok(aus[0].data.equals(f0));
    assert.ok(aus[1].data.equals(f1));
    sp.destroy();
  });

  await test('withParamSets menambahkan SPS/PPS ke IDR yang tidak membawanya', () => {
    const aus = [];
    const sp = new H264Splitter((au) => aus.push(au), { idleFlushMs: -1 });
    sp.push(Buffer.concat([frame(0, true), SC4, Buffer.from([0x65, 0x88, 0, 0, 0, 1, 0x11])]));
    sp.flush();
    assert.strictEqual(aus.length, 2);
    const idrOnly = aus[1];
    assert.ok(idrOnly.isKey && !idrOnly.hasParamSets);
    const out = sp.withParamSets(idrOnly);
    assert.strictEqual(out[4] & 0x1f, 7);
    sp.destroy();
  });

  console.log('\n[2] Network & argumen FFmpeg');
  await test('isLanAddress hanya menerima alamat lokal', () => {
    for (const ok of ['192.168.1.20', '::ffff:10.0.0.5', '172.20.1.1', '127.0.0.1', '::1', 'fe80::1', '169.254.3.4']) {
      assert.ok(isLanAddress(ok), ok);
    }
    for (const bad of ['8.8.8.8', '::ffff:1.1.1.1', '100.64.0.1', '2001:db8::1', '', null]) {
      assert.ok(!isLanAddress(bad), String(bad));
    }
  });
  await test('getLanAddresses mengembalikan IPv4 non-internal terurut', () => {
    const list = getLanAddresses();
    console.log(`      ${list.map((a) => a.label + (a.recommended ? ' ★' : '')).join('\n      ') || '(tidak ada adapter)'}`);
    for (const a of list) assert.match(a.address, /^\d+\.\d+\.\d+\.\d+$/);
  });
  await test('normalizeConfig membatasi nilai ke rentang PRD', () => {
    assert.deepStrictEqual(normalizeConfig({ fps: 60, encoder: 'x', bitrate: 99999, port: 1, outputIndex: -2 }), {
      fps: 20,
      encoder: 'cpu',
      bitrate: 4000,
      port: 1024,
      outputIndex: 0,
    });
  });
  await test('buildFfmpegArgs memakai ddagrab + preset encoder', () => {
    const a = buildFfmpegArgs({ outputIndex: 1, fps: 20, encoder: 'cpu', bitrate: 2500 }).join(' ');
    assert.ok(a.includes('ddagrab=output_idx=1:framerate=20:draw_mouse=1,hwdownload,format=bgra'));
    assert.ok(a.includes('-c:v libx264 -preset ultrafast -tune zerolatency -profile:v baseline -bf 0'));
    assert.ok(a.includes('-g 20 -b:v 2500k -maxrate 3000k -bufsize 1500k'));
    assert.ok(a.endsWith('-flush_packets 1 -f h264 pipe:1'));
    const n = buildFfmpegArgs({ encoder: 'nvenc', fps: 30, bitrate: 3000 }).join(' ');
    assert.ok(n.includes('h264_nvenc -preset p1 -tune ull -zerolatency 1') && n.includes('-bsf:v dump_extra'));
  });
}

/* ----------------------------- Server integration ---------------------------- */
function httpGet(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode, body, type: res.headers['content-type'] }));
      })
      .on('error', reject);
  });
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
}

async function serverTests(label, commandFactory, { expectRealH264 = false, port }) {
  console.log(`\n[${label}]`);
  const viewerEvents = [];
  const errors = [];
  const server = new StreamServer({
    config: { port, fps: 20, encoder: 'cpu', bitrate: 2500, outputIndex: 0 },
    commandFactory,
    onViewerCountChange: (n) => viewerEvents.push(n),
    onError: (m) => errors.push(m),
  });
  await server.start();
  const base = `http://127.0.0.1:${port}`;

  await test('HTTP menyajikan web client & JMuxer lokal', async () => {
    const page = await httpGet(`${base}/`);
    assert.strictEqual(page.status, 200);
    assert.ok(page.body.includes('/lib/jmuxer.min.js'));
    const lib = await httpGet(`${base}/lib/jmuxer.min.js`);
    assert.strictEqual(lib.status, 200);
    assert.ok(lib.body.length > 20000 && /javascript/.test(lib.type));
    const js = await httpGet(`${base}/client.js`);
    assert.strictEqual(js.status, 200);
  });

  await test('FFmpeg tidak berjalan sebelum ada viewer', () => {
    assert.strictEqual(server.getStatus().capturing, false);
  });

  let pid;
  await test('viewer pertama memicu capture; pesan biner pertama = keyframe + SPS/PPS', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const msgs = [];
    const binaries = [];
    ws.on('message', (d, isBinary) => (isBinary ? binaries.push(d) : msgs.push(JSON.parse(String(d)))));
    await new Promise((r, j) => {
      ws.once('open', r);
      ws.once('error', j);
    });
    const t0 = Date.now();
    while (binaries.length < 25 && Date.now() - t0 < 8000) await sleep(50);
    assert.strictEqual(msgs[0].type, 'config');
    assert.strictEqual(msgs[0].fps, 20);
    assert.ok(binaries.length >= 25, `menerima ${binaries.length} frame`);
    const first = binaries[0];
    const types = [];
    for (let i = 0; i < Math.min(first.length - 3, 2000); i++) {
      if (first[i] === 0 && first[i + 1] === 0 && first[i + 2] === 1) types.push(first[i + 3] & 0x1f);
    }
    assert.ok(types.includes(7) && types.includes(8) && types.includes(5), `NAL pertama: ${types.join(',')}`);
    assert.strictEqual(server.viewerCount, 1);
    assert.ok(server.getStatus().capturing);
    pid = server.ffmpeg.pid;
    if (!expectRealH264) {
      const ids = binaries.map((b) => frameId(b)).filter((x) => x >= 0);
      for (let i = 1; i < ids.length; i++) assert.strictEqual(ids[i], ids[i - 1] + 1, 'tiap pesan = 1 frame berurutan');
    }
    console.log(`      ${binaries.length} frame diterima dalam ${Date.now() - t0} ms, keyframe ${first.length} B`);

    // viewer kedua join di tengah → juga mulai dari keyframe
    const ws2 = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const b2 = [];
    ws2.on('message', (d, isBinary) => isBinary && b2.push(d));
    await new Promise((r) => ws2.once('open', r));
    const t1 = Date.now();
    while (b2.length < 1 && Date.now() - t1 < 4000) await sleep(20);
    assert.ok(b2.length >= 1, 'viewer kedua menerima frame');
    let hasIdr = false;
    for (let i = 0; i < b2[0].length - 3; i++) {
      if (b2[0][i] === 0 && b2[0][i + 1] === 0 && b2[0][i + 2] === 1 && (b2[0][i + 3] & 0x1f) === 5) hasIdr = true;
    }
    assert.ok(hasIdr, 'frame pertama viewer kedua adalah IDR');
    assert.strictEqual(server.viewerCount, 2);

    // Tutup semua tab → FFmpeg harus mati < 2 detik
    ws.close();
    ws2.close();
    const tClose = Date.now();
    while ((server.getStatus().capturing || pidAlive(pid)) && Date.now() - tClose < 4000) await sleep(25);
    const elapsed = Date.now() - tClose;
    assert.ok(!server.getStatus().capturing, 'status capture mati');
    assert.ok(!pidAlive(pid), 'proses encoder sudah keluar');
    assert.ok(elapsed < 2000, `berhenti dalam ${elapsed} ms`);
    console.log(`      proses encoder berhenti ${elapsed} ms setelah semua tab ditutup`);
    assert.deepStrictEqual(viewerEvents.slice(-4), [1, 2, 1, 0].slice(-viewerEvents.slice(-4).length));
  });

  await test('stop() mematikan server & menolak koneksi baru', async () => {
    await server.stop();
    await assert.rejects(httpGet(`${base}/`));
  });

  if (errors.length) console.log(`      (error dilaporkan: ${errors.join(' | ')})`);
}

/* ----------------------------------- Main ---------------------------------- */
(async () => {
  await unitTests();

  const node = process.execPath;
  const fake = path.join(__dirname, 'fake-encoder.js');
  await serverTests('3 StreamServer + encoder sintetis', (cfg) => ({ command: node, args: [fake, String(cfg.fps)] }), {
    port: 39123,
  });

  const ff = await probeFfmpeg(resolveFfmpegPath());
  console.log(`\n[4] FFmpeg asli: ${ff.message}`);
  if (ff.found) {
    const ffPath = ff.path;
    await serverTests(
      '4a StreamServer + FFmpeg testsrc (libx264)',
      (cfg) => ({
        command: ffPath,
        args: buildFfmpegArgs(cfg).map((a) =>
          a.startsWith('ddagrab=') ? `testsrc2=size=1280x720:rate=${cfg.fps},format=bgra` : a
        ),
      }),
      { port: 39124, expectRealH264: true }
    );
    if (ff.hasDdagrab) {
      console.log('\n[4b] Uji ddagrab (capture desktop asli)');
      for (const idx of [0, 1]) {
        const r = await testCapture({ outputIndex: idx, encoder: 'cpu', fps: 20, bitrate: 2500 }, ffPath);
        console.log(`      output_idx ${idx}: ${r.ok ? '✓' : '✗'} ${r.message}`);
      }
      for (const enc of ['qsv', 'nvenc', 'amf']) {
        if (!ff.encoders[enc]) continue;
        const r = await testCapture({ outputIndex: 0, encoder: enc, fps: 20, bitrate: 2500 }, ffPath);
        console.log(`      encoder ${enc}: ${r.ok ? '✓' : '✗'} ${r.message}`);
      }
    }
  } else {
    console.log('      (dilewati — jalankan `npm run fetch-ffmpeg` untuk menguji dengan FFmpeg asli)');
  }

  console.log(`\nHasil: ${passed} lulus, ${failed} gagal`);
  process.exit(failed ? 1 : 0);
})();
