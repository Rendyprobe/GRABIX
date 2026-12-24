#!/usr/bin/env python3
"""Native Messaging bridge that starts the local GRABIX download service."""

from __future__ import annotations

import json
import os
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

PORT = 47813
EXTENSION_ORIGIN = "chrome-extension://ejnbkebphmjgngappkfffhdnodnfedgh"
SERVER_PATH = Path(__file__).with_name("server.py")


def read_message() -> dict:
    header = sys.stdin.buffer.read(4)
    if len(header) != 4:
        raise ValueError("Pesan Native Messaging tidak lengkap.")
    size = struct.unpack("<I", header)[0]
    if size > 1024 * 1024:
        raise ValueError("Pesan Native Messaging terlalu besar.")
    payload = sys.stdin.buffer.read(size)
    if len(payload) != size:
        raise ValueError("Isi pesan Native Messaging tidak lengkap.")
    value = json.loads(payload.decode("utf-8"))
    if not isinstance(value, dict):
        raise ValueError("Format pesan Native Messaging tidak valid.")
    return value


def send_message(payload: dict) -> None:
    body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(body)))
    sys.stdout.buffer.write(body)
    sys.stdout.buffer.flush()


def helper_is_ready() -> bool:
    request = urllib.request.Request(
        f"http://127.0.0.1:{PORT}/health",
        headers={"Origin": EXTENSION_ORIGIN},
    )
    try:
        with urllib.request.urlopen(request, timeout=0.5) as response:
            return response.status == 200
    except (OSError, urllib.error.URLError):
        return False


def start_helper() -> None:
    if helper_is_ready():
        return

    environment = os.environ.copy()
    environment["PATH"] = str(Path(sys.executable).parent) + os.pathsep + environment.get("PATH", "")
    options = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "close_fds": True,
        "env": environment,
    }
    if os.name == "nt":
        options["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS
    else:
        options["start_new_session"] = True
    subprocess.Popen([sys.executable, str(SERVER_PATH)], **options)

    for _ in range(40):
        if helper_is_ready():
            return
        time.sleep(0.15)
    raise RuntimeError("Helper GRABIX tidak berhasil aktif di port lokal 47813.")


def main() -> None:
    try:
        message = read_message()
        if message.get("action") != "start":
            raise ValueError("Perintah Native Messaging tidak dikenal.")
        start_helper()
        send_message({"ok": True})
    except Exception as error:
        send_message({"ok": False, "error": str(error)[:400]})


if __name__ == "__main__":
    main()
