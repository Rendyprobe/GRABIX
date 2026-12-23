#!/usr/bin/env python3
"""Local GRABIX helper for downloading YouTube videos with yt-dlp."""

from __future__ import annotations

import json
import shutil
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from yt_dlp import YoutubeDL

HOST = "127.0.0.1"
PORT = 47813
EXTENSION_ORIGIN = "chrome-extension://ejnbkebphmjgngappkfffhdnodnfedgh"
OUTPUT_DIR = Path.home() / "Downloads" / "GRABIX"
JOBS: dict[str, dict] = {}
JOBS_LOCK = threading.Lock()


def allowed_video_url(value: str) -> bool:
    try:
        parsed = urlparse(value)
        host = (parsed.hostname or "").lower()
        return parsed.scheme == "https" and (
            host == "youtu.be"
            or host == "youtube.com"
            or host.endswith(".youtube.com")
        ) and parsed.path not in ("", "/")
    except ValueError:
        return False


def update_job(job_id: str, **values) -> None:
    with JOBS_LOCK:
        if job_id in JOBS:
            JOBS[job_id].update(values)


def download_video(job_id: str, url: str) -> None:
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    has_ffmpeg = shutil.which("ffmpeg") is not None
    options = {
        "outtmpl": str(OUTPUT_DIR / "%(title).180B [%(id)s].%(ext)s"),
        "noplaylist": True,
        "windowsfilenames": True,
        "progress_hooks": [
            lambda info: update_job(
                job_id,
                state="finished" if info.get("status") == "finished" else "downloading",
                percent=info.get("_percent_str", "").strip(),
                speed=info.get("_speed_str", "").strip(),
                eta=info.get("_eta_str", "").strip(),
                filename=Path(info.get("filename", "")).name,
            )
        ],
        "format": "bv*+ba/b" if has_ffmpeg else "best[ext=mp4]/best",
        "merge_output_format": "mp4" if has_ffmpeg else None,
        "quiet": True,
        "no_warnings": True,
    }
    options = {key: value for key, value in options.items() if value is not None}
    update_job(job_id, state="starting")
    try:
        with YoutubeDL(options) as ydl:
            info = ydl.extract_info(url, download=True)
            filename = ydl.prepare_filename(info)
            if has_ffmpeg and info.get("requested_downloads"):
                filename = ydl.prepare_filename(info)
                filename = str(Path(filename).with_suffix(".mp4"))
        update_job(job_id, state="done", filename=Path(filename).name, path=str(Path(filename).parent))
    except Exception as exc:  # yt-dlp provides useful, user-facing extraction errors.
        update_job(job_id, state="error", error=str(exc)[:500])


class Handler(BaseHTTPRequestHandler):
    server_version = "GRABIXYouTubeHelper/0.1"

    def log_message(self, _format: str, *args) -> None:
        return

    def _send(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", EXTENSION_ORIGIN)
        self.send_header("Vary", "Origin")
        self.end_headers()
        self.wfile.write(body)

    def _origin_allowed(self) -> bool:
        return self.headers.get("Origin") == EXTENSION_ORIGIN

    def do_OPTIONS(self) -> None:
        if not self._origin_allowed():
            self.send_error(403)
            return
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", EXTENSION_ORIGIN)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "600")
        self.end_headers()

    def do_GET(self) -> None:
        if not self._origin_allowed():
            self.send_error(403)
            return
        parsed = urlparse(self.path)
        if parsed.path == "/health":
            self._send(200, {"ok": True, "ffmpeg": shutil.which("ffmpeg") is not None})
            return
        if parsed.path == "/job":
            job_id = parse_qs(parsed.query).get("id", [""])[0]
            with JOBS_LOCK:
                job = JOBS.get(job_id)
            if job:
                self._send(200, {"ok": True, **job})
            else:
                self._send(404, {"ok": False, "error": "Tugas tidak ditemukan."})
            return
        self._send(404, {"ok": False, "error": "Endpoint tidak ditemukan."})

    def do_POST(self) -> None:
        if not self._origin_allowed():
            self.send_error(403)
            return
        if urlparse(self.path).path != "/download":
            self._send(404, {"ok": False, "error": "Endpoint tidak ditemukan."})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length > 16_384:
                self._send(413, {"ok": False, "error": "Permintaan terlalu besar."})
                return
            data = json.loads(self.rfile.read(length))
            url = str(data.get("url", ""))
        except (ValueError, TypeError, json.JSONDecodeError):
            self._send(400, {"ok": False, "error": "Permintaan tidak valid."})
            return
        if not allowed_video_url(url):
            self._send(400, {"ok": False, "error": "URL harus berasal dari YouTube."})
            return
        job_id = uuid.uuid4().hex
        with JOBS_LOCK:
            if sum(job.get("state") in {"starting", "downloading"} for job in JOBS.values()) >= 2:
                self._send(429, {"ok": False, "error": "Maksimal dua unduhan berjalan bersamaan."})
                return
            JOBS[job_id] = {"state": "queued", "percent": "", "speed": "", "eta": ""}
        threading.Thread(target=download_video, args=(job_id, url), daemon=True).start()
        self._send(202, {"ok": True, "id": job_id})


if __name__ == "__main__":
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    print(f"GRABIX YouTube helper aktif di http://{HOST}:{PORT}")
    print(f"File akan disimpan di {OUTPUT_DIR}")
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
