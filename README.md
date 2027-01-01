# GRABIX

**GRABIX adalah extension pengunduh HLS** untuk Chrome, Edge, dan Brave. Fokus utamanya mendeteksi playlist `.m3u8`, memilih kualitas, lalu menggabungkan segmen menjadi satu file video langsung di browser. GRABIX juga dapat mengunduh file media langsung dari situs lain.

**HLS tidak memerlukan helper tambahan.** Fitur YouTube bersifat opsional dan memakai helper lokal berbasis `yt-dlp`. Untuk mengaktifkannya, pengguna menjalankan skrip setup sekali. Setelah terpasang, tombol **Unduh** menyalakan helper otomatis tanpa membuka jendela terminal. Setup pertama memerlukan Python 3.10+, internet, dan ruang disk ekstra untuk `yt-dlp` serta runtime Deno.

---

## Fitur Utama

- **Deteksi Kepala HLS Otomatis (Master Playlist Probing)**
  - Saat URL `.m3u8` tertangkap, `service-worker.js` otomatis mengintip isinya untuk membedakan **Master Playlist (`KEPALA HLS`)**, **varian anak (`360p`/`720p`/`1080p`)**, dan **iklan/preview pendek**.
  - Varian anak otomatis disembunyikan di balik kepala HLS-nya agar daftar tetap bersih.
- **Prioritas Video Utama**
  - Menghitung skor relevansi dari durasi, resolusi, jumlah segmen, aktivitas burst segmen (`.ts`/`.m4s`), serta korelasi elemen `<video>` (termasuk player `blob:` / MediaSource).
  - Toggle **Utama** aktif secara default sehingga video utama halaman langsung tampil di urutan teratas.
- **Inline HLS Stream Assembler + Antrean Latar Belakang**
  - Klik **Urai & Unduh** langsung membuka panel **HLS Assembler** di dalam popup yang sama (dengan tombol **`↗`** opsional jika ingin lanjut di tab terpisah).
  - Pilih kualitas varian, atur nama file & konkurensi (`2–10 thread`), lalu klik **Mulai Unduh (.mp4)**.
  - Unduhan berjalan di **Offscreen Document** (`chrome.offscreen`) + **OPFS** sehingga tetap aktif walaupun popup ditutup atau kamu pindah tab/video lain.
  - Pantau progres, kecepatan, ETA, **Jeda / Lanjutkan / Batalkan** di tab **Unduhan** dalam popup.
- **Transmux Otomatis ke MP4 (`mux.js`) & Simpan Manual**
  - Aliran **MPEG-TS (`.ts`)** otomatis di-transmux ke kontainer **`.mp4`** valid tanpa *re-encoding* (dengan cadangan `.ts` jika stream tidak kompatibel).
  - File manager tidak muncul otomatis saat selesai; klik tombol **Simpan (.mp4)** di tab **Unduhan** ketika kamu siap menyimpan.
- **Preservasi Header Anti-403**
  - Otomatis meneruskan header `Referer` dan `Origin` via `declarativeNetRequest` saat mengambil playlist dan segmen HLS.
- **Dukungan Enkripsi HLS Standar (Non-DRM)**
  - Mendukung dekripsi **AES-128** standar via Web Crypto API.
  - Aliran yang dilindungi **DRM** (`SAMPLE-AES`, Widevine, FairPlay, PlayReady) dideteksi dan ditolak secara eksplisit.
- **UI Minimal Space × Liquid Glass**
  - Tampilan ringkas (`348×468`) yang bisa di-scroll mulus dengan latar obsidian space, aksen merah tegas (`#e11d48`), refraksi lensa SVG untuk Chromium, dan *sliding pill* tab filter.
- **Fallback CLI (`yt-dlp`)**
  - Tombol **CLI** untuk menyalin perintah `yt-dlp` siap pakai lengkap dengan `--referer`.
