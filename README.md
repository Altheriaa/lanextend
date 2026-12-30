# LanExtend — Local Network Extended Display

Aplikasi *extended display* ringan khusus jaringan lokal (LAN) untuk menghubungkan **PC Windows (Host)** ke **Mac (Web Client)** melalui browser tanpa aplikasi tambahan di Mac dan tanpa koneksi internet.

Dirancang khusus untuk **gaming sambil live streaming (OBS / TikTok Live Studio)**: memindahkan chat & dashboard live ke layar Mac dengan overhead CPU/GPU/RAM seminimal mungkin di PC Windows.

---

## Fitur Utama

- **Gaming Mode (Zero-UI Overhead):** Masuk ke System Tray dengan benar-benar menghancurkan jendela renderer Chromium (GPU UI 0%, RAM minimal).
- **Capture DXGI (`ddagrab`):** Menangkap layar target langsung dari framebuffer GPU lengkap dengan kursor mouse.
- **On-Demand Capture:** Proses `ffmpeg.exe` hanya berjalan saat ada minimal 1 browser terhubung, dan langsung berhenti (< 2 detik) saat semua tab ditutup.
- **4 Preset Encoder:** `CPU Ultrafast (libx264)` (default aman saat OBS memakai NVENC), `Intel QuickSync (h264_qsv)`, `NVIDIA NVENC (h264_nvenc)`, dan `AMD AMF (h264_amf)`.
- **100% Offline LAN Web Client:** Menyajikan `JMuxer` lokal, mode `Contain` / `Cover`, Fullscreen, auto-reconnect, anti-drift catch-up, *Screen Wake Lock*, dan toolbar *auto-hide* (3 detik).
- **Deteksi IP LAN Pintar + QR Code Offline:** Memprioritaskan adapter fisik LAN/Wi-Fi di atas adapter virtual Docker/WSL/VPN.

---

## Prasyarat Windows

1. **Node.js** (LTS / 20+) untuk mode development.
2. **Virtual Display Driver (IDD/VDD)** atau *HDMI Dummy Plug* — aktifkan dalam mode **Extend these displays** (`1920x1080` atau `1280x720` @ 30 Hz).
3. **FFmpeg 6.0+ (Windows build dengan filter `ddagrab`)**:
   - Otomatis unduh ke `resources/bin/ffmpeg.exe`:
     ```powershell
     npm run fetch-ffmpeg
     ```
   - Atau pasang `ffmpeg` di sistem `PATH` dan verifikasi:
     ```powershell
     ffmpeg -filters | findstr ddagrab
     ```
4. **Windows Firewall (Private Network):** klik tombol **Firewall** di aplikasi Host, atau jalankan PowerShell sebagai Administrator:
   ```powershell
   New-NetFirewallRule -DisplayName "LanExtend Local Server" -Direction Inbound -Protocol TCP -LocalPort 3000 -Profile Private -Action Allow
   ```

---

## Cara Menjalankan

```powershell
npm install
npm run icons         # (opsional, ikon sudah tersedia di resources/)
npm run fetch-ffmpeg  # unduh ffmpeg.exe ke resources/bin/
npm start             # jalankan LanExtend Host (Electron)
```

### Pengujian & Build

```powershell
npm test              # jalankan unit + smoke test (stream server & FFmpeg jika tersedia)
npm run server        # jalankan stream server headless tanpa Electron (untuk debug)
npm run build:win     # build installer Windows (.exe) — membutuhkan resources/bin/ffmpeg.exe
```

---

## Pintasan Web Client (Mac Browser)

| Tombol | Fungsi |
| :--- | :--- |
| `F` atau *double-click* video | Toggle Fullscreen |
| `C` | Toggle mode layar (*Contain* / *Cover*) |
| `R` | Reconnect manual |

---

## Dokumentasi Proyek

- [PRD (`product-requirements-document-lanextend.md`)](product-requirements-document-lanextend.md)
- [Panduan Implementasi (`implementation-guide-lanextend.md`)](implementation-guide-lanextend.md)
