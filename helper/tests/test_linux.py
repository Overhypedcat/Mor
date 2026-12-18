"""Mor's helper on Linux: its folders, Firefox's registration, and the tunnel ending with the helper."""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from mor_helper import paths, register, vpn

POSIX = sys.platform != "win32"


class Folders(unittest.TestCase):
    def test_linux_uses_the_xdg_folders(self):
        base = Path(tempfile.gettempdir()).resolve()
        with mock.patch.object(sys, "platform", "linux"), \
                mock.patch.dict(os.environ, {"XDG_CONFIG_HOME": str(base / "c"), "XDG_DATA_HOME": str(base / "d")}):
            self.assertEqual(paths.roaming(), base / "c" / "Mor")
            self.assertEqual(paths.local(), base / "d" / "Mor")
        with mock.patch.object(sys, "platform", "linux"), mock.patch.dict(os.environ, {"XDG_DATA_HOME": "relative"}), \
                mock.patch.object(Path, "home", return_value=base):
            self.assertEqual(paths.local(), base / ".local/share" / "Mor")  # (a relative one is ignored, as XDG says)

    def test_linux_without_xdg_variables_uses_the_home_defaults(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith("XDG_")}
        with mock.patch.object(sys, "platform", "linux"), mock.patch.dict(os.environ, env, clear=True), \
                mock.patch.object(Path, "home", return_value=Path("/home/u")):
            self.assertEqual(paths.roaming(), Path("/home/u/.config/Mor"))
            self.assertEqual(paths.local(), Path("/home/u/.local/share/Mor"))

    def test_windows_keeps_appdata(self):
        with mock.patch.object(sys, "platform", "win32"), \
                mock.patch.dict(os.environ, {"APPDATA": "C:/r", "LOCALAPPDATA": "C:/l"}):
            self.assertEqual(paths.roaming(), Path("C:/r/Mor"))
            self.assertEqual(paths.local(), Path("C:/l/Mor"))


class Registration(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        home = Path(self.tmp.name)
        for patcher in (mock.patch.object(Path, "home", return_value=home),
                        mock.patch.object(register.paths, "local", return_value=home / "data" / "Mor")):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.home = home

    def test_flatpak_registration_starts_the_helper_with_flatpak_run(self):
        manifest = register.register("io.github.overhypedcat.MorHelper")
        data = json.loads(manifest.read_text(encoding="utf-8"))
        self.assertEqual(manifest, self.home / ".mozilla" / "native-messaging-hosts" / "mor_helper.json")
        self.assertEqual((data["name"], data["type"], data["allowed_extensions"]),
                         ("mor_helper", "stdio", ["mor@overhypedcat"]))
        script = Path(data["path"]).read_text(encoding="utf-8")
        self.assertTrue(script.startswith("#!/bin/sh\n"))
        self.assertIn('exec flatpak run --die-with-parent --command=mor-helper io.github.overhypedcat.MorHelper "$@"',
                      script)
        if POSIX:
            self.assertTrue(os.access(data["path"], os.X_OK))

    def test_source_registration_runs_this_python(self):
        script = register.launcher_script(None, "/venv/bin/python")
        self.assertIn('exec "/venv/bin/python" -m mor_helper "$@"', script)

    def test_unregister_removes_both(self):
        manifest = register.register(None)
        launcher = register.launcher_path()
        register.unregister()
        self.assertFalse(manifest.exists() or launcher.exists())
        register.unregister()  # (nothing there: no error)


@unittest.skipUnless(POSIX, "file modes are Linux's")
class ServerFilesAreTheUsersAlone(unittest.TestCase):
    def test_an_added_server_is_readable_by_its_user_only(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        text = "[Interface]\nPrivateKey = x\n[Peer]\n"
        with mock.patch.dict(os.environ, {"XDG_CONFIG_HOME": tmp.name}):
            self.assertEqual(vpn.add_config("wg-NL-FREE-1.conf", text), (True, None))
            self.assertEqual(vpn.add_config("wg-NL-FREE-1.conf", text), (True, None))  # (again: stays so)
        mode = (Path(tmp.name) / "Mor" / "vpn" / "wg-NL-FREE-1.conf").stat().st_mode & 0o777
        self.assertEqual(mode, 0o600)


@unittest.skipUnless(POSIX, "the tunnel's watcher is Linux's")
class TunnelEndsWithTheHelper(unittest.TestCase):
    """A stand-in for wireproxy (a sleeping process writing its pid) under the watcher."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.fake = self.tmp / "wireproxy"
        self.fake.write_text('#!/bin/sh\necho $$ > "$2.pid"\nexec sleep 300\n', encoding="utf-8")
        self.fake.chmod(0o755)
        self.cfg = self.tmp / "wireproxy.conf"

    def pid(self):
        for _ in range(50):
            if (self.tmp / "wireproxy.conf.pid").exists():
                return int((self.tmp / "wireproxy.conf.pid").read_text())
            time.sleep(0.05)
        self.fail("the tunnel never started")

    def alive(self, pid):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        state = Path(f"/proc/{pid}/stat")
        return not (state.exists() and state.read_text().split(")")[-1].split()[0] == "Z")

    def gone(self, pid, within=3.0):
        end = time.monotonic() + within
        while time.monotonic() < end:
            if not self.alive(pid):
                return True
            time.sleep(0.05)
        return False

    def test_stopping_closes_the_pipe_and_the_tunnel_ends(self):
        tunnel = vpn.Tunnel()
        tunnel.proc = subprocess.Popen(vpn.tunnel_command(self.fake, self.cfg), stdin=subprocess.PIPE)
        child = self.pid()
        self.assertTrue(tunnel.running())
        tunnel.stop()
        self.assertTrue(self.gone(child))
        self.assertFalse(tunnel.running())

    def test_a_killed_helper_takes_the_tunnel_with_it(self):
        # the "helper": a Python that starts the watched tunnel and then sleeps, killed with SIGKILL
        code = ("import subprocess,sys,time; from mor_helper import vpn; "
                "subprocess.Popen(vpn.tunnel_command(sys.argv[1], sys.argv[2]), stdin=subprocess.PIPE); time.sleep(300)")
        helper = subprocess.Popen([sys.executable, "-c", code, str(self.fake), str(self.cfg)],
                                  cwd=str(Path(__file__).resolve().parents[1]))
        child = self.pid()
        helper.kill()
        helper.wait()
        self.assertTrue(self.gone(child), "the tunnel outlived a killed helper")

    def test_a_tunnel_that_ends_by_itself_is_seen_as_ended(self):
        self.fake.write_text('#!/bin/sh\necho $$ > "$2.pid"\nexit 1\n', encoding="utf-8")
        proc = subprocess.Popen(vpn.tunnel_command(self.fake, self.cfg), stdin=subprocess.PIPE)
        self.pid()
        proc.wait(timeout=3)  # (the shell ends with it, so running() says so)
        proc.stdin.close()


if __name__ == "__main__":
    unittest.main()
