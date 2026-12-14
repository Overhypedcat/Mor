import base64
import unittest
from unittest import mock

import numpy as np

from mor_helper.musicfilter import relay, status
from mor_helper.musicfilter.songs import Song
from mor_helper.session import CHUNK, FilterSession


class FakeTracker:
    def __init__(self, heard, library, on_state, on_problem, on_ready=None, on_step=None, on_until=None,
                 clock=None):
        self.heard, self.on_state, self.on_problem, self.on_ready = heard, on_state, on_problem, on_ready
        self.playing = None
        self.retried = 0

    def _tell_ready(self):
        self.on_ready(0)

    def retry_soon(self):
        self.retried += 1

    def removal(self, removed_db, clear=None, heard=None):
        self.removals = getattr(self, "removals", []) + [removed_db]
        self.heard_gains = getattr(self, "heard_gains", []) + [heard]
        self.clears = getattr(self, "clears", []) + [clear]


class SessionTests(unittest.TestCase):
    def setUp(self):
        self.sent = []
        self.session = FilterSession("tab1", self.sent.append, relay.Budget(lambda: 0.0), library=object(),
                                     tracker_factory=FakeTracker)

    def test_the_streams_sound_is_heard_in_order(self):
        for part in (np.arange(3, dtype="<f4"), np.arange(3, 5, dtype="<f4")):
            self.session.hear(base64.b64encode(part.tobytes()).decode())
        sound, start = self.session.heard.latest(5)
        np.testing.assert_array_equal(sound, [0, 1, 2, 3, 4])
        self.assertEqual(start, 0)

    def test_a_report_gets_the_last_minute_of_sound_and_how_the_filter_stands(self):
        self.assertIsNone(self.session.last_minute())
        for part in (np.ones(48000 * 50, "<f4"), np.full(48000 * 20, 2, "<f4")):
            self.session.hear(base64.b64encode(part.tobytes()).decode())
        sound = self.session.last_minute()
        self.assertEqual(len(sound), 48000 * 60)
        self.assertEqual((sound[0], sound[-1]), (1, 2))  # the latest minute, in order
        song = Song("k1", "Title", "Artist")
        self.session.tracker.playing = relay.Playing(song, np.zeros((2, 4), np.int16), None, -4, "vid1", 2)
        snap = self.session.snapshot()
        self.assertEqual(snap["heard_seconds"], 70.0)  # (all it took in, of which a report has the last minute)
        self.assertEqual((snap["playing"]["copy"], snap["playing"]["offset"], snap["playing"]["round"]), ("vid1", -4, 2))
        self.assertFalse(snap["stopped"])

    def test_a_stopped_filter_gives_up_its_turn_for_shazam(self):
        budget = relay.Budget(lambda: 0.0)
        session = FilterSession("t", self.sent.append, budget, library=object(), tracker_factory=FakeTracker)
        budget.wait(2, who=session.tracker)  # its routine clip waits for its turn among the tabs
        budget.wait(2, who="another tab")
        session.stop()
        self.assertEqual(list(budget.turns), ["another tab"])
        self.assertTrue(session.tracker.stopped)

    def test_a_sound_effect_shazam_names_is_no_song(self):
        effect = Song("9", "School Auditorium Crowd Applause and Cheering", "Sound FX")
        session = FilterSession("t", self.sent.append, relay.Budget(lambda: 0.0), library=object(),
                                tracker_factory=FakeTracker)
        session.tracker.recognize = lambda sound: effect
        session._log_answers()
        with mock.patch("mor_helper.session.unnamed.keep") as keep, self.assertLogs("mor.filter", "INFO") as logged:
            self.assertIsNone(session.tracker.recognize(np.zeros(relay.RATE, np.float32)))
        keep.assert_not_called()  # (it was named: not an unnamed clip)
        self.assertIn("a sound effect, not a song", logged.records[-1].getMessage())

    def test_the_shared_budget_is_the_trackers(self):
        budget = relay.Budget(lambda: 0.0)
        session = FilterSession("t", self.sent.append, budget, library=object(), tracker_factory=FakeTracker)
        self.assertIs(session.tracker.budget, budget)

    def test_the_tabs_removal_goes_to_the_tracker_and_every_ten_seconds_to_the_log(self):
        with self.assertLogs("mor.filter", "INFO") as logged:
            for second in range(10):
                self.session.removal({"type": "removal", "removed": 12.4 + second, "clear": 20, "rate": 1.99e-4,
                                      "gap": 0.04})
            self.session.removal({"type": "removal", "removed": "nonsense"})  # (dropped)
            self.session.removal({"type": "removal", "removed": float("nan")})
        self.assertEqual(len(self.session.tracker.removals), 10)
        self.assertEqual(self.session.tracker.clears, [20] * 10)
        self.assertEqual(self.session.tracker.heard_gains, [None] * 10)  # (the cancellers' gains not told)
        self.session.removal({"type": "removal", "removed": 0.0, "volumes": [0.0, 0.02]})
        self.session.removal({"type": "removal", "removed": 0.0, "volumes": [0.0, "x"]})
        self.assertEqual(self.session.tracker.heard_gains[-2:], [[0.0, 0.02], None])
        self.assertEqual([r.getMessage() for r in logged.records],
                         ["tab1 removing: 12 13 14 15 16 17 18 19 20 21 dB the last 10 s (left ? ? ? ? ? ? ? ? ? ?, "
                          "right ? ? ? ? ? ? ? ? ? ?; song heard at ?/?), the song 199 ppm fast against its copy, "
                          "+0.04 samples off"])

    def test_each_ears_removal_is_logged_and_a_canceller_made_afresh_is_said(self):
        with self.assertLogs("mor.filter", "INFO") as logged:
            for second in range(10):
                self.session.removal({"type": "removal", "removed": 3.0, "ears": [20.0, 0.4],
                                      "fresh": [1] if second == 4 else [], "volumes": [0.98, 0.012]})
        lines = [r.getMessage() for r in logged.records]
        self.assertEqual(lines[0], "tab1 the right ear took nothing out while the other did (its canceller heard the "
                                   "song at 0.012, the other's at 0.980): it starts afresh")
        self.assertEqual(lines[1], "tab1 removing: 3 3 3 3 3 3 3 3 3 3 dB the last 10 s (left 20 20 20 20 20 20 20 20 "
                                   "20 20, right 0 0 0 0 0 0 0 0 0 0; song heard at 0.980/0.012), the song ? ppm fast "
                                   "against its copy")

    def test_a_new_song_sends_its_copy_first_then_its_place(self):
        sound = (np.arange(2 * 10, dtype=np.int16).reshape(2, 10))
        song = Song("k1", "Title", "Artist")
        self.session.tracker.playing = relay.Playing(song, sound, None, -4, "vid1", 2, rate=2e-4, anchor=48000)
        self.session.tell_playing()
        copy, place = self.sent
        self.assertEqual(copy["type"], "copy")
        self.assertEqual((copy["copy"], copy["part"], copy["parts"], copy["length"]), ("vid1", 0, 1, 10))
        self.assertEqual(np.frombuffer(base64.b64decode(copy["data"]), "<i2").tolist(), sound.ravel().tolist())
        self.assertEqual(place["playing"], {"key": "k1", "title": "Title", "artist": "Artist", "copy": "vid1",
                                            "offset": -4, "round": 2, "rate": 2e-4, "anchor": 48000})
        self.session.tell_playing()  # nothing changed: nothing sent
        self.assertEqual(len(self.sent), 2)

    def test_a_move_in_the_same_copy_sends_only_the_place(self):
        playing = relay.Playing(Song("k", "T", "A"), np.zeros((2, 4), np.int16), None, 0, "v", 0)
        self.session.tracker.playing = playing
        self.session.tell_playing()
        self.session.tracker.playing = playing.moved_to(100, 0)
        self.session.tell_playing()
        self.session.tracker.playing = None
        self.session.tell_playing()
        kinds = [m["type"] for m in self.sent]
        self.assertEqual(kinds, ["copy", "playing", "playing", "playing"])
        self.assertEqual(self.sent[2]["playing"]["offset"], 100)
        self.assertIsNone(self.sent[3]["playing"])
        self.assertEqual([m["seq"] for m in self.sent[1:]], [1, 2, 3])

    def test_a_long_copy_goes_in_pieces_under_a_megabyte(self):
        samples = CHUNK  # 2 channels x 2 bytes: four pieces' worth
        self.session.send_copy("v", np.ones((2, samples), np.int16))
        self.assertEqual([m["part"] for m in self.sent], [0, 1, 2, 3])
        self.assertTrue(all(len(m["data"]) < 1_000_000 for m in self.sent))

    def test_what_it_tells_goes_to_the_tab(self):
        self.session.start()
        self.session.stop()
        self.session.tracker.on_problem("Shazam is down")
        self.session.broken("The music filter broke")
        lines = [m["line"] for m in self.sent if m["type"] == "status"]
        self.assertEqual(lines[:2], [status.LISTENING, "ready 0"])
        self.assertIn("problem Shazam is down", lines)
        self.assertEqual(lines[-1], "problem The music filter broke")
        self.assertTrue(all(m["sid"] == "tab1" for m in self.sent))

    def test_a_filter_that_cant_start_says_why(self):
        lines = []
        session = FilterSession("t", lambda m: lines.append(m.get("line")), relay.Budget(lambda: 0.0),
                                library=object(), tracker_factory=FakeTracker)
        with mock.patch.object(relay, "_warm_up", side_effect=RuntimeError("deadlock detected")):
            session._think()
        self.assertEqual(lines[-1], "problem Music filter error | The music filter couldn't start: RuntimeError: "
                                    "deadlock detected")

    def test_retry_reaches_the_tracker(self):
        self.session.retry()
        self.assertEqual(self.session.tracker.retried, 1)


