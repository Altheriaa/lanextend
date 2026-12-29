# `IMPLEMENTATION.md` — Panduan Implementasi Teknis

## 1. Arsitektur Sistem & Tech Stack

Alur data berjalan satu arah dengan jalur sependek mungkin di jaringan lokal:

1. **Virtual Display (Windows):** Driver *Indirect Display Driver* (IDD / VDD) membuat monitor virtual ke-2 yang dikenali sistem operasi.
2. **Desktop Host & Process Manager (Electron + Node.js):** Menyediakan UI pengaturan, System Tray, manajemen siklus hidup server, dan IPC bridge.
3. **Capture & Encode Engine (FFmpeg):** Menangkap framebuffer GPU langsung melalui filter `ddagrab` (DXGI Desktop Duplication) dan mengompresnya menjadi *raw H.264 Annex-B* berlatensi rendah.
4. **Local Transport Server (Express + `ws`):** Menyajikan halaman statis Web Client beserta library lokal, serta memancarkan *chunk* biner H.264 lewat WebSocket.
5. **Web Viewer (Mac Browser + JMuxer):** Membungkus aliran raw H.264 menjadi fragmen MP4 secara real-time untuk diputar langsung oleh *Media Source Extensions* (MSE) HTML5 `<video>`.

### Daftar Dependensi

* **Runtime & Desktop:** Node.js (LTS / terbaru), `electron` (devDependency), `electron-builder` (packaging `.exe`).
* **Server & Utilitas:** `express`, `ws`, `qrcode` (generate QR Code offline di Host UI).
* **Client Library (Offline):** `jmuxer` (disajikan langsung dari `node_modules/jmuxer/dist`).
* **System Binary:** `ffmpeg` versi terbaru (mendukung filter `ddagrab` — FFmpeg 6.0 ke atas).

---

## 2. Struktur Direktori Proyek

```text
lan-extend/
├── package.json
├── resources/
│   ├── icon.png                 # Ikon aplikasi & System Tray (32x32 / 256x256)
│   └── bin/
│       └── ffmpeg.exe           # (Opsional saat build .exe) Binary FFmpeg mandiri
├── src/
│   ├── main.js                  # Entry point Electron, System Tray, IPC, Lifecycle
│   ├── preload.js               # ContextBridge aman antara Host UI dan Main Process
│   ├── config-store.js          # Simpan/muat preferensi terakhir (JSON di userData)
│   ├── stream-server.js         # Modul Express + WebSocket + FFmpeg manager
│   ├── host-ui/
│   │   ├── index.html           # Antarmuka Control Panel Windows
│   │   ├── styles.css           # Styling dark mode minimalis
│   │   └── renderer.js          # Logika UI, IPC call, render QR Code
│   └── web-client/
│       ├── index.html           # Viewer extended display untuk browser Mac
│       └── client.js            # Logika JMuxer, WebSocket reconnect, Wake Lock
└── docs/
    ├── PRD.md
    └── IMPLEMENTATION.md
```

---

## 3. Rencana Implementasi Bertahap

### Fase 1: Prasyarat Lingkungan Windows

Sebelum menulis kode, siapkan dependensi sistem di Windows Host:

1. **Pasang Virtual Display Driver:** Instal driver open-source berbasis IDD (seperti *Virtual Display Driver / VDD*) atau gunakan *HDMI Dummy Plug*.
2. **Konfigurasi Display Windows:** Buka *Display Settings* → pilih **Extend these displays** → atur Monitor 2 ke resolusi `1920x1080` atau `1280x720` pada refresh rate `30Hz` dan skala `100%` atau `125%` agar teks chat tajam.
3. **Verifikasi Dukungan `ddagrab` pada FFmpeg:**

   ```bash
   ffmpeg -filters | findstr ddagrab
   ```

   Pastikan `ddagrab` muncul pada output.
4. **Aturan Windows Firewall (Private Network):** Jalankan PowerShell sebagai Administrator agar Mac bisa mengakses port `3000`:

   ```powershell
   New-NetFirewallRule -DisplayName "LanExtend Local Server" -Direction Inbound -Protocol TCP -LocalPort 3000 -Profile Private -Action Allow
   ```

---

### Fase 2: Inisialisasi Proyek & `package.json`

