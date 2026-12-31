import unittest
from unittest import mock

import numpy as np

from mor_helper.musicfilter import relay, songs, status
from mor_helper.musicfilter.canceller import DELAY, HOP
from mor_helper.musicfilter.songs import Song

RATE = relay.RATE


class HeardTests(unittest.TestCase):
    def test_latest_across_the_ring(self):
        heard = relay.Heard(seconds=1, rate=10)  # room for 10 samples
        heard.add(np.arange(7, dtype=np.float32))
        heard.add(np.arange(7, 13, dtype=np.float32))
        sound, start = heard.latest(5)
        self.assertEqual(sound.tolist(), [8, 9, 10, 11, 12])
        self.assertEqual(start, 8)

    def test_more_than_fits_at_once(self):
        heard = relay.Heard(seconds=1, rate=4)
        heard.add(np.arange(10, dtype=np.float32))
        self.assertEqual(heard.latest(4)[0].tolist(), [6, 7, 8, 9])
        self.assertEqual(heard.total, 10)

    def test_not_enough_yet(self):
        heard = relay.Heard(seconds=1, rate=10)
        heard.add(np.zeros(3, np.float32))
        self.assertEqual(heard.latest(5), (None, 0))


class PlayingTests(unittest.TestCase):
    def setUp(self):
        sound = np.tile(np.arange(10, dtype=np.int16) * 3276, (2, 1))  # 10 samples
        self.playing = relay.Playing(Song("k", "t", "a"), sound, None, offset=5)

    def test_the_song_under_the_stream(self):
        part = self.playing.slice(0, 3)  # stream 0..2 is song 5..7
        np.testing.assert_allclose(part[0], np.array([5, 6, 7]) * 3276 / 32768, rtol=1e-6)

    def test_silence_where_the_song_isnt(self):
        part = self.playing.slice(-7, 4)  # song -2..1: two samples before it starts
        np.testing.assert_allclose(part[0], np.array([0, 0, 0, 1]) * 3276 / 32768, rtol=1e-6)

    def test_none_once_its_over(self):
        self.assertIsNone(self.playing.slice(5, 3))
        self.assertIsNone(self.playing.slice(-20, 3))

    def test_mono_slices(self):
        mono = relay.Mono(np.array([[0, 32767], [32767, 32767]], np.int16))
        self.assertEqual(len(mono), 2)
        np.testing.assert_allclose(mono[:], [0.5, 1.0], atol=1e-4)


class BudgetTests(unittest.TestCase):
    def test_a_few_at_once_then_one_each_while(self):
        now = [0.0]
        budget = relay.Budget(lambda: now[0], size=3, every=20)
        for _ in range(3):
            self.assertEqual(budget.wait(), 0)
            budget.take()
        self.assertEqual(budget.wait(), 20)
        now[0] = 10
        self.assertEqual(budget.wait(), 10)
        now[0] = 20
        self.assertEqual(budget.wait(), 0)
        budget.take()
        now[0] = 40.0 - 1e-12  # due now, but for rounding
        self.assertEqual(budget.wait(), 0)
        now[0] = 1000  # a long while: back to 3 at once, never more
        for _ in range(3):
            budget.take()
        self.assertGreater(budget.wait(), 0)

    def test_stays_under_what_shazam_was_seen_to_refuse(self):
        # measured: 2 at once (the 3rd refused), then about 3.5 a minute however fast it's asked
        now = [0.0]
        budget = relay.Budget(lambda: now[0])
        sent = []
        while now[0] < 120:
            if not budget.wait():
                budget.take()
                sent.append(now[0])
            now[0] += 1
        self.assertEqual(len([t for t in sent if t < 3]), 2)  # never a 3rd at once (asked once a second here)
        for start in range(0, 61):
            self.assertLessEqual(len([t for t in sent if start <= t < start + 60]), 4)  # under 3.5 a minute after
        self.assertLessEqual(len(sent) - 2, 120 / 17.5)  # its sustained rate, over two minutes


class FakeTracker:
    playing = None


class FilterTests(unittest.TestCase):
    def setUp(self):
        self.problems = []

    def setUp(self):
        self.problems = []

    def test_without_a_song_the_sound_goes_through(self):
        tracker = FakeTracker()
        filt = relay.Filter(relay.Heard(), tracker, self.problems.append)
        sound = np.random.default_rng(0).normal(0, 0.1, (2, 10 * HOP)).astype(np.float32)
        out = filt.push(sound)
        self.assertEqual([index for index, _ in out], [i * HOP - DELAY for i in range(10)])
        joined = np.concatenate([part for _, part in out], axis=1)[:, DELAY:]
        np.testing.assert_allclose(joined, sound[:, : joined.shape[1]], atol=1e-4)
        self.assertEqual(filt.heard.total, 10 * HOP)

    def test_an_ear_that_takes_nothing_out_while_the_other_does_gets_a_fresh_canceller(self):
        filt = relay.Filter(relay.Heard(), FakeTracker(), self.problems.append)
        left, right = filt.cancellers
        left.volume, right.volume = 0.9, 0.01  # (the right one locked out: it hears the song at almost nothing)
        right.shape[:] = 0.5
        for _ in range(4):
            self.assertEqual(filt.check_ears([20.0, 0.5]), [])
        self.assertEqual(filt.check_ears([20.0, 0.5]), [1])
        self.assertIs(filt.cancellers[1], right)  # (the same one: its sound flows on)
        self.assertFalse(right.shape.any())  # what it learned is gone
        right.volume = 0.8  # a working canceller (a mic in that ear only) keeps what it learned
        for _ in range(10):
            self.assertEqual(filt.check_ears([20.0, 0.5]), [])
        left.volume = right.volume = 0.01
        for _ in range(10):  # both ears little: the song quiet under talk, not a stuck ear
            self.assertEqual(filt.check_ears([3.0, 0.5]), [])
        for _ in range(4):
            filt.check_ears([0.5, 12.0])
        filt.check_ears([4.0, 12.0])  # (a second between breaks the run)
        for _ in range(4):
            self.assertEqual(filt.check_ears([0.5, 12.0]), [])
        self.assertEqual(filt.check_ears([0.5, 12.0]), [0])
        self.assertEqual(filt.check_ears([None, 12.0]), [])

    def test_each_ears_second_is_measured_while_a_song_is_taken_out(self):
        filt = relay.Filter(relay.Heard(), FakeTracker(), self.problems.append)
        seen = []
        filt.check_ears = lambda ears: seen.append(ears) or []
        block = np.full((2, HOP), 0.1, np.float32)
        result = block.copy()
        result[0] *= 0.1  # the left ear turned down 20 dB, the right not at all
        for _ in range(relay.REMOVAL_SLICES):
            filt._ears(block, result)
        self.assertEqual(len(seen), 1)
        self.assertAlmostEqual(seen[0][0], 20.0, places=3)
        self.assertAlmostEqual(seen[0][1], 0.0, places=3)

    def test_a_retry_starts_the_cancellers_from_nothing(self):
        tracker = FakeTracker()
        filt = relay.Filter(relay.Heard(), tracker, self.problems.append)
        song = np.zeros((2, RATE), np.int16)
        tracker.playing = relay.Playing(Song("a", "A", "x"), song, None, 0, "v1", round=0)
        filt.push(np.zeros((2, HOP), np.float32))
        learned = list(filt.cancellers)
        tracker.playing = tracker.playing.moved_to(5, 0)  # the same song a few samples on: they keep going
        filt.push(np.zeros((2, HOP), np.float32))
        self.assertEqual(filt.cancellers, learned)
        for c in filt.cancellers:
            c.shape[:] = 0.5  # (as if they had learned the streamer's EQ)
        tracker.playing = relay.Playing(Song("a", "A", "x"), song, None, 5, "v1", round=1)  # a retry
        filt.push(np.zeros((2, HOP), np.float32))
        self.assertEqual(filt.cancellers, learned)  # (the same ones, so the sound through them flows on...)
        self.assertTrue(all(not c.shape.any() for c in filt.cancellers))  # ...but what they learned is gone

    def test_a_new_song_starts_over_but_keeps_the_streamers_sound(self):
        tracker = FakeTracker()
        filt = relay.Filter(relay.Heard(), tracker, self.problems.append)
        song = np.zeros((2, RATE), np.int16)
        tracker.playing = relay.Playing(Song("a", "A", "x"), song, None, 0)
        filt.push(np.zeros((2, HOP), np.float32))
        filt.cancellers[0].volume = 3.0
        filt.cancellers[0].shape[5, 0] = 0.7  # what it learned of the streamer's EQ
        tracker.playing = relay.Playing(Song("a", "A", "x"), song, None, 10)  # same song, nudged: kept
        filt.push(np.zeros((2, HOP), np.float32))
        self.assertEqual(filt.cancellers[0].volume, 3.0)
        tracker.playing = relay.Playing(Song("b", "B", "x"), song, None, 10)
        filt.push(np.zeros((2, HOP), np.float32))
        self.assertEqual(filt.cancellers[0].volume, 1.0)  # the volume starts over...
        self.assertEqual(filt.cancellers[0].shape[5, 0], 0.7)  # ...the EQ stays

    def test_a_broken_filter_lets_the_sound_through_in_step(self):
        tracker = FakeTracker()
        filt = relay.Filter(relay.Heard(), tracker, lambda text, lasting=False: self.problems.append((text, lasting)))
        filt.cancellers[0].process = lambda *a: 1 / 0
        sound = np.random.default_rng(3).normal(0, 0.1, (2, 8 * HOP)).astype(np.float32)
        out = filt.push(sound)
        self.assertTrue(filt.broken)
        self.assertEqual(self.problems, [("Filter broke | The music filter broke, the sound plays unfiltered: "
                                          "ZeroDivisionError: division by zero", True)])  # said once, and it stays
        joined = np.concatenate([part for _, part in out], axis=1)
        self.assertEqual(out[0][0], -DELAY)
        np.testing.assert_array_equal(joined[:, DELAY:], sound[:, : joined.shape[1] - DELAY])


