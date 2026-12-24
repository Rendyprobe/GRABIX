#!/usr/bin/env bash
set -euo pipefail

if [[ "${OSTYPE:-}" == darwin* ]]; then
  HELPER_DIR="$HOME/Library/Application Support/GRABIX/youtube-helper"
else
  HELPER_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/grabix/youtube-helper"
fi
VENV_DIR="$HELPER_DIR/venv"

PYTHON_BIN=""
for candidate in python3 python; do
  if command -v "$candidate" >/dev/null 2>&1; then
    PYTHON_BIN="$candidate"
    break
  fi
done
if [[ -z "$PYTHON_BIN" ]]; then
  echo "Python 3 belum terpasang. Pasang Python 3, lalu jalankan file ini lagi."
  read -r -p "Tekan Enter untuk menutup..."
  exit 1
fi

if [[ ! -x "$VENV_DIR/bin/python" ]]; then
  "$PYTHON_BIN" -m venv "$VENV_DIR" || {
    echo "Tidak bisa membuat virtual environment. Pada Debian/Ubuntu, pasang paket python3-venv terlebih dahulu."
    read -r -p "Tekan Enter untuk menutup..."
    exit 1
  }
fi
if ! "$VENV_DIR/bin/python" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' >/dev/null 2>&1; then
  echo "GRABIX YouTube Helper memerlukan Python 3.10 atau lebih baru."
  read -r -p "Tekan Enter untuk menutup..."
  exit 1
fi
if ! "$VENV_DIR/bin/python" -c 'import yt_dlp, deno' >/dev/null 2>&1; then
  echo "Menyiapkan komponen YouTube GRABIX untuk pertama kali. Ini memerlukan internet dan ruang disk ekstra..."
  "$VENV_DIR/bin/python" -m pip install --disable-pip-version-check -r "$(dirname "$0")/requirements.txt"
fi

export PATH="$VENV_DIR/bin:$PATH"
"$VENV_DIR/bin/python" "$(dirname "$0")/install_native_host.py" "$VENV_DIR/bin/python"
echo "Selesai. GRABIX akan menyalakan helper otomatis saat kamu klik Unduh di YouTube."
read -r -p "Tekan Enter untuk menutup..."