Inisialisasi proyek dan pasang seluruh dependensi:

```bash
mkdir lan-extend && cd lan-extend
npm init -y
npm install express ws jmuxer qrcode
npm install --save-dev electron electron-builder
```

Konfigurasi inti `package.json`:

```json
{
  "name": "lan-extend",
  "version": "1.0.0",
  "description": "Lightweight LAN Extended Display Host for Windows to Mac Web Client",
  "main": "src/main.js",
  "scripts": {
    "start": "electron .",
    "build:win": "electron-builder --win --x64"
  },
  "build": {
    "appId": "com.lanextend.host",
    "productName": "LanExtend Host",
    "files": ["src/**/*", "resources/icon.png", "package.json"],
    "extraResources": [
      {
        "from": "resources/bin/ffmpeg.exe",
        "to": "bin/ffmpeg.exe"
      }
    ],
    "win": {
      "target": "nsis",
      "icon": "resources/icon.png"
    }
  }
}
```

---

### Fase 3: Modul Streaming Engine (`src/stream-server.js`)

Tanggung jawab utama modul ini adalah mengisolasi logika server jaringan dan kontrol proses FFmpeg agar mudah diuji terpisah dari Electron.

#### 1. Resolve Path FFmpeg (Dev vs Production)

Saat development gunakan `ffmpeg` dari sistem `PATH`; saat sudah di-build menjadi `.exe`, arahkan ke `path.join(process.resourcesPath, 'bin', 'ffmpeg.exe')` jika file tersebut ada.

#### 2. Mapping Argumen Encoder

Sediakan 4 preset encoder rendah beban:

| Key | Flag FFmpeg | Rekomendasi Penggunaan |
| :--- | :--- | :--- |
| `cpu` | `-c:v libx264 -preset ultrafast -tune zerolatency -profile:v baseline -bf 0` | **Default paling aman** saat OBS & TikTok Live Studio memakai GPU/NVENC. |
| `qsv` | `-c:v h264_qsv -preset veryfast -low_power 1` | **Terbaik** jika PC memakai CPU Intel dengan iGPU aktif (beban GPU utama 0%). |
| `nvenc` | `-c:v h264_nvenc -preset p1 -tune ull -zerolatency 1 -bsf:v dump_extra` | Beban CPU nyaris 0%; gunakan jika beban GPU saat gaming masih longgar. |
| `amf` | `-c:v h264_amf -usage ultralowlatency -quality speed` | Alternatif hardware encoder untuk GPU AMD Radeon. |

Flag umum yang selalu disertakan:

* Input DXGI: `-f lavfi -i ddagrab=output_idx=${monitorIndex}:framerate=${fps}:draw_mouse=1,hwdownload,format=bgra`
* Format warna: `-pix_fmt yuv420p`
* Keyframe & bitrate: `-g ${fps} -b:v ${bitrate}k -maxrate ${Math.round(bitrate * 1.2)}k -bufsize ${Math.round(bitrate * 0.6)}k`
* Output pipe: `-f h264 pipe:1`

#### 3. Mekanisme Anti-Delay & Cleanup

* **Backpressure Guard:** Sebelum `client.send(chunk)`, cek `client.readyState === WebSocket.OPEN && client.bufferedAmount < 512 * 1024`. Jika buffer melebihi 512 KB, lewati *chunk* tersebut agar *stream* tidak tertinggal.
* **Event Listener Viewer:** Setiap kali client terhubung/terputus, kirim callback `onViewerCountChange(wss.clients.size)` ke `main.js` agar status di UI Host dan tooltip System Tray ikut terbarui.
* **Anti-Zombie Process:** Saat `stopFFmpeg()` dipanggil, kirim `SIGTERM`; jika proses belum berhenti dalam 1,5 detik, paksa dengan `SIGKILL` (`ffmpegProcess.kill('SIGKILL')`). Tangkap juga event `stderr` untuk mendeteksi error (misalnya `output_idx` tidak valid) dan teruskan pesan error singkat ke UI Host.

---

### Fase 4: Electron Host, IPC & Gaming Mode (`src/main.js`, `src/preload.js`)

#### 1. Kontrak IPC (`preload.js`)

Ekspos hanya API terbatas melalui `contextBridge.exposeInMainWorld('hostAPI', ...)`:

