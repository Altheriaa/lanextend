# `PRD.md` — LanExtend (Local Network Extended Display)

## 1. Ringkasan Produk

**LanExtend** adalah aplikasi *extended display* khusus jaringan lokal (LAN) yang menghubungkan **PC Windows (Host)** dengan **Mac (Web Client)** melalui browser tanpa perlu memasang aplikasi tambahan di Mac.

Aplikasi ini dirancang khusus untuk kebutuhan **gaming sambil live streaming (OBS / TikTok Live Studio)**. Fokus utamanya adalah memindahkan jendela baca komentar, dashboard live, dan kontrol OBS ke layar Mac dengan konsumsi CPU, RAM, dan GPU seminimal mungkin di sisi PC Windows.

---

## 2. Masalah & Tujuan

| Aspek | Kondisi Saat Ini | Solusi LanExtend |
| :--- | :--- | :--- |
| **Keterbatasan Layar** | Bermain game *fullscreen* sambil live menyulitkan pemantauan chat dan OBS di satu monitor. | Menjadikan Mac sebagai monitor ke-2 (extended) melalui *Virtual Display* Windows. |
| **Beban Performa PC** | Aplikasi *screen sharing* umum memakan RAM besar, GPU 3D, atau berebut *hardware encoder* dengan OBS/TikTok Studio. | Host berjalan di System Tray (UI dihancurkan saat aktif), capture memakai DXGI (`ddagrab`), FPS dikunci 15–30 FPS, dan opsi encoder terpisah. |
| **Ketergantungan Internet & Setup Client** | Solusi *cloud* menambah latensi dan memakan *bandwidth upload* live streaming. | 100% lokal via LAN tanpa akses internet; Mac cukup membuka URL lokal lewat browser. |

---

## 3. Target Pengguna & Alur Penggunaan (User Flow)

1. **Persiapan Windows:** Pengguna mengaktifkan *Virtual Display* (Monitor 2) dalam mode **Extend these displays** pada resolusi 720p atau 1080p.
2. **Konfigurasi Host:** Pengguna membuka aplikasi desktop LanExtend di Windows, memilih **Monitor 2**, **FPS** (default 20 FPS), dan **Encoder** (default CPU `ultrafast` atau Intel QSV agar tidak bentrok dengan NVENC).
3. **Aktivasi Server:** Pengguna menekan tombol **Start Host**. Aplikasi menampilkan alamat IP lokal (contoh `http://192.168.1.15:3000`) beserta QR Code.
4. **Masuk Gaming Mode:** Pengguna menekan **Minimize ke Tray**. Jendela GUI ditutup total sehingga konsumsi GPU untuk UI menjadi 0%.
5. **Koneksi Mac:** Di Mac, pengguna membuka URL tersebut melalui Chrome/Safari, lalu menekan tombol **Fullscreen**.
6. **Sesi Live Streaming:** Pengguna menggeser jendela komentar/OBS/TikTok Live Studio ke Monitor 2 menggunakan mouse PC, lalu mulai bermain game di Monitor 1.
7. **Selesai:** Saat tab browser di Mac ditutup, proses *capture* FFmpeg di PC otomatis berhenti.

---

## 4. Ruang Lingkup (Scope)

### In-Scope (MVP v1.0)

* **Windows Desktop Host (GUI + System Tray):** Pemilih monitor, pengatur FPS (15, 20, 30), pemilih encoder (`CPU libx264`, `Intel QSV`, `NVIDIA NVENC`, `AMD AMF`), pengatur port dan bitrate, deteksi IP lokal otomatis + QR Code, indikator status server & jumlah client terhubung.
* **Gaming Mode (Zero-UI Overhead):** Menghancurkan jendela renderer saat *minimize* ke System Tray dan membuat ulang hanya saat dipanggil dari menu Tray.
* **On-Demand Video Capture:** FFmpeg hanya berjalan saat minimal 1 browser Mac terhubung ke WebSocket, dan langsung dimatikan saat client terputus.
* **Mac Web Client (100% Offline LAN):** Menampilkan stream H.264 secara *fullscreen* tanpa CDN eksternal, auto-reconnect saat Wi-Fi terputus, *Screen Wake Lock* agar layar Mac tidak otomatis mati/sleep saat baca komen, dan *auto-hide toolbar*.
* **Anti-Lag Buffer Guard:** Membuang *frame* lama jika jaringan macet agar tampilan chat tidak mengalami penumpukan *delay*.

### Out-of-Scope (v1.0)

* Transmisi audio dari PC ke Mac.
* Kontrol balik input (mouse/keyboard Mac mengendalikan Windows).
* Koneksi lintas internet publik (WAN / *port forwarding* / *relay server*).
* Sistem login, autentikasi akun, atau enkripsi HTTPS kompleks.

