"""Writes python-deps.json: the helper's Python packages for the Flatpak, as wheel files with their exact address
and checksum (a Flatpak build can't download anything itself). Run inside a container with the runtime's Python
(tools/build-flatpak.ps1 does): pip works out the packages for the helper's pyproject and says where each comes from.
"""
import json
import pathlib
import subprocess
import sys
import tomllib

here = pathlib.Path(__file__).resolve().parent
pyproject = tomllib.loads((here.parents[1] / "helper" / "pyproject.toml").read_text(encoding="utf-8"))
wanted = pyproject["project"]["dependencies"]
report = subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "--dry-run", "--ignore-installed",
                         "--only-binary=:all:", "--report", "-", *wanted],
                        check=True, capture_output=True, text=True).stdout
sources = []
for item in json.loads(report)["install"]:
    info = item["download_info"]
    sources.append({"type": "file", "url": info["url"],
                    "sha256": info["archive_info"]["hashes"]["sha256"]})
sources.sort(key=lambda s: s["url"])
(here / "python-deps.json").write_text(json.dumps(sources, indent=2) + "\n", encoding="utf-8")
print(f"{len(sources)} packages")