* `getSystemInfo()` → Mengembalikan daftar display, daftar IPv4 lokal, konfigurasi tersimpan, dan status server.
* `generateQR(url)` → Menghasilkan Data URL gambar PNG QR Code memakai library `qrcode` (offline).
* `startHost(config)` → Menyalakan `stream-server.js` dan menyimpan konfigurasi terakhir ke `config-store.js`.
* `stopHost()` → Mematikan server dan FFmpeg.
* `enterGamingMode()` → Menutup & menghancurkan `mainWindow` sementara proses tetap berjalan di System Tray.
* `onStatusUpdate(callback)` → Mendengarkan update jumlah viewer atau error FFmpeg secara real-time saat UI terbuka.

#### 2. Pola Destroy-Window-on-Tray (`main.js`)

* Hindari menggunakan `mainWindow.hide()` saat masuk Gaming Mode karena proses renderer Chromium tetap menahan memori RAM dan konteks GPU.
* Saat server berstatus `running` dan pengguna menekan tombol **Gaming Mode** atau tombol **X**, biarkan jendela hancur (`mainWindow = null`) dan cegah `app.quit()` di event `window-all-closed`.
* Ketika pengguna melakukan klik ganda pada ikon System Tray atau memilih menu **Buka Pengaturan**, panggil ulang `createWindow()` yang langsung menarik status terkini melalui `getSystemInfo()`.
* Pada event `before-quit` dan `process.on('exit')`, pastikan `stopServer()` selalu dieksekusi agar tidak ada `ffmpeg.exe` tersisa.

#### 3. Sinkronisasi Index Monitor (`output_idx`)

Urutan array `screen.getAllDisplays()` pada Electron terkadang berbeda dengan urutan `output_idx` pada DXGI Windows apabila posisi monitor diatur ulang.

* Tampilkan label yang menyertakan dimensi dan koordinat (contoh: `Index 1 — 1920x1080 [Secondary]`).
* Sediakan opsi manual memilih `Output Index (0, 1, 2)` di Host UI sebagai *fallback* cepat apabila layar yang tertangkap tertukar dengan monitor utama.

---

### Fase 5: Host Control Panel UI (`src/host-ui/`)

Bangun antarmuka ringan tanpa framework frontend berat (cukup Vanilla HTML/CSS/JS agar waktu buka jendela dari Tray di bawah 150 ms):

* **Header:** Judul aplikasi + indikator status (`Offline`, `Standby - Menunggu Mac`, `Streaming - 1 Client`).
* **Panel Konfigurasi:**
  * Select **Target Monitor** (`output_idx`) + tombol refresh daftar monitor.
  * Select **Encoder** (`CPU Ultrafast`, `Intel QuickSync`, `NVIDIA NVENC`, `AMD AMF`).
  * Segmented buttons **FPS** (`15`, `20`, `30`) dan input **Bitrate** (default `2500` kbps) + **Port** (default `3000`).
* **Panel Koneksi (muncul saat aktif):**
  * Dropdown pilihan Network Interface (jika PC punya lebih dari satu adapter seperti Ethernet + WSL/Docker vEthernet — filter atau tandai adapter fisik LAN/Wi-Fi agar pengguna tidak salah pilih IP virtual `172.x.x.x` dari Docker/WSL!).
  * URL lengkap + tombol **Copy** + gambar **QR Code**.
* **Action Bar:** Tombol **Start / Stop Host** dan tombol **Masuk Gaming Mode (Tray)**.

---

### Fase 6: Mac Web Client (`src/web-client/`)

Fokus utama sisi web adalah latensi rendah, ketahanan jangka panjang, dan kenyamanan tanpa menyentuh Mac saat sedang bermain game.

1. **Integrasi JMuxer Lokal:** Muat `/lib/jmuxer.min.js` dari Express static route dengan konfigurasi:

   ```javascript
   jmuxer = new JMuxer({
     node: 'player',
     mode: 'video',
     flushingTime: 0,
     fps: currentFps,
     clearBuffer: true,
     debug: false
   });
   ```

   *(Catatan: Aktifkan `clearBuffer: true` untuk mencegah pertumbuhan memori di tab browser selama sesi streaming berjam-jam).*
