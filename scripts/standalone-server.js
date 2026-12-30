'use strict';

/**
 * Jalankan stream server tanpa Electron (untuk debugging / headless).
 *   node scripts/standalone-server.js [--port 3000] [--fps 20] [--encoder cpu] [--bitrate 2500] [--output 1]
 */

const { StreamServer, probeFfmpeg } = require('../src/stream-server');
const { getLanAddresses } = require('../src/network');

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

(async () => {
  const config = {
    port: Number(arg('port', 3000)),
    fps: Number(arg('fps', 20)),
    encoder: arg('encoder', 'cpu'),
    bitrate: Number(arg('bitrate', 2500)),
    outputIndex: Number(arg('output', 1)),
  };
  const ff = await probeFfmpeg();
  console.log(ff.message, ff.path ? `(${ff.path})` : '');

  const server = new StreamServer({
    config,
    onViewerCountChange: (n) => console.log(`viewers: ${n}`),
    onError: (m) => console.error(`ERROR: ${m}`),
    onLog: (l) => console.log(l),
  });
  await server.start();
  for (const a of getLanAddresses()) {
    console.log(`  ${a.recommended ? '★' : ' '} http://${a.address}:${server.config.port}  (${a.name}${a.isVirtual ? ', virtual' : ''})`);
  }

  const shutdown = async () => {
    await server.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('exit', () => server.killSync());
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