class FakeLibrary:
    def __init__(self, ids):
        self.ids = ids
        self.remembered = {}
        self.asked = 0
        self.before = []  # (Song, id, print path) of songs heard before
        self.prints = {}

    def candidates(self, song):
        self.asked += 1
        return iter(self.ids)

    def fetch(self, video_id):
        return video_id

    def remember(self, song, video_id):
        self.remembered[song.key] = video_id

    def heard_before(self):
        return self.before

    def keep_print(self, video_id, sound_print):
        self.prints[video_id] = sound_print


class TrackerTests(unittest.TestCase):
    def setUp(self):
        # these follow the pipeline with 5 s asked about (the sound fed below is cut to that); how much Shazam
        # hears, and the wait before the next song, have tests of their own (TimingTests)
        for name in ("ASK_S", "LONGER_ASK_S"):
            patch = mock.patch.object(relay, name, 5)
            patch.start()
            self.addCleanup(patch.stop)
        rng = np.random.default_rng(5)
        self.song = (rng.normal(0, 0.2, (2, 40 * RATE)) * 32767 / 4).astype(np.int16)
        self.now = 0.0
        self.states = []
        self.problems = []
        self.problems = []
        self.recognized = Song("k", "Song", "Artist")
        self.heard = relay.Heard()
        self.library = FakeLibrary(["wrong", "right"])
        copies = {"right": self.song, "wrong": (rng.normal(0, 0.2, (2, 40 * RATE)) * 8000).astype(np.int16)}
        self.untils = []
        self.tracker = relay.Tracker(self.heard, self.library, self.states.append, self.problems.append,
                                     recognize=self.recognize, load=copies.get, clock=lambda: self.now,
                                     on_until=lambda which, seconds: self.untils.append((which, seconds)))

    def recognize(self, sound):
        if isinstance(self.recognized, Exception):
            raise self.recognized
        return self.recognized

    def hear(self, start_s, seconds):
        part = self.song[:, start_s * RATE:(start_s + seconds) * RATE].mean(0) / 32768
        self.heard.add(part.astype(np.float32))

    def step(self, after_s):
        self.now += after_s
        self.tracker.look()

    def test_each_step_told(self):
        steps = []
        self.tracker.on_step = steps.append
        self.hear(10, 9)
        self.step(0)
        copy = ["Downloading", "Decoding", "Lining up"]  # each copy tried: the wrong one first, then the right one
        self.assertEqual(steps, ["Asking Shazam", "Finding a copy", *copy, *copy, "Removing song"])
        self.assertFalse([s for s in steps if "Song" in s or "Artist" in s])  # a few words, never the song's name

    def test_a_retry_forgets_the_song_and_asks_shazam_afresh(self):
        ready = []
        self.tracker.on_ready = ready.append
        self.hear(10, 9)
        self.step(0)  # taken out: one request
        self.assertIsNotNone(self.tracker.playing)
        asked = []
        self.recognize = lambda sound: asked.append(1) or self.recognized
        self.tracker.recognize = self.recognize
        self.library.before = [(self.recognized, "right", "nowhere")]  # heard before: never the answer to a retry
        self.tracker.retry_soon()
        self.step(1)
        self.assertEqual(asked, [1])  # Shazam itself, at once (its budget had room)
        self.assertEqual(self.states, [status.FILTERING, status.LISTENING, status.FILTERING])
        self.assertEqual(len(ready), 2)  # each request tells the app how long until the next may go

    def test_a_retry_tries_the_songs_other_copy_first(self):
        self.library.ids = ["right", "again"]  # two copies of the song, both lining up
        self.tracker.load = {"right": self.song, "again": self.song.copy()}.get
        self.hear(10, 9)
        self.step(0)
        self.assertEqual(self.tracker.playing.video_id, "right")
        self.tracker.retry_soon()
        self.step(1)
        playing = self.tracker.playing
        self.assertEqual((playing.video_id, playing.round), ("again", 1))  # the one that didn't do: tried last
        self.assertEqual(self.library.remembered, {"k": "again"})

    def test_a_retry_with_only_that_copy_takes_it_again_afresh(self):
        self.library.ids = ["right"]
        self.hear(10, 9)
        self.step(0)
        self.tracker.retry_soon()
        self.step(1)
        playing = self.tracker.playing
        self.assertEqual((playing.video_id, playing.round), ("right", 1))  # the cancellers start from nothing

    def test_a_retry_out_of_budget_waits_and_says_how_long(self):
        ready = []
        self.tracker.on_ready = ready.append
        self.tracker.budget.left = 0  # the budget spent by the filter's own requests
        asked = []
        self.tracker.recognize = lambda sound: asked.append(1)
        self.hear(10, 9)
        self.tracker.retry_soon()
        self.step(0)
        self.assertEqual(asked, [])  # never past the budget: Shazam would refuse for minutes
        self.assertEqual(ready, [relay.BUDGET_EVERY_S])
        self.assertIn(f"Shazam busy | Shazam can be asked again in {relay.BUDGET_EVERY_S} s", self.problems)
        self.assertEqual(self.untils[-1], ("problem", relay.BUDGET_EVERY_S))  # counted down where it's shown

    def test_a_refusal_tells_the_app_how_long(self):
        ready = []
        self.tracker.on_ready = ready.append
        self.recognized = songs.RateLimited("Shazam says too many requests")
        self.hear(10, 9)
        self.step(0)
        self.assertGreaterEqual(ready[-1], relay.LIMITED_S)

    def test_finds_the_copy_that_lines_up(self):
        self.hear(10, 9)  # the stream heard song 10 s..19 s
        self.step(0)
        playing = self.tracker.playing
        self.assertIsNotNone(playing)
        self.assertEqual(self.library.remembered, {"k": "right"})
        self.assertEqual(playing.offset, 10 * RATE)  # stream sample 0 is song sample 10 s
        self.assertEqual(self.states, [status.FILTERING])

    def test_shazams_place_in_the_song_picks_among_repeated_bars(self):
        self.song[:, 22 * RATE: 34 * RATE] = self.song[:, 4 * RATE: 16 * RATE]  # a loop: 4..16 s again at 22..34 s
        self.library.ids = ["right"]
        for said_s, expected_offset_s in ((27.0, 23), (9.0, 5)):  # Shazam heard the last 5 s: song 27 s (or 9 s) on
            with self.subTest(said_s=said_s):
                self.tracker.playing, self.tracker.next_at, self.tracker.shifts = None, 0.0, {}
                self.heard.total = 0
                self.recognized = Song("k", "Song", "Artist", offset=said_s)
                self.hear(23, 9)
                self.step(relay.BUDGET_EVERY_S)  # (Shazam may be asked again by then)
                self.assertEqual(self.tracker.playing.offset, expected_offset_s * RATE)

    def other_sound(self, seconds, seed=9):
        self.heard.add(np.random.default_rng(seed).normal(0, 0.1, seconds * RATE).astype(np.float32))

    def test_lets_go_when_the_song_stops(self):
        self.hear(10, 9)
        self.step(0)
        self.recognized = None
        for i in range(relay.LOST):
            self.other_sound(relay.MATCH_S, seed=i)
            self.step(relay.CHECK_S)
        self.assertIsNone(self.tracker.playing)
        self.assertEqual(self.states, [status.FILTERING, status.LISTENING])

    def test_holds_on_through_a_moment_of_not_hearing_it(self):
        self.hear(10, 9)
        self.step(0)
        self.recognized = None  # a shout over it: Shazam hears nothing it knows
        for i in range(relay.LOST - 1):
            self.other_sound(relay.FOLLOW_S, seed=i)
            self.step(relay.CHECK_S)
        self.assertIsNotNone(self.tracker.playing)  # still taken out all along
        self.assertEqual(self.states, [status.FILTERING])

    def test_a_different_song_switches_at_once(self):
        self.hear(10, 9)
        self.step(0)
        self.recognized = Song("other", "Other", "Artist")
        self.library.ids = []
        self.other_sound(relay.FOLLOW_S)
        self.step(relay.CHECK_S)  # gone from where it was: Shazam not asked yet, the sound is mostly the old song's
        self.assertIsNotNone(self.tracker.playing)
        self.other_sound(relay.FOLLOW_S, seed=3)
        self.step(relay.CHECK_S)  # the 2nd miss: asked, and switched to its answer at once
        self.assertIsNone(self.tracker.playing)
        self.assertEqual(self.problems, ["Not on YouTube | Artist - Other isn't on YouTube Music or YouTube"])

    def test_follows_the_song_as_it_plays(self):
        self.hear(10, 9)
        self.step(0)
        self.hear(19, 4)
        self.step(relay.CHECK_S)
        self.assertEqual(self.tracker.playing.offset, 10 * RATE)
        self.assertEqual(self.tracker.misses, 0)

    def test_the_songs_speed_is_learned_from_where_it_is_found(self):
        for t in (0, 4):  # (two places, 4 s apart: too few to tell)
            self.tracker._follow_speed(t * RATE, t * RATE * (1 + 2e-4) + 50)
        self.assertEqual(self.tracker.rate, 0.0)
        for t in (8, 12):
            self.tracker._follow_speed(t * RATE, t * RATE * (1 + 2e-4) + 50)
        self.assertAlmostEqual(self.tracker.rate, 2e-4, delta=1e-6)
        self.tracker.places = []
        for t in (0, 4, 8, 12):  # (never more than the streamer's clocks can be off)
            self.tracker._follow_speed(t * RATE, t * RATE * 1.01)
        self.assertEqual(self.tracker.rate, relay.follow.MAX_RATE)

    def test_the_place_expected_runs_at_the_songs_speed(self):
        self.hear(10, 9)
        self.step(0)
        playing = self.tracker.playing
        self.tracker.rate = 1e-3  # 300 samples on over the next 6 s: past WAVER if it weren't expected
        self.assertEqual(round(playing.at(playing.anchor + 6 * RATE, self.tracker.rate)),
                         round(playing.at(playing.anchor + 6 * RATE)) + 288)
        self.assertEqual(self.tracker.playing.rate, 0.0)  # (its own speed: what it was found with)

    def test_a_copy_that_takes_nothing_out_is_changed(self):
        self.hear(10, 9)
        self.step(0)
        self.assertEqual(self.tracker.playing.video_id, "right")
        for second in range(relay.POOR_S + relay.CHECK_S + 1):  # the tab: hardly anything turned down, each second
            self.now += 1
            self.tracker.removal(0.5, 0)
        self.hear(19, relay.FOLLOW_S)
        self.tracker.next_at = self.now
        self.tracker.look()
        self.assertIsNone(self.tracker.playing)
        self.assertEqual(self.tracker.poor, {("k", "right")})
        self.assertTrue(self.problems[-1].startswith("Song not removed | YouTube's copy of Artist - Song doesn't "
                                                     "match the version playing, trying another"))
        self.assertEqual(self.tracker.retry[0], self.recognized)  # the other copies next, without asking Shazam
        self.assertEqual(list(self.tracker._copies(self.recognized)), ["wrong"])

    def test_a_copy_whose_cancellers_hear_none_of_the_song_is_changed_at_once(self):
        self.hear(10, 9)
        self.step(0)
        for second in range(relay.LOST_S):  # (found in step now and then by chance: no matter)
            self.now += 1
            self.tracker.removal(0.0, 1, [0.0, 0.01])
        self.hear(19, relay.FOLLOW_S)
        self.tracker.next_at = self.now
        self.tracker.look()
        self.assertIsNone(self.tracker.playing)
        self.assertEqual(self.tracker.poor, {("k", "right")})
        self.assertTrue(self.problems[-1].startswith("Song not removed | YouTube's copy of Artist - Song lost the song"))

    def test_a_copy_one_ear_hears_or_that_hears_it_again_stays(self):
        self.hear(10, 9)
        self.step(0)
        for heard in ([0.0, 0.0], [0.0, 0.0], [0.9, 0.0], [0.0, 0.0], [0.0, 0.0], None):
            self.now += 1
            self.tracker.removal(0.0, 0, heard)
        self.hear(19, relay.FOLLOW_S)
        self.tracker.next_at = self.now
        self.tracker.look()
        self.assertEqual(self.tracker.playing.video_id, "right")

    def test_a_copy_that_takes_the_song_out_stays(self):
        self.hear(10, 9)
        self.step(0)
        for second in range(relay.POOR_S + relay.CHECK_S + 1):
            self.now += 1
            self.tracker.removal(0.5 if second % 5 else 12.0, 0)  # (a voice over it most of the time)
        self.hear(19, relay.FOLLOW_S)
        self.tracker.next_at = self.now
        self.tracker.look()
        self.assertEqual(self.tracker.playing.video_id, "right")
        self.assertEqual(self.tracker.poor, set())

    def test_a_song_quiet_under_talking_keeps_its_copy_while_it_is_found_in_step(self):
        self.hear(10, 9)
        self.step(0)
        for second in range(relay.POOR_S + relay.CHECK_S + 1):  # hardly any of the whole sound comes out...
            self.now += 1
            self.tracker.removal(0.3, 2 if second == 9 else 0)  # ...but the song was found in step with its copy
        self.hear(19, relay.FOLLOW_S)
        self.tracker.next_at = self.now
        self.tracker.look()
        self.assertEqual(self.tracker.playing.video_id, "right")
        self.assertEqual(self.tracker.poor, set())

    def test_a_copy_is_never_judged_without_word_of_its_step(self):
        self.hear(10, 9)
        self.step(0)
        for second in range(relay.POOR_S + relay.CHECK_S + 1):
            self.now += 1
            self.tracker.removal(0.3)  # (not told whether it was found in step)
        self.hear(19, relay.FOLLOW_S)
        self.tracker.next_at = self.now
        self.tracker.look()
        self.assertEqual(self.tracker.poor, set())

    def test_every_copy_tried_and_none_took_it_out_is_said(self):
        self.tracker.poor = {("k", "right"), ("k", "wrong")}
        self.hear(10, 9)
        self.step(0)
        self.assertIsNone(self.tracker.playing)
        self.assertEqual(self.problems[-1], "Song not removed | YouTube's copies of Artist - Song don't match the "
                                            "version playing")

    def test_asks_shazam_only_when_the_song_isnt_anywhere_in_its_copy(self):
        asked = []
        recognize = self.tracker.recognize
        self.tracker.recognize = lambda sound: (asked.append(1), recognize(sound))[1]
        self.hear(10, 9)
        self.step(0)
        self.hear(12, relay.FOLLOW_S + 1)  # started again a bit back: found in the copy, no request
        self.step(relay.CHECK_S)
        self.assertEqual(len(asked), 1)  # only the first, which named the song
        self.assertIsNotNone(self.tracker.playing)
        self.recognized = None
        for i in range(relay.LOST - 1):  # gone from the copy altogether: Shazam a couple of times at most
            self.other_sound(relay.FOLLOW_S, seed=i)
            self.step(relay.CHECK_S)
        # a couple of requests at most (fewer when the budget holds one back), never one per check
        self.assertIn(len(asked), range(2, 2 + len(relay.SHAZAM_ON_MISSES)))

    def test_lost_says_so_and_stays_so_after_shazam_names_the_same_song(self):
        steps = []
        self.hear(10, 9)
        self.step(0)
        self.tracker.on_step = steps.append
        self.recognized = None  # Shazam hears nothing it knows over the talking
        for i in range(max(relay.SHAZAM_ON_MISSES)):
            self.other_sound(relay.FOLLOW_S, seed=i)
            self.step(relay.CHECK_S)
        self.assertIn("Asking Shazam", steps)
        self.assertEqual(steps[-1], "Lost sync, searching")  # not left saying it's asking Shazam

    def test_a_copy_kept_from_before_isnt_downloaded(self):
        steps = []
        self.tracker.on_step = steps.append
        self.library.path = lambda video_id: f"{video_id}.webm"  # both copies are on disk already
        self.hear(10, 9)
        self.step(0)
        self.assertNotIn("Downloading", steps)
        self.assertIn("Decoding", steps)

    def test_after_shazam_fails_the_step_is_listening_again(self):
        steps = []
        self.tracker.on_step = steps.append
        self.recognized = songs.RateLimited("Shazam is getting too many requests")
        self.hear(10, 9)
        self.step(0)
        self.assertEqual(steps, ["Asking Shazam", "Listening in"])  # the problem is shown, and nothing pretends to ask

    def test_known_songs_are_checked_out_loud_then_back_to_listening(self):
        steps = []
        self.tracker.on_step = steps.append
        self.recognized = None
        self.library.before = [(self.recognized, "right", "nowhere")]  # (an unreadable print: passed over)
        self.hear(10, 9)
        self.step(0)
        self.assertEqual(steps, ["Checking known songs", "Asking Shazam", "Listening in"])
        self.hear(19, 8)
        self.step(relay.KNOWN_S)  # between asks the songs heard before are still looked for, locally
        self.assertEqual(steps[-2:], ["Checking known songs", "Listening in"])
        # (counted down to the next clip, never a rest)
        self.assertEqual(self.untils, [("step", relay.listen_wait() - 5), ("step", relay.listen_wait() - 5 - relay.KNOWN_S)])

    def test_a_sound_effect_kept_among_the_songs_heard_before_is_not_taken_out_again(self):
        effect = Song("fx", "Crowd Applause", "Sound FX")
        self.hear(10, 9)
        self.library.before = [(effect, "right", "nowhere")]
        with mock.patch.object(relay.align, "known", return_value=(0, 40.0)):
            self.assertIsNone(self.tracker._known())
        self.library.before = [(self.recognized, "right", "nowhere")]
        with mock.patch.object(relay.align, "known", return_value=(0, 40.0)):
            self.assertEqual(self.tracker._known(), self.recognized)

    def test_follows_the_song_when_it_jumps(self):
        # the streamer skipped ahead, or their version of the song is arranged differently from the copy
        self.hear(10, 9)
        self.step(0)
        self.hear(30, relay.MATCH_S + 1)  # stream from 9 s on is the song from 30 s on
        self.step(relay.CHECK_S)
        self.assertEqual(self.tracker.playing.offset, 21 * RATE)
        self.assertEqual(self.tracker.misses, 0)

    def test_asks_whats_next_as_soon_as_the_song_is_over(self):
        self.hear(30, 9)  # the last 10 s of the 40 s song
        self.step(0)
        self.recognized = Song("next", "Next", "Artist")
        self.library.ids = []
        self.hear(39, 1)
        self.heard.add(np.zeros(10 * RATE, np.float32))  # well past its end
        self.step(relay.CHECK_S)
        self.assertIsNone(self.tracker.playing)
        self.assertEqual(self.states, [status.FILTERING, status.LISTENING])
        self.assertEqual(self.problems, ["Not on YouTube | Artist - Next isn't on YouTube Music or YouTube"])  # looked up at once

    def test_a_song_without_a_matching_copy_is_given_up_on_the_second_time(self):
        asked = []
        recognize = self.tracker.recognize
        self.tracker.recognize = lambda sound: (asked.append(1), recognize(sound))[1]
        self.library.ids = ["wrong"]
        self.hear(10, 9)
        self.step(0)  # once could be talking over it: tried again, without asking Shazam
        self.assertEqual(self.problems, ["No match yet | YouTube's copy of Artist - Song doesn't line up with the "
                                         "stream yet, trying again"])
        self.assertEqual(self.untils[-1], ("step", relay.LISTEN_S))  # "Retrying", counted down
        self.step(relay.LISTEN_S)
        self.assertEqual((len(asked), self.library.asked), (1, 2))
        said = "Only other versions | YouTube has only other versions of Artist - Song than the one playing"
        self.assertEqual(self.problems[-1], said)
        self.step(relay.UNUSABLE_S)  # still that song: not looked for again
        self.assertIsNone(self.tracker.playing)
        self.assertEqual(self.library.asked, 2)
        self.assertEqual(self.problems[-1], said)

    def test_a_failed_download_is_tried_again_without_asking_shazam(self):
        asked = []
        recognize = self.tracker.recognize
        self.tracker.recognize = lambda sound: (asked.append(1), recognize(sound))[1]
        fetch = self.library.fetch

        def offline(video_id):
            raise songs.Problem("no connection")
        self.library.fetch = offline
        self.hear(10, 9)
        self.step(0)
        self.library.fetch = fetch
        self.step(relay.LISTEN_S)
        self.assertIsNotNone(self.tracker.playing)
        self.assertEqual(len(asked), 1)

    def test_a_song_youtube_music_hasnt_got_is_said(self):
        self.library.ids = []
        self.hear(10, 9)
        self.step(0)
        self.assertEqual(self.problems, ["Not on YouTube | Artist - Song isn't on YouTube Music or YouTube"])

    def test_shazam_unreachable_is_said(self):
        self.recognized = songs.Problem("Shazam couldn't be asked what's playing: offline")
        self.hear(10, 9)
        self.step(0)
        self.assertEqual(self.problems, ["Music filter problem | Shazam couldn't be asked what's playing: offline"])

    def test_a_problem_clears_once_it_works_again(self):
        self.recognized = songs.Problem("Shazam couldn't be asked what's playing: offline")
        self.hear(10, 9)
        self.step(0)
        self.recognized = None  # Shazam answers again (nothing it knows playing)
        self.step(relay.listen_wait())  # (asked again on its usual beat)
        self.assertEqual(self.problems, ["Music filter problem | Shazam couldn't be asked what's playing: offline", None])

    def test_following_the_song_is_all_well(self):
        self.hear(10, 9)
        self.step(0)
        self.hear(19, 4)
        self.step(relay.CHECK_S)
        self.assertEqual(self.problems, [None])

    def test_waits_longer_each_time_shazam_is_limiting(self):
        self.recognized = songs.RateLimited("Shazam is getting too many requests from this connection")
        self.hear(10, 9)
        waits = []
        for _ in range(5):
            self.now = max(self.tracker.next_at, self.tracker.shazam_after)
            self.tracker.look()
            waits.append(self.tracker.shazam_after - self.now)
        self.assertEqual(waits, [60, 120, 240, 240, 240])
        self.assertEqual(self.problems[0], "Shazam rate limit | Shazam is getting too many requests from this "
                                           "connection, asking again in 60 s")
        self.assertEqual(self.untils[0], ("problem", 60))
        self.recognized = None  # it answers again: back to the usual pace
        self.now = max(self.tracker.next_at, self.tracker.shazam_after)
        self.tracker.look()
        self.assertEqual(self.tracker.limited, 0)

    def test_a_refusal_holds_back_only_shazam(self):
        self.hear(10, 9)
        self.step(0)  # taken out
        self.tracker.shazam_after = self.now + 200  # Shazam refused a moment ago
        self.problems.clear()
        self.hear(19, 4)
        self.step(relay.CHECK_S)  # the song is still followed meanwhile
        self.assertEqual(self.tracker.misses, 0)
        self.assertEqual(self.problems, [])  # and the refusal isn't cleared by it

    def test_a_little_waver_isnt_followed(self):
        self.hear(10, 9)
        self.step(0)
        offset = self.tracker.playing.offset
        self.tracker.playing.offset += 100  # thought a hair off: found where it really is, within the waver
        self.hear(19, 4)
        self.step(relay.CHECK_S)
        self.assertEqual(self.tracker.playing.offset, offset + 100)

    def test_a_song_without_a_copy_isnt_asked_about_so_often(self):
        self.library.ids = []
        self.hear(10, 9)
        self.step(0)
        self.assertEqual(self.tracker.ask_at - self.now, relay.UNUSABLE_S)
        self.assertLessEqual(self.tracker.next_at - self.now, relay.KNOWN_S)  # songs heard before still looked for
        self.now = self.tracker.ask_at
        self.tracker.look()  # the same song still playing
        self.assertEqual(self.tracker.ask_at - self.now, relay.UNUSABLE_S)

    def test_never_more_requests_than_the_budget(self):
        asked = []
        recognize = self.tracker.recognize
        self.tracker.recognize = lambda sound: (asked.append(self.now), recognize(sound))[1]
        self.recognized = None
        self.hear(0, 9)
        for _ in range(60):  # ten minutes of nothing Shazam knows, looked at every 10 s
            self.step(10)
        for i in range(len(asked)):
            later = [t for t in asked[i:] if t < asked[i] + 60]
            self.assertLessEqual(len(later), relay.BUDGET + 60 / relay.BUDGET_EVERY_S)  # within any minute

    def test_an_unexpected_error_is_said(self):
        self.recognized = KeyError("track")
        self.hear(10, 9)
        self.step(0)
        self.assertEqual(self.problems, ["Music filter error | The music filter ran into an error: KeyError: 'track'"])
        self.assertIsNone(self.tracker.playing)

    def test_a_copy_too_long_is_skipped_for_the_next(self):
        fetch = self.library.fetch

        def long_wrong(video_id):
            if video_id == "wrong":
                raise songs.TooLong("YouTube's copy wrong is 602 min long, longer than 15 min")
            return fetch(video_id)
        self.library.fetch = long_wrong
        self.hear(10, 9)
        self.step(0)
        self.assertIsNotNone(self.tracker.playing)
        self.assertEqual(self.tracker.playing.video_id, "right")
        self.assertEqual(self.problems, [])

    def test_only_long_copies_leave_the_song_unremoved_without_retrying(self):
        fetched = []

        def too_long(video_id):
            fetched.append(video_id)
            raise songs.TooLong(f"YouTube's copy {video_id} is 602 min long, longer than 15 min")
        self.library.fetch = too_long
        self.hear(10, 9)
        self.step(0)
        self.assertIsNone(self.tracker.playing)
        self.assertIn("k", self.tracker.unusable)
        self.assertEqual(self.problems, ["Only long videos | YouTube has Artist - Song only in videos longer than "
                                         "15 min: YouTube's copy right is 602 min long, longer than 15 min"])
        tried = len(fetched)
        self.step(relay.LISTEN_S)  # the same song still playing: no copy fetched again
        self.assertEqual(len(fetched), tried)

    def test_a_song_found_only_in_long_videos_says_so(self):
        # (YouTube Music had nothing; YouTube's results were all long: put last by the search, refused at download)
        self.library.ids = ["ten-hours"]

        def refuse(video_id):
            raise songs.TooLong(f"YouTube's copy {video_id} is 602 min long, longer than 15 min")
        self.library.fetch = refuse
        self.hear(10, 9)
        self.step(0)
        self.assertTrue(self.problems[-1].startswith("Only long videos | "), self.problems)

    def test_a_copy_that_cant_be_had_is_tried_again_later(self):
        def offline(video_id):
            raise songs.Problem("no connection")
        self.library.fetch = offline
        self.hear(10, 9)
        self.step(0)
        self.assertNotIn("k", self.tracker.unusable)
        self.assertEqual(self.problems, ["Music filter problem | Couldn't get Artist - Song from YouTube: no connection"])
        self.library.fetch = lambda video_id: video_id
        self.step(relay.LISTEN_S)
        self.assertIsNotNone(self.tracker.playing)

    def test_a_song_heard_before_is_taken_out_without_asking_shazam(self):
        import tempfile
        from mor_helper.musicfilter import align
        asked = []
        recognize = self.tracker.recognize
        self.tracker.recognize = lambda sound: (asked.append(1), recognize(sound))[1]
        self.hear(10, 9)
        self.step(0)  # the first time: Shazam names it, its copy is kept with a print
        self.assertIn("right", self.library.prints)
        self.tracker._set(None)
        with tempfile.TemporaryDirectory() as folder:
            path = f"{folder}/right.print.npy"
            np.save(path, self.library.prints["right"].astype(np.float16))
            self.library.before = [(self.recognized, "right", path)]
            self.library.ids = ["right"]
            self.hear(20, 9)
            self.step(relay.KNOWN_S)  # the next time: told by its print
        self.assertIsNotNone(self.tracker.playing)
        self.assertEqual(self.tracker.playing.song, self.recognized)
        self.assertEqual(len(asked), 1)

    def test_a_song_heard_before_is_told_from_the_first_five_seconds(self):
        import tempfile
        self.hear(10, 9)
        self.step(0)  # the first time: Shazam names it, its copy is kept with a print
        asked = []
        heard = relay.Heard()  # a stream starting afresh: only ASK_S seconds of it so far
        tracker = relay.Tracker(heard, self.library, self.states.append, self.problems.append,
                                recognize=lambda sound: asked.append(1), load=self.tracker.load,
                                clock=lambda: self.now)
        with tempfile.TemporaryDirectory() as folder:
            path = f"{folder}/right.print.npy"
            np.save(path, self.library.prints["right"].astype(np.float16))
            self.library.before = [(self.recognized, "right", path)]
            self.library.ids = ["right"]
            part = self.song[:, 20 * RATE:(20 + relay.ASK_S) * RATE].mean(0) / 32768
            heard.add(part.astype(np.float32))
            tracker.look()
        self.assertEqual(asked, [])  # no request spent: its print told it
        self.assertIsNotNone(tracker.playing)
        self.assertEqual(tracker.playing.song, self.recognized)

    def test_with_no_music_shazam_is_asked_every_twenty_seconds_without_resting_and_keeps_one_spare(self):
        asked = []
        recognize = self.tracker.recognize
        self.tracker.recognize = lambda sound: (asked.append(self.now), recognize(sound))[1]
        self.recognized = None
        self.hear(0, 9)
        steps = []
        self.tracker.on_step = steps.append
        for _ in range(150):  # with the local looks in between
            self.now = self.tracker.next_at
            self.tracker.look()
            self.assertGreaterEqual(self.tracker.budget.left, 1 - 1e-6)  # one request always spare
        gaps = [round(b - a, 6) for a, b in zip(asked, asked[1:])]
        self.assertGreater(len(gaps), 30)  # ten minutes and more of it
        self.assertEqual(set(gaps), {relay.BUDGET_EVERY_S})  # the budget's own rate, on and on
        self.assertEqual(relay.listen_wait(), relay.BUDGET_EVERY_S)
        self.assertNotIn("Resting", steps)
        self.assertEqual({which for which, _ in self.untils}, {relay.status.STEP})  # the countdowns to each clip
        self.assertTrue(all(seconds <= relay.BUDGET_EVERY_S for _, seconds in self.untils))

    def test_a_retry_while_listening_asks_shazam_at_once_with_the_spare_request(self):
        asked = []
        self.tracker.recognize = lambda sound: asked.append(self.now)
        self.hear(0, 9)
        for _ in range(5):  # a minute and a half of listening, nothing found
            self.step(relay.listen_wait())
        before = len(asked)
        self.step(3)  # in the wait for the next clip
        self.assertEqual(len(asked), before)
        self.tracker.retry_soon()
        self.step(0)
        self.assertEqual(asked[before:], [self.now])  # asked at once: the spare request
        self.assertEqual(self.problems[-1], None)  # no "Shazam busy"
        self.assertEqual(self.tracker.ask_at, self.now + relay.listen_wait())  # the beat goes on from there

    def test_a_clip_due_while_shazam_is_busy_waits_and_says_listening(self):
        asked, steps = [], []
        self.tracker.recognize = lambda sound: asked.append(self.now)
        self.tracker.on_step = steps.append
        self.hear(0, 9)
        self.step(0)
        self.step(relay.listen_wait() - 1)
        self.tracker.budget.left = 0.0  # the spare and what had refilled were spent (a retry, a song lost)
        self.step(1)  # its clip is due, and Shazam can't be asked for a while yet
        self.assertEqual(len(asked), 1)
        self.assertEqual(steps[-1], "Listening in")  # counting down to when it can be
        self.assertEqual(self.untils[-1][0], relay.status.STEP)
        self.assertEqual(self.problems[-1], None)
        self.step(relay.BUDGET_EVERY_S)
        self.assertEqual(len(asked), 1)  # one request is back, but it's the spare: a routine clip leaves it
        self.step(relay.BUDGET_EVERY_S)
        self.assertEqual(len(asked), 2)  # asked once a request is left after it

    def test_after_a_retry_listening_waits_until_the_spare_request_is_back(self):
        asked = []
        self.tracker.recognize = lambda sound: asked.append(self.now)
        self.hear(0, 9)
        self.step(0)
        self.tracker.retry_soon()
        self.step(2)  # the retry: asked at once, with the spare
        while self.now < 80:
            self.now = min(self.tracker.next_at, 80)
            self.tracker.look()
        self.assertEqual([round(t, 6) for t in asked], [0, 2, 40, 60, 80])  # (not 22: that would leave none spare)
        self.assertGreaterEqual(self.tracker.budget.left, 1 - 1e-6)  # the spare is back, and stays
        asked.clear()
        self.tracker.retry_soon()
        self.step(1)
        self.assertEqual(asked, [81])  # so a second retry is answered at once too
        self.assertEqual(self.problems[-1], None)

    def asks_with_the_spare_spent(self):
        """When Shazam is asked over 80 s, the spare request having gone right after the first ask."""
        asked = []
        recognize = self.tracker.recognize
        self.tracker.recognize = lambda sound: (asked.append(self.now), recognize(sound))[1]
        self.hear(10, 9)
        self.step(0)
        self.tracker.budget.left = 0.0
        while self.now < 80:
            self.now = min(self.tracker.next_at, 80)
            self.tracker.look()
        return [round(t, 6) for t in asked]

    def test_asking_again_about_a_song_without_a_copy_leaves_the_spare_request(self):
        self.library.ids = []
        self.assertEqual(self.asks_with_the_spare_spent(), [0, 40, 60, 80])  # (not 20: that would leave none spare)
        self.assertIsNone(self.tracker.playing)
        self.assertGreaterEqual(self.tracker.budget.left, 1 - 1e-6)

    def test_asking_again_while_youtube_cant_be_reached_leaves_the_spare_request(self):
        def offline(song):
            raise songs.Problem("YouTube couldn't be reached: offline")
        self.library.candidates = offline
        self.assertEqual(self.asks_with_the_spare_spent(), [0, 40, 60, 80])
        self.assertGreaterEqual(self.tracker.budget.left, 1 - 1e-6)

    def slow_looks(self, took):
        """Looking through the songs heard before takes a while, not the same each time: when the looks began."""
        looks, took = [], iter(took)

        def known():
            looks.append(self.now)
            self.now += next(took)
        self.tracker._known = known
        return looks

    def test_clips_go_out_on_time_whatever_the_looks_through_known_songs_take(self):
        import itertools
        looks = self.slow_looks(itertools.cycle([3.0, 2.0, 2.4, 2.0, 2.5, 3.0]))
        asked = []
        self.tracker.recognize = lambda sound: asked.append(self.now)
        self.hear(0, 9)
        while self.now < 200:
            self.now = max(self.now, self.tracker.next_at)
            self.tracker.look()
            self.assertGreaterEqual(self.tracker.budget.left, 1 - 1e-6)  # one request always spare
        gaps = [round(b - a, 6) for a, b in zip(asked, asked[1:])]
        self.assertEqual(asked[0], 3.0)  # the first: once its look is done
        self.assertEqual(gaps, [relay.BUDGET_EVERY_S] * len(gaps))  # the look for a clip starts ahead of it
        self.assertGreaterEqual(len(gaps), 9)
        between = [round(b - a, 6) for a, b in zip(looks, looks[1:])]
        # the songs heard before are looked for as often as ever (a look's start moves with how long the last took)
        self.assertLessEqual(max(between), relay.KNOWN_S + 2)
        self.assertLessEqual(len(looks), 2 * len(asked) + 1)  # and no more often: twice a clip
        self.assertGreaterEqual(min(between), relay.KNOWN_S / 2)  # nor, with these, one right after another

    def test_a_look_that_takes_longer_than_expected_has_its_clip_late_by_the_difference_only(self):
        self.slow_looks([1.0, 1.0, 3.0, 3.0, 3.0, 3.0])
        asked = []
        self.tracker.recognize = lambda sound: asked.append(round(self.now, 6))
        self.hear(0, 9)
        while self.now < 50:
            self.now = max(self.now, self.tracker.next_at)
            self.tracker.look()
        # the second clip's look began 1.25 s ahead and took 3 s; the third's began early enough again
        self.assertEqual(asked, [1.0, 22.75, 42.75])

    def other_tab(self):
        """Another tab's tracker and what it asked when, on the same budget, hearing no music."""
        asked = []
        heard = relay.Heard()
        heard.add(np.zeros(9 * RATE, np.float32))
        tracker = relay.Tracker(heard, FakeLibrary([]), lambda state: None, lambda problem: None,
                                recognize=lambda sound: asked.append(round(self.now, 6)), clock=lambda: self.now)
        tracker.budget = self.tracker.budget
        return tracker, asked

    def test_two_tabs_take_turns_and_leave_the_spare_request(self):
        mine = []
        self.tracker.recognize = lambda sound: mine.append(round(self.now, 6))
        self.hear(0, 9)
        other, theirs = self.other_tab()
        while self.now < 300:
            self.now = max(self.now, min(self.tracker.next_at, other.next_at))
            for tracker in (self.tracker, other):
                if self.now >= tracker.next_at:
                    tracker.look()
            if self.now >= 40:
                self.assertGreaterEqual(self.tracker.budget.left, 1 - 1e-6)
        # the first tab's first clip at once (the budget is full), the second's in its turn 20 s on (2026-12-07: not
        # at once, which spent the spare request on every channel opened), then a clip each 20 s, in turn
        self.assertEqual(mine[:4], [0, 40, 80, 120])
        self.assertEqual(theirs[:4], [20, 60, 100, 140])
        for asked in (mine, theirs):
            self.assertEqual({round(b - a) for a, b in zip(asked[1:], asked[2:])}, {2 * relay.BUDGET_EVERY_S})

    def test_a_tab_that_found_its_song_or_closed_gives_its_turn_up(self):
        mine = []
        self.tracker.recognize = lambda sound: mine.append(round(self.now, 6))
        self.hear(0, 9)
        other, theirs = self.other_tab()
        self.tracker.look()
        other.look()
        budget = self.tracker.budget
        # a second tab's (or channel's) first clip waits its turn too, as any routine one (user's choice, 2026-12-07)
        self.assertEqual(list(budget.turns), [other])
        self.step(relay.BUDGET_EVERY_S)  # mine is due, behind the other
        self.assertEqual(list(budget.turns), [other, self.tracker])
        other.look()  # the other's turn: it asks, and leaves the line
        self.assertEqual(list(budget.turns), [self.tracker])
        self.tracker._set(None)  # (as when a song heard before is found and taken out, then over)
        self.assertEqual(list(budget.turns), [])
        self.tracker.look()  # the first clip after a song needs one request, then in line again
        self.step(relay.BUDGET_EVERY_S)
        other.next_at = self.now
        other.look()
        self.assertEqual(list(budget.turns), [self.tracker, other])
        other.shazam_after = self.now + 60  # Shazam refuses the other: it isn't waited for
        other.next_at = self.now
        other.look()
        self.assertEqual(list(budget.turns), [self.tracker])
        self.tracker.stopped = True  # this tab's filter ends, a look still under way
        self.tracker.next_at = self.now
        self.tracker.look()
        self.assertEqual(list(budget.turns), [])
        budget.turns["gone"] = self.now  # one never heard from again, whatever kept it
        self.now += relay.TURN_KEPT_S + 1
        self.assertEqual(budget.wait(2, who=other), 0.0)
        self.assertEqual(list(budget.turns), [other])

    def test_the_clip_is_the_latest_sound_though_the_look_before_it_took_a_while(self):
        sent = []
        self.tracker.recognize = lambda sound: sent.append(sound.copy())

        def known():  # three more seconds of the stream come in meanwhile
            self.now += 3.0
            self.heard.add(np.full(3 * RATE, 0.5, np.float32))
        self.tracker._known = known
        self.heard.add(np.zeros(9 * RATE, np.float32))
        self.tracker.look()
        self.assertEqual(len(sent[0]), relay.ASK_S * RATE)
        self.assertTrue((sent[0][-3 * RATE:] == 0.5).all())  # what came in during the look is in it
        self.assertEqual(self.tracker.asked_from, (9 + 3 - relay.ASK_S) * RATE)

    def test_a_retry_before_enough_is_heard_spends_no_request(self):
        self.heard.add(np.zeros(2 * RATE, np.float32))
        self.tracker.retry_soon()
        self.tracker.look()
        self.assertEqual(self.tracker.budget.left, relay.BUDGET)
        self.assertEqual(self.problems, [])

    def test_a_song_tried_enough_gets_its_tries_back_once_something_else_was_heard(self):
        def offline(video_id):
            raise songs.Problem("no connection")
        self.library.fetch = offline
        self.library.ids = ["right"]
        self.hear(10, 9)
        while self.now < 20:
            self.now = max(self.now, min(self.tracker.next_at, 20))
            self.tracker.look()
        self.assertEqual(self.tracker.retry, (self.recognized, 0))  # tried enough, and Shazam named it again
        song, self.recognized = self.recognized, None
        self.step(relay.BUDGET_EVERY_S)  # no song now
        self.assertIsNone(self.tracker.retry)
        self.recognized = song
        self.step(relay.BUDGET_EVERY_S)  # it's back: tried afresh
        self.assertEqual(self.tracker.retry, (song, relay.RETRIES))

    def test_a_download_that_keeps_failing_has_shazam_asked_again_so_another_song_is_noticed(self):
        asked = []
        recognize = self.tracker.recognize
        self.tracker.recognize = lambda sound: (asked.append(round(self.now, 6)), recognize(sound))[1]
        tried = []

        def offline(video_id):
            tried.append(round(self.now, 6))
            raise songs.Problem("no connection")
        self.library.fetch = offline
        self.library.ids = ["right"]
        steps = []
        self.tracker.on_step = steps.append
        self.hear(10, 9)
        while self.now < 60:
            self.now = max(self.now, min(self.tracker.next_at, 60))
            self.tracker.look()
        # tried at once and twice more without Shazam, then only when Shazam, asked at its usual time, names it again
        self.assertEqual(tried, [0, 6, 12, 20, 40, 60])
        self.assertEqual(asked, [0, 20, 40, 60])
        self.assertEqual(steps[-1], "Listening in")  # not "Retrying" on and on: counting down to Shazam's next ask
        self.assertGreaterEqual(self.tracker.budget.left, 1 - 1e-6)  # those asks leave the spare
        self.recognized = Song("next", "Next", "Artist")  # another song starts
        self.library.ids = []
        self.step(relay.BUDGET_EVERY_S)
        self.assertEqual(self.problems[-1], "Not on YouTube | Artist - Next isn't on YouTube Music or YouTube")

    def test_known_songs_are_looked_for_every_ten_seconds_while_shazam_cant_be_asked(self):
        looks = []

        def known():  # (a look takes a while)
            looks.append(self.now)
            self.now += 2.0
        self.tracker._known = known
        self.tracker.recognize = lambda sound: None
        self.hear(0, 9)
        self.tracker.shazam_after = 120.0  # Shazam refused: not asked for two minutes
        while self.now < 60:
            self.now = max(self.now + 0.2, self.tracker.next_at)
            self.tracker.look()
        self.assertEqual([round(b - a) for a, b in zip(looks, looks[1:])], [relay.KNOWN_S] * (len(looks) - 1))
        self.assertGreaterEqual(len(looks), 6)

    def test_finding_a_copy_takes_back_what_was_told_of_the_song_before(self):
        self.library.ids = []
        self.hear(10, 9)
        self.step(0)
        self.assertEqual(self.problems[-1], "Not on YouTube | Artist - Song isn't on YouTube Music or YouTube")
        self.recognized = Song("next", "Next", "Artist")
        self.library.ids = ["right"]
        steps = []
        self.tracker.on_step = lambda text: steps.append((text, self.problems[-1]))
        self.step(relay.UNUSABLE_S)
        self.assertIn(("Finding a copy", None), steps)  # the retry buttons wait through these steps, by the step alone

    def test_a_retry_pressed_while_the_copy_is_fetched_doesnt_throw_it_away(self):
        asked = []
        recognize = self.tracker.recognize
        self.tracker.recognize = lambda sound: (asked.append(1), recognize(sound))[1]
        fetch = self.library.fetch

        def pressed(video_id):
            self.tracker.retry_soon()  # (from the status server's thread, mid-download)
            return fetch(video_id)
        self.library.fetch = pressed
        self.hear(10, 9)
        self.step(0)
        playing = self.tracker.playing
        self.assertIsNotNone(playing)
        self.step(1)
        self.assertIs(self.tracker.playing, playing)  # the copy that lined up is kept
        self.assertEqual((len(asked), self.tracker.round, self.tracker.avoid), (1, 0, None))

    def test_a_song_ending_after_a_retry_is_asked_about_at_once(self):
        self.hear(10, 9)
        self.step(0)  # taken out
        self.tracker.budget.left = 1.0  # one request there, no more
        asked = []
        self.tracker.recognize = lambda sound: asked.append(self.now)
        self.tracker.routine = True  # (never so while a song is taken out: its end must not wait for two anyway)
        self.tracker._set(None)  # the song is over
        self.tracker.look()
        self.assertEqual(asked, [self.now])  # no wait for a second request: this isn't a routine clip