- **Fitur tambahan: Unduh YouTube**
  - Opsional; tidak diperlukan untuk mengunduh HLS atau file media dari situs lain.
  - Membutuhkan helper lokal berbasis `yt-dlp`, dipasang sekali melalui skrip setup.
  - Setelah setup, extension menyalakan helper otomatis saat tombol **Unduh** diklik.
  - Hasil unduhan masuk ke `Downloads/GRABIX`.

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
6. **Opsional untuk YouTube saja:** jalankan `youtube-helper/setup-windows.bat` (Windows) atau `youtube-helper/setup-linux-macos.sh` (Linux/macOS) sekali. HLS tetap berfungsi tanpa langkah ini.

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
6. **Opsional untuk YouTube saja:** jalankan `youtube-helper/setup-windows.bat` atau `youtube-helper/setup-linux-macos.sh` sekali. Helper memerlukan Python 3.10+; setup mengunduh `yt-dlp` dan runtime Deno. Setelah setup, extension menyalakan helper otomatis. HLS tidak membutuhkan helper ini.

## Cara Menggunakan

1. Buka halaman web yang memutar video atau aliran HLS (`.m3u8`).
2. Klik ikon **GRABIX** di toolbar browser.
3. Video utama (atau **`KEPALA HLS`**) akan tampil di urutan paling atas:
   - Untuk file langsung (`.mp4`/`.webm`/`.mp3`): klik **Unduh**.
   - Untuk aliran **HLS (`.m3u8`)**: klik **Urai & Unduh** → pilih kualitas → klik **Simpan ke Disk**.
4. Untuk HLS, klik **Urai & Unduh**; helper tambahan tidak diperlukan. Untuk file media langsung, klik **Unduh**. Untuk YouTube, jalankan skrip setup sekali jika belum dilakukan; setelah itu klik **Unduh** dan GRABIX menyalakan helper otomatis.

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
│   ├── hls-downloader.js      # Engine download paralel, retry, transmux mux.js, OPFS/disk write
│   ├── mp4-seek-fix.js        # Finalizer indeks seek fMP4 (mfra/tfra/mfro + durasi + mfhd)
│   └── vendor/
│       └── mux.min.js         # Transmuxer lokal TS → MP4 (Brightcove mux.js v7.0.3)
├── offscreen/
│   ├── offscreen.html         # Dokumen offscreen MV3 untuk unduhan latar belakang
│   └── offscreen.js           # Antrean unduhan background + penyimpanan OPFS
├── youtube-helper/            # Helper yt-dlp kecil + pemasang Native Messaging
│   ├── server.py
│   ├── setup-windows.bat
│   ├── setup-linux-macos.sh
│   ├── requirements.txt
│   ├── install_native_host.py
│   └── native_host.py
└── ui/
    ├── liquid-glass.css       # Sistem desain Minimal Space × Liquid Glass
    ├── glass-filters.js       # Filter SVG refraksi Snell's-law & sliding tab pill
    ├── popup.{html,css,js}    # Popup ringkas + Inline HLS Assembler drawer
    └── downloader.{html,css,js} # Halaman tab terpisah HLS Assembler (opsional)
```

---

## Catatan Teknis

- **Format output HLS:**
  - Aliran **fMP4 HLS** (`.m4s` + `#EXT-X-MAP`) langsung dirakit sebagai **`.mp4`**.
  - Aliran **MPEG-TS HLS** (`.ts`) otomatis di-transmux ke **`.mp4`** menggunakan `mux.js` bawaan di `lib/vendor/mux.min.js` (dengan cadangan `.ts` jika suatu stream gagal di-transmux).
  - Indeks seek fMP4 (`mfra`/`tfra`/`mfro`), durasi `mvhd`/`mehd`/`tkhd`/`mdhd`, dan nomor urut `mfhd` otomatis diperbaiki oleh `lib/mp4-seek-fix.js` agar video hasil unduhan dapat di-*seek* (loncat ke menit tertentu) dengan baik.
- **Paket tetap kecil:** Tidak membutuhkan Node.js/npm. ZIP hanya memuat skrip helper kecil dan `mux.min.js` (~113 KB). Skrip setup memasang `yt-dlp` dan runtime Deno di folder data pengguna, sehingga ZIP tetap ringan.
- **Pengembangan berikutnya:** Dukungan penggabungan track audio terpisah (multi-track HLS) dan dukungan MPEG-DASH (`.mpd`).

## Batasan & Etika Penggunaan

GRABIX ditujukan hanya untuk mengunduh media yang kamu miliki hak atau izin untuk menyimpannya (dan **tidak** mendukung bypass atau dekripsi DRM). Helper hanya menerima permintaan dari extension GRABIX di komputer lokal dan hanya mengunduh URL YouTube. Unduh konten yang kamu miliki hak atau izin untuk menyimpannya.
