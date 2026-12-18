"""Telling Firefox on Linux where Mor's helper is (Windows: the installer's registry key). Firefox reads a native
messaging host's manifest from ~/.mozilla/native-messaging-hosts/<name>.json and starts the program it names. That
program is a small launcher script in Mor's folder: inside the Flatpak it runs the helper with `flatpak run`, ended
with Firefox's connection (--die-with-parent); from a source checkout it runs this Python with `-m mor_helper`.

Run as `mor-helper register` (the installer does it) and `mor-helper unregister` (the uninstaller)."""
import json
import os
import sys
from pathlib import Path

from mor_helper import paths

HOST_NAME = "mor_helper"
EXTENSION_ID = "mor@overhypedcat"


def hosts_dir():
    return Path.home() / ".mozilla" / "native-messaging-hosts"


def manifest_path():
    return hosts_dir() / f"{HOST_NAME}.json"


def launcher_path():
    return paths.local() / "mor-helper.sh"


def launcher_script(flatpak_id=None, python=None):
    if flatpak_id:
        run = f'exec flatpak run --die-with-parent --command=mor-helper {flatpak_id} "$@"'
    else:
        run = f'exec "{python or sys.executable}" -m mor_helper "$@"'
    return "#!/bin/sh\n# Mor's helper, as Firefox starts it (written by `mor-helper register`)\n" + run + "\n"


def manifest(launcher):
    return {"name": HOST_NAME, "description": "Mor's helper", "path": str(launcher), "type": "stdio",
            "allowed_extensions": [EXTENSION_ID]}


def register(flatpak_id=None):
    """Write the launcher and Firefox's manifest; the manifest's path."""
    launcher = launcher_path()
    launcher.parent.mkdir(parents=True, exist_ok=True)
    launcher.write_text(launcher_script(flatpak_id), encoding="utf-8")
    launcher.chmod(0o755)
    hosts_dir().mkdir(parents=True, exist_ok=True)
    manifest_path().write_text(json.dumps(manifest(launcher), indent=2) + "\n", encoding="utf-8")
    return manifest_path()


def unregister():
    for path in (manifest_path(), launcher_path()):
        path.unlink(missing_ok=True)


def main(command):
    if command == "register":
        print(f"Firefox now finds Mor's helper: {register(os.environ.get('FLATPAK_ID'))}")
    else:
        unregister()
        print("Firefox no longer finds Mor's helper")
    return 0
