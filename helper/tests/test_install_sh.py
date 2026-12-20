"""Linux's installer and uninstaller (Install Mor.sh, Uninstall Mor.sh) run against fake flatpak, curl and
systemctl programs that record what they were asked: which Flatpak installation they touch."""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TOOLS = ("sh", "sed", "head", "ls", "dirname", "mkdir", "rm", "cat", "printf", "timeout", "echo", "env", "touch")

# a fake flatpak: `flatpak info --user|--system APP` answers from the installed-<installation> marker files, every
# call is logged
FLATPAK = """#!/bin/sh
echo "$*" >> "$LOG"
case "$1" in
  info) [ -f "$STATE/installed-${2#--}" ];;
  install) touch "$STATE/installed-user";;
  uninstall) for a in "$@"; do case "$a" in --user|--system) rm -f "$STATE/installed-${a#--}";; esac; done;;
esac
"""
CURL = """#!/bin/sh
while [ $# -gt 1 ]; do [ "$1" = -o ] && { : > "$2"; exit 0; }; shift; done
"""
SYSTEMCTL = "#!/bin/sh\nexit 1\n"  # (no systemd user session: the service step is skipped)


@unittest.skipIf(sys.platform == "win32", "the installer is a POSIX shell script")
class Installer(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        self.bin, self.state, self.mor = self.dir / "bin", self.dir / "state", self.dir / "mor"
        for d in (self.bin, self.state, self.mor / "extension"):
            d.mkdir(parents=True)
        for name, text in (("flatpak", FLATPAK), ("curl", CURL), ("systemctl", SYSTEMCTL)):
            (self.bin / name).write_text(text)
            (self.bin / name).chmod(0o755)
        for tool in TOOLS:
            found = shutil.which(tool)
            if found:
                (self.bin / tool).symlink_to(found)
        for script in ("Install Mor.sh", "Uninstall Mor.sh"):
            shutil.copy(ROOT / script, self.mor / script)
        (self.mor / "extension" / "manifest.json").write_text('{ "version": "9.9.9" }')
        self.log = self.dir / "log"
        self.log.touch()

    def run_script(self, script):
        env = {"PATH": str(self.bin), "HOME": str(self.dir / "home"), "LOG": str(self.log), "STATE": str(self.state)}
        return subprocess.run([str(self.bin / "sh"), str(self.mor / script)], env=env, capture_output=True,
                              text=True, timeout=60)

    def calls(self):
        return self.log.read_text().splitlines()

    def test_a_copy_for_all_users_is_removed_and_the_helper_installed_for_the_account(self):
        (self.state / "installed-system").touch()
        result = self.run_script("Install Mor.sh")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Mor is set up.", result.stdout)
        calls = self.calls()
        self.assertIn("uninstall --system -y io.github.overhypedcat.MorHelper", calls)
        self.assertFalse(any(c.startswith("uninstall --user") for c in calls))  # (no account copy to update)
        self.assertTrue(any(c.startswith("install --user") for c in calls))
        self.assertIn("run io.github.overhypedcat.MorHelper register", calls)

    def test_a_copy_for_all_users_that_stays_does_not_stop_the_install(self):
        (self.state / "installed-system").touch()
        (self.bin / "flatpak").write_text(FLATPAK.replace('uninstall) ', 'uninstall) [ "$2" = --system ] && exit 1; '))
        result = self.run_script("Install Mor.sh")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("flatpak uninstall --system io.github.overhypedcat.MorHelper", result.stdout)
        self.assertTrue(any(c.startswith("install --user") for c in self.calls()))

    def test_an_account_copy_is_replaced_for_an_update(self):
        (self.state / "installed-user").touch()
        result = self.run_script("Install Mor.sh")
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = self.calls()
        self.assertTrue(any(c.startswith("uninstall --user") for c in calls))
        self.assertFalse(any(c.startswith("uninstall --system") for c in calls))
        self.assertTrue(any(c.startswith("install --user") for c in calls))

    def test_the_uninstaller_removes_both_copies(self):
        (self.state / "installed-user").touch()
        (self.state / "installed-system").touch()
        result = self.run_script("Uninstall Mor.sh")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.state / "installed-user").exists())
        self.assertFalse((self.state / "installed-system").exists())


if __name__ == "__main__":
    unittest.main()