---

## 5. Kebutuhan Fungsional (Functional Requirements)

| ID | Komponen | Deskripsi Kebutuhan |
| :--- | :--- | :--- |
| **FR-01** | Host App | Mendeteksi seluruh display aktif di Windows dan menampilkannya beserta resolusi serta status monitor utama/sekunder. |
| **FR-02** | Host App | Mendeteksi seluruh IPv4 jaringan lokal non-internal secara otomatis dan menghasilkan QR Code URL client secara offline. |
| **FR-03** | Host App | Memungkinkan pengguna memilih FPS (`15`, `20`, `30`), Encoder (`libx264`, `qsv`, `nvenc`, `amf`), dan Bitrate (`1500k`–`4000k`) sebelum menjalankan server. |
| **FR-04** | Host App | Menyediakan tombol **Start/Stop Host** dan **Gaming Mode (Tray)** yang menghancurkan jendela UI tanpa mematikan server lokal. |
| **FR-05** | Stream Engine | Menangkap layar target menggunakan DXGI Desktop Duplication (`ddagrab`) termasuk kursor mouse, lalu mengirim raw H.264 melalui WebSocket biner. |
| **FR-06** | Stream Engine | Memulai FFmpeg hanya ketika koneksi WebSocket pertama terbuka dan mematikannya bersih tanpa *zombie process* saat semua koneksi tertutup atau aplikasi keluar. |
| **FR-07** | Web Client | Menerima stream H.264 melalui WebSocket dan merendernya ke elemen HTML5 `<video>` menggunakan `JMuxer` lokal tanpa membutuhkan koneksi internet. |
| **FR-08** | Web Client | Menyediakan kontrol *Fullscreen*, pemilihan mode layar (*Contain* vs *Cover*), status koneksi real-time, *auto-reconnect*, dan *Screen Wake Lock*. |

---

## 6. Kebutuhan Non-Fungsional (Non-Functional Requirements)

* **Konsumsi RAM Host (Tray Mode):** Maksimal 80 MB saat streaming aktif di background.
* **Beban CPU & GPU Host:** Beban GPU UI 0% di Tray Mode; beban CPU encoding kurang dari 5% pada 1080p @ 20 FPS (`libx264 ultrafast`).
* **Latensi Jaringan Lokal:** Kurang dari 200 ms pada topologi PC (Ethernet) → Router → Mac (Wi-Fi 5GHz / Ethernet).
* **Stabilitas Sesi Panjang:** Mampu berjalan nonstop lebih dari 4 jam tanpa *memory leak* di proses Node.js maupun browser Mac, dan tanpa penumpukan *delay* video.
* **Pemulihan Koneksi:** Web Client otomatis menyambung kembali dalam waktu kurang dari 2 detik setelah gangguan jaringan lokal.
* **Keamanan Jaringan:** Hanya mengikat layanan pada jaringan lokal (Windows Firewall dibatasi pada profil *Private Network*).

---

## 7. Spesifikasi Antarmuka (UI/UX)

### Windows Desktop Host

* Ukuran jendela tetap: `440 × 580 px`, tema gelap (*dark mode*) minimalis, tanpa menu bar bawaan.
* Bagian atas: Status pill (`IDLE` / `LIVE - 1 Viewer`) dan tombol cepat masuk **Gaming Mode (Tray)**.
* Bagian tengah: Form konfigurasi ringkas (Dropdown Monitor, Selector FPS, Dropdown Encoder, Input Port).
* Bagian bawah: Kartu koneksi berisi URL LAN siap klik-salin (*copy to clipboard*) dan QR Code.

### Mac Web Client

* Latar belakang hitam pekat (`#000000`), video memenuhi layar penuh secara proporsional (`object-fit: contain`).
* *Floating toolbar* di pojok kanan atas yang memudar (opacity rendah / tersembunyi setelah 3 detik tidak ada gerakan kursor) berisi indikator status, tombol *Fullscreen*, dan tombol *Reconnect*.

---

## 8. Kriteria Keberhasilan (Acceptance Criteria)

1. Aplikasi desktop berjalan lancar di Windows 10/11 dan masuk ke System Tray dengan jendela renderer benar-benar tertutup.
2. Mac dapat membuka extended display melalui browser lokal tanpa internet aktif.
3. Jendela komentar/OBS yang digeser ke Monitor 2 terbaca tajam dan responsif di layar Mac dengan latensi di bawah 200 ms.
4. Sesi bermain game berat sambil live di OBS/TikTok Live Studio tidak mengalami penurunan FPS signifikan atau *encoder overload*.
5. Menutup tab browser Mac langsung menghentikan proses `ffmpeg.exe` di Task Manager Windows dalam waktu kurang dari 2 detik.