# The machine Mor's helper Flatpak is built in (tools/build-flatpak.ps1 runs it, privileged: flatpak-builder sandboxes
# its build steps). The runtime and SDK come from Flathub.
FROM debian:trixie
RUN apt-get update && apt-get install -y --no-install-recommends flatpak flatpak-builder elfutils unzip ca-certificates git \
    && rm -rf /var/lib/apt/lists/*
RUN flatpak remote-add --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo \
    && flatpak install -y --noninteractive flathub org.freedesktop.Platform//25.08 org.freedesktop.Sdk//25.08