class BudgetWaitTests(unittest.TestCase):
    def test_taking_says_whether_there_was_one(self):
        budget = relay.Budget(lambda: 0.0)
        self.assertEqual([budget.take(), budget.take(), budget.take()], [True, True, False])
        self.assertEqual(budget.left, 0.0)  # never under nothing
        budget.left = 1.0
        self.assertFalse(budget.take(need=2))  # a routine clip: only when one is left after it
        self.assertTrue(budget.take(need=1))

    def test_routine_clips_take_turns_in_the_order_they_came(self):
        now = [0.0]
        budget = relay.Budget(lambda: now[0])
        self.assertEqual(budget.wait(2, who="a"), 0.0)
        self.assertEqual(budget.wait(2, who="b"), relay.BUDGET_EVERY_S)  # behind a: after a's, one more refill
        self.assertFalse(budget.take(2, who="b"))  # not its turn, though two are there
        self.assertTrue(budget.take(2, who="a"))
        self.assertEqual(budget.wait(2, who="b"), relay.BUDGET_EVERY_S)  # first now, waiting for the second request
        self.assertEqual(budget.wait(2, who="a"), 2 * relay.BUDGET_EVERY_S)  # a again: behind b this time
        self.assertEqual(budget.wait(1), 0.0)  # what isn't routine (a song's end, a retry) doesn't queue
        now[0] = 20.0
        self.assertTrue(budget.take(2, who="b"))
        self.assertEqual(list(budget.turns), ["a"])

    def test_one_that_left_or_went_quiet_isnt_waited_for(self):
        now = [0.0]
        budget = relay.Budget(lambda: now[0])
        budget.wait(2, who="a")
        budget.wait(2, who="b")
        budget.wait(2, who="c")
        budget.leave("a")
        self.assertEqual(list(budget.turns), ["b", "c"])
        now[0] = relay.TURN_KEPT_S + 1  # b wasn't heard from since
        self.assertEqual(budget.wait(2, who="c"), 0.0)
        self.assertEqual(list(budget.turns), ["c"])
        self.assertFalse(budget.take(2, who="d"))  # (never asked for its turn)

    def test_threads_never_take_more_than_there_is(self):
        import threading
        budget = relay.Budget(lambda: 0.0, size=5)
        took, start = [], threading.Event()

        def grab():
            start.wait(5)
            for _ in range(200):
                if budget.take():
                    took.append(1)
        threads = [threading.Thread(target=grab) for _ in range(8)]
        for thread in threads:
            thread.start()
        start.set()
        for thread in threads:
            thread.join(10)
        self.assertEqual((len(took), budget.left), (5, 0.0))

    def test_the_wait_for_one_request_and_for_two(self):
        now = [0.0]
        budget = relay.Budget(lambda: now[0])
        self.assertEqual((budget.wait(), budget.wait(2)), (0.0, 0.0))
        budget.take()
        self.assertEqual(budget.wait(), 0.0)
        self.assertEqual(budget.wait(2), relay.BUDGET_EVERY_S)  # one is there: the second in a refill's time
        now[0] = 5.0
        self.assertEqual(budget.wait(2), relay.BUDGET_EVERY_S - 5)
        budget.take()
        self.assertEqual(budget.wait(), relay.BUDGET_EVERY_S - 5)
        self.assertEqual(budget.wait(2), 2 * relay.BUDGET_EVERY_S - 5)
        now[0] = 45.0
        self.assertEqual((budget.wait(), budget.wait(2), budget.left), (0.0, 0.0, relay.BUDGET))  # never over its size
        self.assertEqual(budget.wait(5), 0.0)  # more than it holds: all of it is all there is to wait for

    def test_a_hair_short_is_rounding(self):
        budget = relay.Budget(lambda: 0.0)
        budget.left = 2 - 1e-9
        self.assertEqual(budget.wait(2), 0.0)


