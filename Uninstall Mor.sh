#!/bin/sh
# Removes what "Install Mor.sh" put on this computer outside Mor's folder: Firefox's registration of the helper, the
# helper's background service, the helper's Flatpak, and Mor's data (VPN servers, song copies, the logs). The extension itself is removed in Firefox
# (Add-ons and themes > Extensions > Mor > Remove), and Mor's folder by deleting it.
APP=io.github.overhypedcat.MorHelper
flatpak run "$APP" unregister 2>/dev/null
rm -f "$HOME/.mozilla/native-messaging-hosts/mor_helper.json"
UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/mor-helper.service"
if [ -f "$UNIT" ]; then
  systemctl --user disable --now mor-helper.service >/dev/null 2>&1
  rm -f "$UNIT"
  systemctl --user daemon-reload 2>/dev/null
fi
flatpak kill "$APP" 2>/dev/null
flatpak uninstall --user -y --noninteractive --delete-data "$APP" 2>/dev/null
if flatpak info --system "$APP" >/dev/null 2>&1; then
  echo "Removing the helper installed for all users (Flatpak may ask for your password)"
  timeout 300 flatpak uninstall --system -y "$APP" >/dev/null 2>&1 ||
    echo "The helper installed for all users stays; remove it with: flatpak uninstall --system $APP" >&2
fi
rm -rf "${XDG_DATA_HOME:-$HOME/.local/share}/Mor" "${XDG_CONFIG_HOME:-$HOME/.config}/Mor"
if flatpak info --user "$APP" >/dev/null 2>&1; then
  echo "Couldn't remove the helper's Flatpak: close Firefox and run this again." >&2
  exit 1
fi
echo "Mor's helper and data are removed. Remove the extension in Firefox, then delete this folder."
