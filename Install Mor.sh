#!/bin/sh
# Sets Mor up on Linux (or repairs or updates it): Mor's helper as a Flatpak, Firefox's registration of it, and then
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
command -v flatpak >/dev/null 2>&1 ||
  fail "Flatpak isn't installed. Install it with your system's package manager (see https://flatpak.org/setup/) and run this again."
flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo ||
  fail "Flathub couldn't be added (check the internet connection)"
echo "Ready"

step "Mor's helper"
mkdir -p "$DATA" || fail "Mor's folder $DATA couldn't be made"
BUNDLE=$(ls -t "$HERE"/Mor-helper*.flatpak 2>/dev/null | head -n 1)
if [ -z "$BUNDLE" ]; then
  BUNDLE="$DATA/Mor-helper-$VERSION.flatpak"
  fetch "$RELEASE/Mor-helper.flatpak" "$BUNDLE" ||
    fail "Mor $VERSION's helper couldn't be downloaded from GitHub ($RELEASE)"
fi
flatpak install --user -y --noninteractive --reinstall "$BUNDLE" || fail "the helper's Flatpak couldn't be installed"
echo "Installed"

step "Telling Firefox where the helper is"
flatpak run "$APP" register || fail "the helper couldn't register itself with Firefox"

step "The extension"
XPI=$(ls -t "$HERE"/Mor*.xpi 2>/dev/null | head -n 1)
if [ -z "$XPI" ]; then
  XPI="$DATA/Mor-$VERSION.xpi"
  fetch "$RELEASE/Mor.xpi" "$XPI" || { echo "Mor $VERSION's signed extension isn't on GitHub yet."; XPI=""; }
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
