# GRABIX

Ekstensi browser **Manifest V3** (Chrome / Edge / Brave) untuk mengendus (*sniffing*), menyaring, dan mengunduh media web — termasuk **mengurai dan merakit aliran HLS (`.m3u8`)** langsung di browser menjadi satu file video utuh.

Seluruh proses berjalan **100% lokal di perangkatmu** tanpa server eksternal dan tanpa *build step* (bisa langsung dipasang via *Load unpacked*).

---

## Fitur Utama

- **Deteksi Kepala HLS Otomatis (Master Playlist Probing)**
  - Saat URL `.m3u8` tertangkap, `service-worker.js` otomatis mengintip isinya untuk membedakan **Master Playlist (`KEPALA HLS`)**, **varian anak (`360p`/`720p`/`1080p`)**, dan **iklan/preview pendek**.
  - Varian anak otomatis disembunyikan di balik kepala HLS-nya agar daftar tetap bersih.
- **Prioritas Video Utama**
  - Menghitung skor relevansi dari durasi, resolusi, jumlah segmen, aktivitas burst segmen (`.ts`/`.m4s`), serta korelasi elemen `<video>` (termasuk player `blob:` / MediaSource).
  - Toggle **Utama** aktif secara default sehingga video utama halaman langsung tampil di urutan teratas.
- **Inline HLS Stream Assembler (Tanpa Buka Tab Baru)**
  - Klik **Urai & Unduh** langsung membuka panel **HLS Assembler** di dalam popup yang sama (dengan tombol **`↗`** opsional jika ingin lanjut di tab terpisah).
  - Pilih kualitas varian, atur nama file & konkurensi (`2–10 thread`), pantau **peta segmen visual**, kecepatan, dan ETA secara real-time.
  - Mendukung **Jeda / Lanjutkan / Batalkan** serta *retry* otomatis jika segmen gagal.
- **Streaming Write ke Disk (Hemat RAM)**
  - Menggunakan **File System Access API** (`showSaveFilePicker`) untuk menulis hasil rakitan langsung ke disk sedikit demi sedikit, lengkap dengan fallback **Blob**.
- **Preservasi Header Anti-403**
  - Otomatis meneruskan header `Referer` dan `Origin` via `declarativeNetRequest` saat mengambil playlist dan segmen HLS.
- **Dukungan Enkripsi HLS Standar (Non-DRM)**
  - Mendukung dekripsi **AES-128** standar via Web Crypto API.
  - Aliran yang dilindungi **DRM** (`SAMPLE-AES`, Widevine, FairPlay, PlayReady) dideteksi dan ditolak secara eksplisit.
- **UI Minimal Space × Liquid Glass**
  - Tampilan ringkas (`348×468`) yang bisa di-scroll mulus dengan latar obsidian space, aksen merah tegas (`#e11d48`), refraksi lensa SVG untuk Chromium, dan *sliding pill* tab filter.
- **Fallback CLI (`yt-dlp`)**
  - Tombol **CLI** untuk menyalin perintah `yt-dlp` siap pakai lengkap dengan `--referer`.
- **Unduh YouTube via Helper Lokal**
  - Panel khusus YouTube memakai `yt-dlp` lokal untuk memilih dan menggabungkan audio/video; hasil disimpan ke `Downloads/GRABIX`.
  - Helper hanya membuka HTTP di `127.0.0.1`, tidak mengirim URL atau file ke server GRABIX.

---

## Cara Memasang (Load Unpacked)

### Unduh dari GitHub Releases

