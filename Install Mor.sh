#!/bin/sh
# Sets Mor up on Linux (or repairs or updates it): Mor's helper as a Flatpak, Firefox's registration of it, the
# helper's background service (for Firefox from a snap or Flathub, which can't start the helper itself), and then
# the extension itself in Firefox. Run it from Mor's folder: sh "Install Mor.sh". Safe to run again. Everything
# stays in your user account (no root, nothing system-wide).
set -u
APP=io.github.overhypedcat.MorHelper
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
VERSION=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$HERE/extension/manifest.json" | head -n 1)
RELEASE="https://github.com/Overhypedcat/Mor/releases/download/v$VERSION"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}/Mor"

step() { printf '\n== %s\n' "$1"; }
fail() { printf '\nMor could not be set up: %s\n' "$1" >&2; exit 1; }
fetch() { # url file
  if command -v curl >/dev/null 2>&1; then curl -fsSL -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then wget -q -O "$2" "$1"
  else return 1; fi
}

step "Flatpak"
command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1 ||
  fail "neither curl nor wget is installed, and one is needed to download Mor's parts. Install curl and run this again."
command -v flatpak >/dev/null 2>&1 ||
  fail "Flatpak isn't installed. Install it with your system's package manager (see https://flatpak.org/setup/) and run this again."
flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo ||
  fail "Flathub couldn't be added (check the internet connection)"
echo "Ready"

step "Mor's helper"
mkdir -p "$DATA" || fail "Mor's folder $DATA couldn't be made"
BUNDLE=$(ls -t "$HERE"/Mor-helper*.flatpak 2>/dev/null | head -n 1)
DOWNLOADED=""
if [ -z "$BUNDLE" ]; then
  BUNDLE="$DATA/Mor-helper-$VERSION.flatpak"
  DOWNLOADED="$BUNDLE"
  fetch "$RELEASE/Mor-helper.flatpak" "$BUNDLE" || { rm -f "$BUNDLE";
    fail "Mor $VERSION's helper couldn't be downloaded from GitHub ($RELEASE)"; }
fi
if flatpak info --system "$APP" >/dev/null 2>&1; then
  # (a copy for all users, as opening the .flatpak file in GNOME Software or Discover installs it: Mor keeps its
  # helper in your account, so that copy goes; Flatpak asks for an administrator's password to remove it)
  echo "Removing the helper installed for all users (Flatpak may ask for your password)"
  flatpak kill "$APP" >/dev/null 2>&1
  timeout 300 flatpak uninstall --system -y "$APP" >/dev/null 2>&1 ||
    echo "It stays (not removed); Mor uses the one installed now. To remove it: flatpak uninstall --system $APP"
fi
UPDATING=""
if flatpak info --user "$APP" >/dev/null 2>&1; then
  UPDATING=" (the old helper was already removed for the update: run this again once the cause is fixed)"
  # (an update: Flatpak won't install a bundle over an installed one, even with --reinstall, so the old one goes
  # first; its data in ~/.var/app, VPN servers included, stays)
  systemctl --user stop mor-helper.service >/dev/null 2>&1
  flatpak kill "$APP" >/dev/null 2>&1
  flatpak uninstall --user -y --noninteractive "$APP" >/dev/null ||
    fail "the old helper couldn't be removed for the update: close Firefox and run this again"
fi
flatpak install --user -y --noninteractive "$BUNDLE" || fail "the helper's Flatpak couldn't be installed$UPDATING"
[ -n "$DOWNLOADED" ] && rm -f "$DOWNLOADED"  # (installed: the download isn't needed again)
echo "Installed"

step "Telling Firefox where the helper is"
flatpak run "$APP" register || fail "the helper couldn't register itself with Firefox"

step "The helper's background service"
# (a user service, started with each login: Firefox from a snap or Flathub reaches the helper through it)
UNITS="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  mkdir -p "$UNITS" || fail "the folder $UNITS couldn't be made"
  cat > "$UNITS/mor-helper.service" <<UNIT || fail "the service's file couldn't be written in $UNITS"
[Unit]
Description=Mor's helper, for Mor's Firefox extension

[Service]
ExecStart=$(command -v flatpak) run --die-with-parent --command=mor-helper $APP serve
Restart=on-failure
RestartSec=60

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload && systemctl --user enable mor-helper.service >/dev/null 2>&1 &&
    systemctl --user restart mor-helper.service ||
    fail "the helper's background service couldn't be started (systemctl --user status mor-helper says why)"
  echo "Running, and started with each login"
else
  echo "Skipped: this system has no systemd user session. Firefox from your system's packages or from Mozilla"
  echo "starts the helper itself; Firefox from a snap or Flathub needs this service and can't use the helper."
fi

step "The extension"
# (only this version's: a clone updated with git pull keeps the last version's download)
XPI=""
for f in "$HERE/Mor.xpi" "$HERE/Mor-$VERSION.xpi"; do [ -f "$f" ] && { XPI=$f; break; }; done
if [ -z "$XPI" ]; then
  # (into Mor's own folder: Ubuntu's Firefox, a snap, can't open files in hidden folders such as ~/.local)
  XPI="$HERE/Mor-$VERSION.xpi"
  fetch "$RELEASE/Mor.xpi" "$XPI" || { rm -f "$XPI"; echo "Mor $VERSION's signed extension isn't on GitHub yet."; XPI=""; }
fi
if command -v firefox >/dev/null 2>&1 && [ -n "$XPI" ]; then
  echo "Firefox opens now and asks to add Mor: press Add."
  firefox "$XPI" >/dev/null 2>&1 &
elif [ -n "$XPI" ]; then
  echo "Open this file in Firefox to add Mor: $XPI"
else
  echo "Add Mor from Firefox's add-ons site: https://addons.mozilla.org/firefox/addon/mor-twitch/"
fi

printf '\nMor is set up.\n'