class TimingTests(unittest.TestCase):
    """How much Shazam hears, and when it's asked, with the real numbers."""

    def setUp(self):
        self.now = 0.0
        self.problems, self.sent = [], []
        self.heard = relay.Heard()
        self.untils = []
        self.tracker = relay.Tracker(self.heard, FakeLibrary([]), lambda state: None, self.problems.append,
                                     recognize=lambda sound: self.sent.append(len(sound)), clock=lambda: self.now,
                                     on_until=lambda which, seconds: self.untils.append((which, seconds)))

    def test_five_seconds_sent_and_not_before_there_are_five(self):
        self.heard.add(np.zeros(4 * RATE, np.float32))
        self.tracker.look()
        self.assertEqual(self.sent, [])  # no request on too little
        self.assertEqual(self.tracker.budget.left, relay.BUDGET)  # and none counted
        self.heard.add(np.zeros(1 * RATE, np.float32))
        self.now += 1
        self.tracker.look()
        self.assertEqual(self.sent, [5 * RATE])

    def test_no_music_asks_on_five_seconds_then_ten_every_twenty_seconds(self):
        asked = []  # (when, the stream sample the sound sent began at)
        lengths = []
        self.tracker.recognize = lambda sound: (asked.append((self.now, self.heard.total - len(sound))),
                                                lengths.append(len(sound) / RATE), None)[-1]
        for _ in range(80 * 2):  # 80 s of the stream, half a second at a time, looked at as it comes
            self.heard.add(np.zeros(RATE // 2, np.float32))
            self.now += 0.5
            self.tracker.look()
        # as soon as there are 5 s, then each 20 s: a song is wholly in a clip 25 s after it starts at most
        self.assertEqual([when for when, _ in asked], [5.0, 25.0, 45.0, 65.0])
        self.assertEqual(lengths, [5.0, 10.0, 10.0, 10.0])  # the round's first clip short, the rest longer
        self.assertEqual([at / RATE for _, at in asked[:3]], [0.0, 15.0, 35.0])  # all new sound each time

    def test_a_new_round_starts_on_five_seconds(self):
        self.heard.add(np.zeros(12 * RATE, np.float32))
        self.tracker.look()  # no song
        self.now += relay.listen_wait()
        self.tracker.look()
        self.assertEqual(self.sent, [5 * RATE, 10 * RATE])
        self.tracker.playing = mock.Mock()  # a song was being taken out...
        self.tracker._set(None)  # ...and it's over: a new round
        self.tracker.budget.left = relay.BUDGET
        self.tracker.look()
        self.assertEqual(self.sent[-1], 5 * RATE)
        self.now += relay.listen_wait()
        self.tracker.retry_soon()  # a retry is a round of its own too
        self.tracker.look()
        self.assertEqual(self.sent[-1], 5 * RATE)

    def test_the_countdown_waits_for_a_refusal_and_for_tabs_ahead_in_line(self):
        steps = []
        self.tracker.on_step = steps.append
        self.tracker.recognize = mock.Mock(side_effect=songs.RateLimited("Shazam is getting too many requests"))
        self.heard.add(np.zeros(5 * RATE, np.float32))
        self.tracker.look()  # refused: left alone a minute
        self.assertEqual(steps[-1], "Listening in")
        self.assertEqual(self.untils[-1], (relay.status.STEP, relay.LIMITED_S - relay.ASK_S))
        self.now += relay.listen_wait()  # its usual time is long past, the refusal's isn't
        self.tracker.look()
        self.assertEqual(steps[-1], "Listening in")
        # another tab's routine clip waiting in line: counted, and this one isn't put in the line by counting
        other = relay.Tracker(self.heard, FakeLibrary([]), lambda state: None, lambda problem: None,
                              clock=lambda: self.now)
        other.budget = self.tracker.budget
        self.tracker.budget.left = 0.0
        self.tracker.budget.at = self.now
        self.tracker.budget.wait(2, other)  # (the other tab's clip is due: it's in line)
        self.tracker.shazam_after = 0.0
        self.tracker.routine = True
        self.tracker.clip_at = self.now
        due = self.tracker._clip_due()
        self.assertEqual(due, self.now + 3 * relay.BUDGET_EVERY_S)  # two requests, then the other tab's first
        self.assertEqual(list(self.tracker.budget.turns), [other])

    def test_between_clips_it_counts_down_to_the_next_and_says_listening_while_it_is_heard(self):
        steps = []
        self.tracker.on_step = steps.append
        self.heard.add(np.zeros(5 * RATE, np.float32))
        self.tracker.look()  # the first clip goes out, no song
        self.assertEqual(steps[-1], "Listening in")
        self.assertEqual(self.untils[-1], (relay.status.STEP, relay.listen_wait() - relay.LONGER_ASK_S))
        self.now += relay.listen_wait() - relay.LONGER_ASK_S - 0.1
        self.tracker.look()
        self.assertEqual(steps[-1], "Listening in")
        self.now += 0.2  # the next clip's sound is being heard
        self.tracker.look()
        self.assertEqual(steps[-1], "Listening")
        self.assertEqual(len(self.sent), 1)

    def test_the_next_song_is_asked_about_as_soon_as_one_is_over(self):
        self.assertEqual(relay.NEXT_SONG_WAIT_S, 0)
        self.heard.add(np.zeros(5 * RATE, np.float32))
        self.tracker.playing = mock.Mock()  # a song was being taken out...
        self.tracker._set(None)  # ...and it's over
        self.assertEqual(self.tracker.ask_at, self.now)
        self.tracker.look()
        self.assertEqual(self.sent, [5 * RATE])  # asked straight away

    def test_a_refusal_stops_being_said_once_its_wait_is_over(self):
        self.tracker.recognize = mock.Mock(side_effect=songs.RateLimited("Shazam is getting too many requests"))
        self.heard.add(np.zeros(5 * RATE, np.float32))
        self.tracker.look()
        self.assertEqual(self.problems, ["Shazam rate limit | Shazam is getting too many requests, asking again "
                                         "in 60 s"])
        self.now += 59
        self.tracker.look()
        self.assertEqual(self.problems[-1], "Shazam rate limit | Shazam is getting too many requests, asking "
                                            "again in 60 s")
        self.now += 2  # its 60 s are over, whether or not a song is found after
        self.tracker.recognize = mock.Mock(side_effect=songs.Problem("offline"))
        self.tracker.look()
        self.assertIsNone(self.problems[1])



if __name__ == "__main__":
    unittest.main()
