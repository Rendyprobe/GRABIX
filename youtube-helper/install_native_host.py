#!/usr/bin/env python3
"""Install the per-user browser Native Messaging host for GRABIX."""

from __future__ import annotations

import json
import os
import platform
import shutil
import sys
from pathlib import Path

HOST_NAME = "com.grabix.youtube_helper"
EXTENSION_ID = "ejnbkebphmjgngappkfffhdnodnfedgh"


def install_dir() -> Path:
    if sys.platform == "win32":
        return Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData/Local")) / "GRABIX" / "youtube-helper"
    if sys.platform == "darwin":
        return Path.home() / "Library/Application Support/GRABIX/youtube-helper"
    data_home = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local/share"))
    return data_home / "grabix/youtube-helper"


def host_manifest_dirs() -> list[Path]:
    if sys.platform == "win32":
        return []
    if sys.platform == "darwin":
        roots = [
            Path.home() / "Library/Application Support/Google/Chrome",
            Path.home() / "Library/Application Support/BraveSoftware/Brave-Browser",
            Path.home() / "Library/Application Support/Microsoft Edge",
            Path.home() / "Library/Application Support/Chromium",
        ]
    else:
        config_home = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
        roots = [
            config_home / "google-chrome",
            config_home / "BraveSoftware/Brave-Browser",
            config_home / "microsoft-edge",
            config_home / "chromium",
        ]
    return [root / "NativeMessagingHosts" for root in roots]


def register_windows(host_json: Path) -> None:
    import winreg

    keys = [
        r"Software\Google\Chrome\NativeMessagingHosts" + "\\" + HOST_NAME,
        r"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts" + "\\" + HOST_NAME,
        r"Software\Microsoft\Edge\NativeMessagingHosts" + "\\" + HOST_NAME,
        r"Software\Chromium\NativeMessagingHosts" + "\\" + HOST_NAME,
    ]
    for key_name in keys:
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, key_name) as key:
            winreg.SetValueEx(key, "", 0, winreg.REG_SZ, str(host_json))


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit("Pemakaian: install_native_host.py <path-python-venv>")
    venv_python = Path(sys.argv[1]).resolve()
    if not venv_python.exists():
        raise SystemExit(f"Python helper tidak ditemukan: {venv_python}")

    source_dir = Path(__file__).resolve().parent
    target_dir = install_dir()
    target_dir.mkdir(parents=True, exist_ok=True)
    for filename in ("server.py", "native_host.py"):
        shutil.copy2(source_dir / filename, target_dir / filename)

    host_json = target_dir / "native-messaging-host.json"
    manifest = {
        "name": HOST_NAME,
        "description": "Starts the GRABIX YouTube helper on request.",
        "path": str(venv_python),
        "type": "stdio",
        "args": [str(target_dir / "native_host.py")],
        "allowed_origins": [f"chrome-extension://{EXTENSION_ID}/"],
    }
    host_json.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    if sys.platform == "win32":
        register_windows(host_json)
    else:
        for directory in host_manifest_dirs():
            directory.mkdir(parents=True, exist_ok=True)
            (directory / f"{HOST_NAME}.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
            if os.name != "nt":
                (directory / f"{HOST_NAME}.json").chmod(0o600)

    print("GRABIX YouTube Helper terpasang. Extension akan menyalakannya otomatis saat diperlukan.")


if __name__ == "__main__":
    main()