1. Buka halaman [Releases terbaru](https://github.com/Rendyprobe/GRABIX/releases/latest) dan unduh `GRABIX-vX.Y.Z.zip` pada bagian **Assets**.
2. Ekstrak ZIP ke folder yang mudah ditemukan. Jangan pilih file ZIP langsung.
3. Buka halaman ekstensi di browser:
   - Chrome: `chrome://extensions`
   - Edge: `edge://extensions`
   - Brave: `brave://extensions`
4. Aktifkan **Developer mode** (Mode Pengembang), lalu klik **Load unpacked** (Muat yang belum dikemas).
5. Pilih folder hasil ekstraksi yang berisi `manifest.json`, lalu sematkan ikon GRABIX ke toolbar.

#### Aktifkan unduhan YouTube

Unduhan YouTube membutuhkan Python 3.11+, helper lokal dari folder `youtube-helper`, serta runtime JavaScript seperti [Deno](https://deno.com/). `ffmpeg` disarankan agar track video dan audio kualitas tinggi bisa digabung:

- Windows: buka PowerShell, jalankan `py -3.11 -m pip install -r youtube-helper/requirements.txt`, lalu buka `youtube-helper/start-windows.bat`.
- Linux/macOS: jalankan `python3.11 -m pip install -r youtube-helper/requirements.txt`, lalu `bash youtube-helper/start-linux-macos.sh`.

Biarkan jendela helper tetap terbuka selama mengunduh. GRABIX menyimpan hasil ke folder `Downloads/GRABIX`. Tanpa FFmpeg, helper mencoba memilih format MP4 gabungan yang tersedia.

Rilis GitHub menyediakan ZIP untuk **Load unpacked**. Format `.crx` biasanya dipakai untuk distribusi melalui Chrome Web Store; pemasangan `.crx` langsung dibatasi oleh browser dan membutuhkan paket yang ditandatangani dengan kunci extension.

### Pasang dari source

1. Clone atau unduh repository ini:
   ```bash
   git clone https://github.com/Rendyprobe/GRABIX.git
   ```
2. Buka halaman ekstensi di browser:
   - Chrome: `chrome://extensions`
   - Edge: `edge://extensions`
   - Brave: `brave://extensions`
3. Aktifkan **Developer mode** (Mode Pengembang).
4. Klik **Load unpacked** (Muat yang belum dikemas) lalu pilih folder **`GRABIX`**.
5. Sematkan ikon **GRABIX** ke toolbar browser.

## Cara Menggunakan

1. Buka halaman web yang memutar video atau aliran HLS (`.m3u8`).
2. Klik ikon **GRABIX** di toolbar browser.
3. Video utama (atau **`KEPALA HLS`**) akan tampil di urutan paling atas:
   - Untuk file langsung (`.mp4`/`.webm`/`.mp3`): klik **Unduh**.
   - Untuk aliran **HLS (`.m3u8`)**: klik **Urai & Unduh** → pilih kualitas → klik **Simpan ke Disk**.
4. Gunakan tombol **CLI** jika ingin menyalin perintah `yt-dlp` untuk stream yang sangat besar atau format khusus (seperti DASH/YouTube).

---

## Struktur Proyek

```text
GRABIX/
├── manifest.json              # Konfigurasi Manifest V3
├── icons/                     # Ikon ekstensi (16, 48, 128 px)
├── background/
│   └── service-worker.js      # Sniffing, HLS probing, parent-child grouping, DNR header rules
├── content/
│   └── content.js             # Deteksi <video>/<audio> & hint video utama (termasuk blob:)
├── lib/
│   ├── media-utils.js         # Klasifikasi media, scoring, sanitasi nama, CLI builder
│   ├── m3u8-parser.js         # Parser HLS Master & Media Playlist
│   └── hls-downloader.js      # Engine download paralel, retry, pause/resume, streaming write
├── youtube-helper/            # Helper Python lokal berbasis yt-dlp
└── ui/
    ├── liquid-glass.css       # Sistem desain Minimal Space × Liquid Glass
    ├── glass-filters.js       # Filter SVG refraksi Snell's-law & sliding tab pill
    ├── popup.{html,css,js}    # Popup ringkas + Inline HLS Assembler drawer
    └── downloader.{html,css,js} # Halaman tab terpisah HLS Assembler (opsional)
```

Folder `youtube-helper/` berisi server lokal kecil yang menjalankan `yt-dlp` untuk halaman YouTube.

---

## Catatan Teknis

- **Format output HLS:**
  - Aliran **fMP4 HLS** (`.m4s` + `#EXT-X-MAP`) langsung dirakit sebagai **`.mp4`**.
  - Aliran **MPEG-TS HLS** (`.ts`) dirakit sebagai **`.ts`** (langsung bisa diputar di VLC/MPV dan banyak player modern).
- **Core zero-dependency:** Extension utama tidak membutuhkan Node.js/npm. Fitur YouTube memakai helper lokal yang membutuhkan Python dan `yt-dlp`.
- **Pengembangan berikutnya:** Penambahan transmuxer `.ts → .mp4` opsional (`mux.js`) dan dukungan playlist audio terpisah.

## Batasan & Etika Penggunaan

GRABIX ditujukan hanya untuk mengunduh media yang kamu miliki hak atau izin untuk menyimpannya (dan **tidak** mendukung bypass atau dekripsi DRM).
