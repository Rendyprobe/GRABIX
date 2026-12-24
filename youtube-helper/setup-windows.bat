@echo off
setlocal
set "HELPER_DIR=%LOCALAPPDATA%\GRABIX\youtube-helper"
set "VENV_DIR=%HELPER_DIR%\venv"

if not exist "%VENV_DIR%\Scripts\python.exe" (
  where py >nul 2>nul
  if errorlevel 1 (
    where python >nul 2>nul
    if errorlevel 1 (
      echo Python 3 belum terpasang. Pasang dari https://www.python.org/downloads/windows/ lalu centang "Add Python to PATH".
      pause
      exit /b 1
    )
    python -m venv "%VENV_DIR%"
  ) else (
    py -3 -m venv "%VENV_DIR%"
  )
  if errorlevel 1 goto setup_failed
)

"%VENV_DIR%\Scripts\python.exe" -c "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>nul
if errorlevel 1 (
  echo GRABIX YouTube Helper memerlukan Python 3.10 atau lebih baru.
  pause
  exit /b 1
)

"%VENV_DIR%\Scripts\python.exe" -c "import yt_dlp, deno" >nul 2>nul
if errorlevel 1 (
  echo Menyiapkan komponen YouTube GRABIX untuk pertama kali. Ini memerlukan internet dan ruang disk ekstra...
  "%VENV_DIR%\Scripts\python.exe" -m pip install --disable-pip-version-check -r "%~dp0requirements.txt"
  if errorlevel 1 goto setup_failed
)

set "PATH=%VENV_DIR%\Scripts;%PATH%"
"%VENV_DIR%\Scripts\python.exe" "%~dp0install_native_host.py" "%VENV_DIR%\Scripts\python.exe"
if errorlevel 1 goto setup_failed
echo Selesai. GRABIX akan menyalakan helper otomatis saat kamu klik Unduh di YouTube.
pause
exit /b 0

:setup_failed
echo Setup helper gagal. Pastikan internet tersedia, lalu jalankan file ini lagi.
pause
exit /b 1
