#!/bin/sh
# Builds Mor-helper.flatpak inside the builder container (tools/build-flatpak.ps1 starts it with Mor's folder at
# /mor). The helper's Python packages are worked out with the runtime's own Python, so they fit it exactly.
set -eu
cd /mor/packaging/flatpak
flatpak run --share=network --filesystem=/mor --command=sh org.freedesktop.Sdk//25.08 -c \
  'python3 -m venv /tmp/pip && /tmp/pip/bin/python make_python_deps.py'
work=/tmp/mor-flatpak
rm -rf "$work"
flatpak-builder --disable-rofiles-fuse --force-clean --state-dir="$work/state" --repo="$work/repo" "$work/build" \
  io.github.overhypedcat.MorHelper.yml
flatpak build-bundle --runtime-repo=https://dl.flathub.org/repo/flathub.flatpakrepo "$work/repo" \
  /mor/Mor-helper.flatpak io.github.overhypedcat.MorHelper
ls -l /mor/Mor-helper.flatpak
