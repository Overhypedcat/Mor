"""Where Mor's helper keeps its things: the roaming folder (the VPN servers) and the local one (the songs' clean
copies, the tunnel program and its config, the logs and reports). On Windows those are AppData's (%APPDATA%\\Mor,
%LOCALAPPDATA%\\Mor); on Linux the XDG folders (~/.config/Mor, ~/.local/share/Mor; inside the Flatpak they are the
app's own, under ~/.var/app). Standard library only (the installer uses it before setup)."""
import os
import sys
from pathlib import Path

NAME = "Mor"


def roaming():
    if sys.platform == "win32":
        return folder("APPDATA")
    return xdg("XDG_CONFIG_HOME", ".config")


def local():
    if sys.platform == "win32":
        return folder("LOCALAPPDATA")
    return xdg("XDG_DATA_HOME", ".local/share")


def folder(variable):
    return Path(os.environ.get(variable) or Path.home()) / NAME


def xdg(variable, default):
    base = os.environ.get(variable)
    return (Path(base) if base and os.path.isabs(base) else Path.home() / default) / NAME
