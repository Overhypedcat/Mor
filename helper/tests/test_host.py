import io
import json
import os
import struct
import tempfile
import time
import unittest
from unittest import mock

from mor_helper import host


def wire(*messages):
    out = b""
    for m in messages:
        data = json.dumps(m).encode()
        out += struct.pack("<I", len(data)) + data
    return io.BytesIO(out)


def unwire(data):
    messages, at = [], 0
    while at < len(data):
        size = struct.unpack("<I", data[at:at + 4])[0]
        messages.append(json.loads(data[at + 4:at + 4 + size]))
        at += 4 + size
    return messages


class FakeSession:
    made = []

    def __init__(self, sid, send, budget, library=None):
        self.sid, self.heard, self.stopped, self.retried = sid, [], False, 0
        FakeSession.made.append(self)

    def start(self):
        pass

    def stop(self):
        self.stopped = True

    def hear(self, data):
        self.heard.append(data)

    def retry(self):
        self.retried += 1

    def removal(self, message):
        self.removals = getattr(self, "removals", []) + [message["removed"]]

    def snapshot(self):
        return {"sid": self.sid}

    def last_minute(self):
        import numpy as np
        return np.zeros(4800, np.float32)


class HostTests(unittest.TestCase):
    def setUp(self):
        FakeSession.made = []
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {"APPDATA": self.tmp.name, "LOCALAPPDATA": self.tmp.name,
                                                     "XDG_CONFIG_HOME": self.tmp.name, "XDG_DATA_HOME": self.tmp.name})
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_host(self, *messages, prober=None):
        out = io.BytesIO()
        h = host.Host(wire(*messages), out, session_factory=FakeSession, prober=prober or (lambda *a: {}))
        with mock.patch("mor_helper.host.songs.Library"):
            h.run()
        return h, unwire(out.getvalue())

    def test_a_tabs_filter_hears_retries_and_ends_with_the_connection(self):
        h, _ = self.run_host({"type": "filter-start", "sid": "1"}, {"type": "heard", "sid": "1", "data": "AAAA"},
                             {"type": "retry", "sid": "1"}, {"type": "heard", "sid": "nobody", "data": "x"})
        session, = FakeSession.made
        self.assertEqual((session.heard, session.retried), (["AAAA"], 1))
        self.assertTrue(session.stopped)  # Firefox closed the connection: everything stops
        self.assertEqual(h.sessions, {})

    def test_the_tabs_removal_goes_to_its_filter(self):
        self.run_host({"type": "filter-start", "sid": "1"}, {"type": "removal", "sid": "1", "removed": 12.5},
                      {"type": "removal", "sid": "nobody", "removed": 3.0})
        session, = FakeSession.made
        self.assertEqual(session.removals, [12.5])

    def test_starting_again_replaces_the_tabs_filter(self):
        self.run_host({"type": "filter-start", "sid": "1"}, {"type": "filter-start", "sid": "1"},
                      {"type": "filter-stop", "sid": "1"})
        first, second = FakeSession.made
        self.assertTrue(first.stopped and second.stopped)

    def test_an_ad_blocker_report_is_saved_with_the_extensions_state_and_lines(self):
        _, said = self.run_host({"type": "report", "id": 7, "kind": "ads", "state": {"x": 1}, "lines": ["a", "b"]})
        answer, = [m for m in said if m["type"] == "report"]
        self.assertEqual(answer["id"], 7)
        folder = answer["path"]
        with open(os.path.join(folder, "report.json"), encoding="utf-8") as f:
            saved = json.load(f)
        self.assertEqual(saved["extension"], {"x": 1})
        self.assertEqual(saved["helper"]["version"], host.VERSION)
        with open(os.path.join(folder, "log.txt"), encoding="utf-8") as f:
            self.assertEqual(f.read(), "a\nb\n")
        self.assertTrue(folder.startswith(os.path.join(self.tmp.name, "Mor", "reports")))

    def test_a_music_filter_report_carries_the_filters_state_its_sound_and_the_helpers_log(self):
        os.makedirs(os.path.join(self.tmp.name, "Mor"), exist_ok=True)
        with open(os.path.join(self.tmp.name, "Mor", "helper.log"), "w", encoding="utf-8") as f:
            f.write("helper line\n")
        _, said = self.run_host({"type": "filter-start", "sid": "1"},
                                {"type": "report", "id": 1, "kind": "music", "sid": "1", "state": {}, "lines": "x"})
        answer, = [m for m in said if m["type"] == "report"]
        folder = answer["path"]
        with open(os.path.join(folder, "report.json"), encoding="utf-8") as f:
            self.assertEqual(json.load(f)["helper"]["filter"], {"sid": "1"})
        with open(os.path.join(folder, "log.txt"), encoding="utf-8") as f:
            self.assertIn("helper line", f.read())
        self.assertTrue(os.path.exists(os.path.join(folder, "stream.wav")))

    def test_a_filter_whose_state_cant_be_read_still_gets_its_report(self):
        with mock.patch.object(FakeSession, "snapshot", side_effect=RuntimeError("dictionary changed size during iteration")):
            _, said = self.run_host({"type": "filter-start", "sid": "1"},
                                    {"type": "report", "id": 1, "kind": "music", "sid": "1", "state": {}, "lines": []})
        answer, = [m for m in said if m["type"] == "report"]
        with open(os.path.join(answer["path"], "report.json"), encoding="utf-8") as f:
            self.assertIn("RuntimeError", json.load(f)["helper"]["filter"]["error"])

    def test_any_failure_to_write_a_report_is_answered_not_left_to_time_out(self):
        with mock.patch("mor_helper.host.reports.write", side_effect=ValueError("odd")):
            _, said = self.run_host({"type": "report", "id": 3, "kind": "ads", "state": {}, "lines": []})
        answer, = [m for m in said if m["type"] == "report"]
        self.assertEqual(answer["id"], 3)
        self.assertTrue(answer["error"].startswith("Report not saved | The report couldn't be written: ValueError"))

    def test_a_report_that_cant_be_written_says_why(self):
        with mock.patch("mor_helper.host.reports.write", side_effect=OSError(28, "No space left on device")):
            _, said = self.run_host({"type": "report", "id": 2, "kind": "ads", "state": {}, "lines": []})
        answer, = [m for m in said if m["type"] == "report"]
        self.assertTrue(answer["error"].startswith("Report not saved | The report couldn't be written"), answer)

    def test_the_ad_blockers_lines_go_to_a_file_of_their_own(self):
        with tempfile.TemporaryDirectory() as folder:
            handler = host.ads_handler(__import__("pathlib").Path(folder))
            try:
                handler.emit(__import__("logging").LogRecord("mor.ads", 20, "", 0,
                                                             "2026-12-04 19:18:52.124 tab 2: Ad markers on someone", None, None))
            finally:
                handler.close()
            with open(os.path.join(folder, "adblock.log"), encoding="utf-8") as f:
                self.assertEqual(f.read().rstrip(), "2026-12-04 19:18:52.124 tab 2: Ad markers on someone")

    def test_the_extensions_own_log_lines_go_to_the_ad_blockers_logger(self):
        with self.assertLogs("mor.ads", level="INFO") as logged:
            _, sent = self.run_host({"type": "log", "lines": ["tab 2: Ad markers on someone", "x" * 5000, 7]},
                                    {"type": "log"})
        self.assertEqual(logged.records[0].getMessage(), "tab 2: Ad markers on someone")
        self.assertEqual(len(logged.records[1].getMessage()), host.LOG_LINE_CHARS)  # one line can't fill it
        self.assertEqual(logged.records[2].getMessage(), "7")
        self.assertEqual(sent, [])  # nothing to answer, and a message without lines is no error

    def test_hello_says_what_is_set_up(self):
        _, replies = self.run_host({"type": "hello"})
        self.assertEqual(replies[0]["type"], "hello")
        self.assertEqual(replies[0]["version"], host.VERSION)
        self.assertEqual(replies[0]["servers"], [])
        self.assertIn("tunnel", replies[0])

    def test_servers_added_and_removed(self):
        conf = "[Interface]\nPrivateKey = a\n[Peer]\n"
        _, replies = self.run_host({"type": "server-add", "name": "wg-NL-FREE-1.conf", "text": conf},
                                   {"type": "server-add", "name": "x.conf", "text": "nope"},
                                   {"type": "server-remove", "name": "wg-NL-FREE-1.conf"})
        self.assertEqual(replies[0]["servers"], ["wg-NL-FREE-1"])
        self.assertIn("isn't a WireGuard config", replies[1]["error"])
        self.assertEqual(replies[2]["servers"], [])

    def test_an_unlock_is_answered_with_its_id(self):
        told = []

        def prober(channel, token, tunnel, in_use=False, as_page=False, avoid=()):
            told.append((in_use, as_page, avoid))
            return {"master": "#EXTM3U", "qualities": ["1440p60"], "error": None, "port": 1, "server": "a"}
        h = host.Host(wire(), io.BytesIO(), prober=prober)
        h.writer = io.BytesIO()
        h.handle({"type": "unlock", "id": 7, "channel": "x", "token": "t", "inUse": True, "adblock": True,
                  "avoid": ["b"]})
        deadline = time.monotonic() + 2
        while not h.writer.getvalue() and time.monotonic() < deadline:
            time.sleep(0.01)
        reply, = unwire(h.writer.getvalue())
        self.assertEqual((reply["id"], reply["master"], reply["channel"]), (7, "#EXTM3U", "x"))
        self.assertEqual(told, [(True, True, ["b"])])

    def test_an_unlock_that_crashes_is_said(self):
        def prober(*a, **k):
            raise RuntimeError("boom")
        h = host.Host(wire(), io.BytesIO(), prober=prober)
        h._unlock({"id": 1, "channel": "x", "token": "t"})
        reply, = unwire(h.writer.getvalue())
        self.assertIn("RuntimeError: boom", reply["error"])

    def test_anything_going_wrong_is_answered_not_dropped(self):
        _, replies = self.run_host({"type": "what"}, {"type": "retry"})
        self.assertIn("doesn't know 'what'", replies[0]["text"])

    def test_an_error_names_the_question_it_answers(self):
        _, replies = self.run_host({"type": "what", "id": 4})
        self.assertEqual(replies[0]["id"], 4)
        with mock.patch("mor_helper.vpn.add_config", side_effect=ValueError("bad")):
            _, replies = self.run_host({"type": "server-add", "id": 5, "name": "a", "text": "b"})
        self.assertEqual((replies[0]["type"], replies[0]["id"]), ("error", 5))

    def test_a_filter_whose_last_minute_cant_be_had_gets_its_report_saved_without_the_sound(self):
        with mock.patch.object(FakeSession, "last_minute", side_effect=MemoryError("no room"), create=True):
            _, said = self.run_host({"type": "filter-start", "sid": "1"},
                                    {"type": "report", "id": 6, "kind": "music", "sid": "1", "state": {}, "lines": []})
        answer, = [m for m in said if m["type"] == "report"]
        self.assertEqual(answer["id"], 6)
        self.assertFalse(os.path.exists(os.path.join(answer["path"], "stream.wav")))
        with open(os.path.join(answer["path"], "report.json"), encoding="utf-8") as f:
            self.assertEqual(json.load(f)["helper"]["sound"], "not saved: MemoryError: no room")

    def test_a_music_report_whose_log_cant_be_read_is_saved_saying_so(self):
        with mock.patch("mor_helper.host.reports.tail", side_effect=PermissionError("locked")):
            _, said = self.run_host({"type": "report", "id": 7, "kind": "music", "sid": "x", "state": {}, "lines": []})
        answer, = [m for m in said if m["type"] == "report"]
        with open(os.path.join(answer["path"], "log.txt"), encoding="utf-8") as f:
            self.assertIn("helper.log couldn't be read: PermissionError: locked", f.read())

    def test_a_crash_in_handling_is_told(self):
        with mock.patch("mor_helper.vpn.add_config", side_effect=ValueError("bad")):
            _, replies = self.run_host({"type": "server-add", "name": "a", "text": "b"})
        self.assertEqual(replies[0]["type"], "error")
        self.assertIn("ValueError: bad", replies[0]["text"])


if __name__ == "__main__":
    unittest.main()