2. **Screen Wake Lock API:** Panggil `navigator.wakeLock.request('screen')` saat stream terhubung (dan panggil ulang pada event `visibilitychange`) agar layar Mac tidak redup atau masuk mode sleep saat pengguna fokus main game.
3. **Resilient Auto-Reconnect:** Jika WebSocket terputus (`onclose`), hancurkan instance `jmuxer` lama, bersihkan elemen `<video>`, lalu coba sambung ulang setiap 1500 ms dengan indikator status yang jelas.
4. **Anti-Drift Catch-Up:** Pasang interval pengecekan setiap 5 detik pada `video.buffered`. Jika selisih antara ujung buffer dan `video.currentTime` melebihi `0.5` detik, lompatkan `video.currentTime` ke `buffered.end(0) - 0.05` agar tampilan selalu sinkron real-time.
5. **Auto-Hide Toolbar:** Sembunyikan tombol Fullscreen dan status badge secara otomatis setelah mouse diam selama 3 detik.

---

## 4. Risiko Teknis & Mitigasi

| Risiko | Dampak | Strategi Mitigasi |
| :--- | :--- | :--- |
| **Adapter Virtual (Docker/WSL/VPN) Terdeteksi sebagai IP Utama** | Pengguna menyalin IP `172.x.x.x` yang tidak bisa diakses Mac. | Filter atau urutkan IPv4 lokal di `main.js` agar memprioritaskan subnet LAN umum (`192.168.x.x`, `10.x.x.x`) dan menyembunyikan/menandai adapter virtual (`vEthernet`, `WSL`, `Hyper-V`). |
| **Perbedaan Perilaku MSE di Safari vs Chrome macOS** | Di beberapa versi Safari, decoding H.264 raw via JMuxer bisa sedikit lebih lambat start-nya dibanding Chromium. | Paksa parameter `-profile:v baseline -bf 0 -g <fps>` di FFmpeg agar keyframe hadir tiap 1 detik dan kompatibel penuh; rekomendasikan Chrome/Brave di Mac jika ingin latensi terendah. |
| **Proses `ffmpeg.exe` Tetap Hidup Setelah Crash** | Konsumsi CPU/GPU tetap berjalan meski aplikasi sudah ditutup. | Terapkan *cleanup handler* di `before-quit`, `SIGTERM`, dan `uncaughtException`, serta kirim `SIGKILL` fallback jika proses tidak merespons. |
| **Bentrokan Encoder dengan OBS + TikTok Live Studio** | *Encoding overloaded* atau *dropped frames* saat live dual-platform. | Jadikan `libx264 ultrafast` @ 20 FPS atau Intel `h264_qsv` sebagai preset default, bukan NVENC. |
| **Layar Virtual Mengganggu Penggunaan Harian** | Kursor mouse tersesat ke monitor virtual saat sedang tidak live. | Pisahkan panduan atau tambahkan tombol opsional (fase v1.1) untuk enable/disable device driver VDD melalui CLI Windows. |

---

## 5. Checklist Pengujian & Verifikasi (QA)

1. **Unit & Smoke Test:**
   * Jalankan `npm start`, pastikan daftar monitor dan IP LAN tampil akurat.
   * Uji pergantian encoder (`cpu`, `qsv`/`nvenc`) dan pastikan tidak ada error pada log `stderr` FFmpeg.
2. **Gaming & Streaming Load Test:**
   * Buka OBS + TikTok Live Studio + game 3D di Monitor 1, jalankan LanExtend di Tray Mode menangkap Monitor 2 ke Mac.
   * Pantau Task Manager Windows: pastikan tidak ada proses renderer Chromium aktif, RAM aplikasi di bawah 80 MB, dan FPS game tetap stabil.
3. **Resilience Test:**
   * Matikan dan nyalakan ulang Wi-Fi di Mac selama 5 detik → pastikan Web Client otomatis menyambung kembali dan tidak menumpuk *delay*.
   * Tutup tab browser di Mac → pastikan `ffmpeg.exe` langsung hilang dari Task Manager Windows.
4. **Build Test:**
   * Jalankan `npm run build:win`, instal hasil `.exe` di Windows, dan pastikan aplikasi berjalan mandiri dengan `ffmpeg.exe` yang sudah di-bundle.