if __name__ == "__main__":
    unittest.main()


class LogTests(unittest.TestCase):
    """What the filter did, step by step, is in the helper's log, for reports."""

    def test_steps_problems_copies_and_places_are_logged_but_not_the_countdown(self):
        sent = []
        tracker_holder = {}

        class Tracker(FakeTracker):
            def __init__(self, *a, **k):
                super().__init__(*a, **k)
                tracker_holder["t"] = self

            def _copy(self, video_id):
                return "sound"

        session = FilterSession("tab1", sent.append, relay.Budget(lambda: 0.0), library=object(),
                                tracker_factory=Tracker)
        with self.assertLogs("mor.filter", level="INFO") as logs:
            session.teller.step("Lining up A - B")
            session.teller.report("Shazam is down")
            session.teller.ready(12)
            self.assertEqual(tracker_holder["t"]._copy("vid9"), "sound")  # still does what it did
            tracker_holder["t"].playing = relay.Playing(Song("k", "B", "A"), np.zeros((2, 4), np.int16), None, 77,
                                                        "vid9", 1)
            session.tell_playing()
        text = "\n".join(logs.output)
        self.assertIn("tab1 step Lining up A - B", text)
        self.assertIn("tab1 problem Shazam is down", text)
        self.assertIn("tab1 trying YouTube copy vid9", text)
        self.assertIn("tab1 taking out A - B (copy vid9, song sample 77 at stream sample 0, round 1)", text)
        self.assertNotIn("ready", text)
        self.assertTrue(any(m.get("line") == "ready 12" for m in sent))  # the tab still hears the countdown


class AlignmentLogTests(unittest.TestCase):
    """How sure each try at lining up was is logged; what lining up finds stays the same."""

    def test_a_copy_that_doesnt_line_up_says_how_sure_it_was(self):
        from mor_helper.musicfilter import align
        rng = np.random.default_rng(3)
        song = rng.standard_normal(48000 * 20).astype(np.float32)
        noise = rng.standard_normal(48000 * 6).astype(np.float32)
        with self.assertLogs("mor.filter", level="INFO") as logs:
            found = align.find(song[48000 * 5: 48000 * 11], song)
            missing = align.find(noise, song)
        self.assertEqual(found[0], 48000 * 5)  # lined up exactly, as without the log
        self.assertIsNone(missing[0])
        self.assertIn("lining up: found (sure", logs.output[0])
        self.assertIn("lining up: not found (sure", logs.output[1])
        self.assertIn("14.0 counts", logs.output[1])
