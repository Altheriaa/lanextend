/* LanExtend Web Client — JMuxer (lokal) + WebSocket + Wake Lock. 100% offline LAN. */
(function () {
  'use strict';

  var RECONNECT_DELAY_MS = 1500;
  var STALE_TIMEOUT_MS = 4500; // tidak ada pesan apa pun dari host → anggap koneksi mati
  var DRIFT_CHECK_MS = 1000;
  var MAX_DRIFT_S = 0.5;
  var IDLE_HIDE_MS = 3000;
  var MAX_PENDING_FRAMES = 30;

  var video = document.getElementById('player');
  var body = document.body;
  var badgeText = document.getElementById('badgeText');
  var overlayTitle = document.getElementById('overlayTitle');
  var overlayText = document.getElementById('overlayText');
  var fitBtn = document.getElementById('fitBtn');
  var fsBtn = document.getElementById('fullscreenBtn');
  var fsLabel = document.getElementById('fsLabel');
  var reconnectBtn = document.getElementById('reconnectBtn');

  var ws = null;
  var jmuxer = null;
  var muxerReady = false;
  var pendingFrames = [];
  var fps = 20;
  var reconnectTimer = null;
  var lastMessageAt = 0;
  var gotFrame = false;
  var wakeLock = null;
  var idleTimer = null;
  var hostStopped = false;

  /* ------------------------------ Status UI ------------------------------ */

  function setState(state, title, text) {
    var prev = body.getAttribute('data-state');
    body.setAttribute('data-state', state);
    var labels = {
      connecting: 'Menghubungkan',
      waiting: 'Menunggu stream',
      live: 'Live',
      disconnected: 'Terputus',
      error: 'Error',
    };
    badgeText.textContent = labels[state] || state;
    if (title) overlayTitle.textContent = title;
    if (text !== undefined) overlayText.textContent = text;
    if (prev !== state) wake();
  }

  /* -------------------------------- JMuxer ------------------------------- */

  function feedFrame(bytes) {
    if (!jmuxer) return;
    jmuxer.feed({
      video: bytes,
      duration: Math.round(1000 / fps),
      isLastVideoFrameComplete: true, // server mengirim tepat 1 frame utuh per pesan
    });
    if (!gotFrame) {
      gotFrame = true;
      setState('live');
      requestWakeLock();
      playVideo();
    }
  }

  function flushPending() {
    if (!muxerReady || !jmuxer || !pendingFrames.length) return;
    var queue = pendingFrames;
    pendingFrames = [];
    for (var i = 0; i < queue.length; i++) {
      feedFrame(queue[i]);
    }
  }

  function createMuxer() {
    destroyMuxer();
    if (typeof JMuxer === 'undefined') {
      setState('error', 'Library JMuxer gagal dimuat', 'Muat ulang halaman (Cmd+R).');
      return;
    }
    muxerReady = false;
    pendingFrames = [];
    var instance = new JMuxer({
      node: video,
      mode: 'video',
      flushingTime: 0,
      maxDelay: MAX_DRIFT_S * 1000,
      fps: fps,
      clearBuffer: true,
      debug: false,
      onReady: function () {
        if (jmuxer !== instance) return;
        muxerReady = true;
        flushPending();
      },
      onUnsupportedCodec: function (codec) {
        if (jmuxer !== instance) return;
        setState('error', 'Browser tidak mendukung codec video', 'Codec ' + (codec || 'H.264') + ' tidak didukung MSE.');
      },
      onError: function () {
        if (jmuxer !== instance) return;
        // Buffer MSE rusak → buat ulang & minta keyframe baru dari host.
        requestResync();
      },
    });
    jmuxer = instance;
  }

  function destroyMuxer() {
    muxerReady = false;
    pendingFrames = [];
    if (jmuxer) {
      try {
        jmuxer.destroy();
      } catch (e) {
        /* ignore */
      }
      jmuxer = null;
    }
    // Bersihkan elemen <video> agar memori MSE lama dilepas.
    try {
      video.pause();
      video.removeAttribute('src');
      while (video.firstChild) video.removeChild(video.firstChild);
      video.load();
    } catch (e) {
      /* ignore */
    }
  }

  function requestResync() {
    gotFrame = false;
    createMuxer();
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'resync' }));
  }

  /* ------------------------------ WebSocket ------------------------------ */

  function connect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    closeSocket();
    hostStopped = false;
    gotFrame = false;
    setState('connecting', 'Menghubungkan ke LanExtend Host…', 'Pastikan Mac dan PC berada di jaringan lokal yang sama.');

    var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    var socket;
    try {
      socket = new WebSocket(proto + location.host + '/ws');
    } catch (e) {
      scheduleReconnect();
      return;
    }
    socket.binaryType = 'arraybuffer';
    ws = socket;
    lastMessageAt = Date.now();

    socket.onopen = function () {
      if (ws !== socket) return;
      lastMessageAt = Date.now();
      setState('waiting', 'Terhubung — menunggu frame pertama…', 'Host sedang menyalakan capture layar.');
    };

    socket.onmessage = function (ev) {
      if (ws !== socket) return;
      lastMessageAt = Date.now();
      if (typeof ev.data === 'string') {
        handleControl(ev.data);
        return;
      }
      if (!jmuxer) createMuxer();
      if (!jmuxer) return;
      var bytes = new Uint8Array(ev.data);
      if (!muxerReady) {
        // Tunggu MediaSource `sourceopen` agar initSegment tidak terbuang oleh JMuxer.
        if (pendingFrames.length >= MAX_PENDING_FRAMES) {
          pendingFrames = [];
          if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'resync' }));
          return;
        }
        pendingFrames.push(bytes);
        return;
      }
      feedFrame(bytes);
    };

    socket.onclose = function () {
      if (ws !== socket) return;
      ws = null;
      destroyMuxer();
      if (hostStopped) {
        setState('disconnected', 'Host dihentikan', 'Menunggu host aktif kembali…');
      } else {
        setState('disconnected', 'Koneksi terputus', 'Menyambung ulang dalam ' + RECONNECT_DELAY_MS / 1000 + ' detik…');
      }
      scheduleReconnect();
    };

    socket.onerror = function () {
      /* onclose akan menyusul */
    };
  }

  function handleControl(text) {
    var msg;
    try {
      msg = JSON.parse(text);
    } catch (e) {
      return;
    }
    if (msg.type === 'config') {
      if (msg.fps) fps = msg.fps;
      if (!jmuxer) createMuxer();
    } else if (msg.type === 'error') {
      if (!gotFrame) setState('error', 'Host gagal menangkap layar', msg.message || 'Periksa aplikasi LanExtend Host di Windows.');
    } else if (msg.type === 'stopped') {
      hostStopped = true;
    }
  }

  function closeSocket() {
    if (!ws) return;
    var old = ws;
    ws = null;
    old.onopen = old.onmessage = old.onclose = old.onerror = null;
    try {
      old.close();
    } catch (e) {
      /* ignore */
    }
    destroyMuxer();
  }

  function scheduleReconnect(delay) {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, delay === undefined ? RECONNECT_DELAY_MS : delay);
  }

  function reconnectNow() {
    closeSocket();
    connect();
  }

  /* --------------------------- Anti-drift & watchdog --------------------------- */

  function playVideo() {
    var p = video.play();
    if (p && p.catch) p.catch(function () {});
  }

  setInterval(function () {
    // Watchdog: Wi-Fi putus sering tidak memicu onclose dengan cepat.
    if (ws && Date.now() - lastMessageAt > STALE_TIMEOUT_MS) {
      closeSocket();
      setState('disconnected', 'Koneksi hilang', 'Menyambung ulang…');
      scheduleReconnect(0);
      return;
    }
    // Anti-drift catch-up: selalu tampilkan frame terbaru.
    var b = video.buffered;
    if (gotFrame && b && b.length > 0 && !video.seeking) {
      var end = b.end(b.length - 1);
      if (end - video.currentTime > MAX_DRIFT_S || video.currentTime < b.start(0)) {
        video.currentTime = Math.max(b.start(b.length - 1), end - 0.05);
      }
      if (video.paused) playVideo();
    }
  }, DRIFT_CHECK_MS);

  /* --------------------------------- Wake Lock -------------------------------- */

  function requestWakeLock() {
    if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    if (wakeLock && !wakeLock.released) return;
    navigator.wakeLock
      .request('screen')
      .then(function (lock) {
        wakeLock = lock;
        lock.addEventListener('release', function () {
          wakeLock = null;
        });
      })
      .catch(function () {
        /* butuh interaksi pengguna / tidak didukung */
      });
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') {
      requestWakeLock();
      if (!ws && !reconnectTimer) connect();
    }
  });

  /* -------------------------------- Fullscreen -------------------------------- */

  function isFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement);
  }

  function toggleFullscreen() {
    var root = document.documentElement;
    if (isFullscreen()) {
      (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    } else if (root.requestFullscreen) {
      root.requestFullscreen({ navigationUI: 'hide' }).catch(function () {});
    } else if (root.webkitRequestFullscreen) {
      root.webkitRequestFullscreen();
    } else if (video.webkitEnterFullscreen) {
      video.webkitEnterFullscreen();
    }
    requestWakeLock();
  }

  function onFullscreenChange() {
    fsLabel.textContent = isFullscreen() ? 'Keluar' : 'Fullscreen';
  }
  document.addEventListener('fullscreenchange', onFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onFullscreenChange);

  /* --------------------------------- Fit mode --------------------------------- */

  function setFit(mode) {
    mode = mode === 'cover' ? 'cover' : 'contain';
    body.setAttribute('data-fit', mode);
    fitBtn.textContent = mode === 'cover' ? 'Cover' : 'Contain';
    try {
      localStorage.setItem('lanextend.fit', mode);
    } catch (e) {
      /* ignore */
    }
  }

  function toggleFit() {
    setFit(body.getAttribute('data-fit') === 'cover' ? 'contain' : 'cover');
  }

  /* ------------------------------ Auto-hide toolbar ----------------------------- */

  function wake() {
    body.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(function () {
      if (body.getAttribute('data-state') === 'live') body.classList.add('idle');
      else wake();
    }, IDLE_HIDE_MS);
  }

  ['mousemove', 'mousedown', 'touchstart', 'keydown', 'wheel'].forEach(function (evt) {
    document.addEventListener(evt, wake, { passive: true });
  });

  /* ---------------------------------- Bindings --------------------------------- */

  fsBtn.addEventListener('click', toggleFullscreen);
  fitBtn.addEventListener('click', toggleFit);
  reconnectBtn.addEventListener('click', reconnectNow);
  video.addEventListener('dblclick', toggleFullscreen);
  document.addEventListener('click', requestWakeLock);
  document.addEventListener('keydown', function (e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    var k = e.key.toLowerCase();
    if (k === 'f') toggleFullscreen();
    else if (k === 'c') toggleFit();
    else if (k === 'r') reconnectNow();
  });
  window.addEventListener('online', function () {
    if (!ws || ws.readyState !== WebSocket.OPEN) reconnectNow();
  });

  var savedFit = null;
  try {
    savedFit = localStorage.getItem('lanextend.fit');
  } catch (e) {
    /* ignore */
  }
  setFit(savedFit || 'contain');
  wake();
  connect();
})();
