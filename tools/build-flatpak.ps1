# Builds Mor's helper as a Flatpak for Linux (Mor-helper.flatpak in Mor's folder), in Docker: the release attaches it,
# and "Install Mor.sh" installs it. Needs Docker; the build runs in a privileged container (flatpak-builder
# sandboxes its steps).
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$Packaging = Join-Path $Root "packaging\flatpak"
docker build -t mor-flatpak-builder $Packaging
if ($LASTEXITCODE -ne 0) { throw "the builder image couldn't be made" }
docker run --rm --privileged -v "${Root}:/mor" mor-flatpak-builder sh /mor/packaging/flatpak/build.sh
if ($LASTEXITCODE -ne 0) { throw "the Flatpak couldn't be built" }
Write-Host "Built $(Join-Path $Root 'Mor-helper.flatpak')"
