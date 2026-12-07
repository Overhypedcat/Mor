import unittest

import numpy as np

from mor_helper.musicfilter import follow, relay
from mor_helper.musicfilter.canceller import DELAY
from mor_helper.musicfilter.songs import Song

RATE = 48000


class ReadTests(unittest.TestCase):
    def setUp(self):
        t = np.arange(RATE)
        self.tone = (np.sin(2 * np.pi * 440 * t / RATE) * 16000).astype(np.int16)

    def test_whole_samples_come_back_as_they_are(self):
        out = follow.read(self.tone, 1000, 0.0, 64)
        np.testing.assert_allclose(out, self.tone[1000:1064] / 32768, atol=1e-6)

    def test_between_samples_it_reads_the_sound_there(self):
        out = follow.read(self.tone, 1000.5, 0.0, 64)
        want = np.sin(2 * np.pi * 440 * (np.arange(64) + 1000.5) / RATE) * 16000 / 32768
        np.testing.assert_allclose(out, want, atol=2e-4)

    def test_faster_it_moves_on_by_more_than_a_sample_each(self):
        out = follow.read(self.tone, 1000, 0.01, 200)
        want = np.sin(2 * np.pi * 440 * (1000 + 1.01 * np.arange(200)) / RATE) * 16000 / 32768
        np.testing.assert_allclose(out, want, atol=2e-4)

    def test_nothing_outside_the_song(self):
        self.assertTrue((follow.read(self.tone, -500, 0.0, 64) == 0).all())
        self.assertTrue((follow.read(self.tone, RATE + 100, 0.0, 64) == 0).all())


class FakeTracker:
    playing = None


def song_and_stream(ppm, seconds=12, start=5 * RATE, error=0, voice=0.0):
    """A song (noise), and a stream with it played ppm fast from song sample start, through an EQ; Playing for the
    tab as the helper would give it, error samples off."""
    rng = np.random.default_rng(3)
    # (noise with little above 12 kHz, as music has: YouTube's copies have next to nothing above 16 kHz)
    noise = rng.normal(0, 0.3, (2, (seconds + 10) * RATE))
    low = np.fft.irfft(np.fft.rfft(noise, axis=1) / (1 + (np.arange(noise.shape[1] // 2 + 1) * RATE / noise.shape[1]
                                                          / 6000) ** 4), noise.shape[1], axis=1)
    song = (low * 32767).clip(-32768, 32767).astype(np.int16)
    n = seconds * RATE
    played = np.stack([follow.read(song[ch], start, ppm * 1e-6, n) for ch in range(2)])
    heard = np.stack([np.convolve(played[ch], [0.6, 0.25], mode="full")[:n] for ch in range(2)]).astype(np.float32)
    if voice:
        heard = heard + rng.normal(0, voice, heard.shape).astype(np.float32)
    playing = relay.Playing(Song("k", "t", "a"), song, None, start + error, "v", 0)
    return song, heard, playing


def run(heard, playing):
    tracker = FakeTracker()
    tracker.playing = playing
    filt = relay.Filter(relay.Heard(), tracker, lambda *a, **k: None)
    outs = [part for i in range(0, heard.shape[1] - 128, 128) for _, part in filt.push(heard[:, i:i + 128])]
    return filt, np.concatenate(outs, axis=1)


def removed_db(heard, out, seconds):
    a, b = seconds[0] * RATE, seconds[1] * RATE
    return 10 * np.log10(np.mean(heard[:, a:b] ** 2) / np.mean(out[:, a + DELAY:b + DELAY] ** 2))


class FollowTests(unittest.TestCase):
    def test_a_song_played_fast_is_followed_and_taken_out(self):
        _, heard, playing = song_and_stream(200, error=12)
        filt, out = run(heard, playing)
        self.assertTrue(filt.follower.known)
        self.assertAlmostEqual(filt.follower.rate * 1e6, 200, delta=5)
        self.assertGreater(removed_db(heard, out, (8, 11)), 25)

    def test_slow_too(self):
        _, heard, playing = song_and_stream(-600)
        filt, out = run(heard, playing)
        self.assertAlmostEqual(filt.follower.rate * 1e6, -600, delta=10)
        self.assertGreater(removed_db(heard, out, (8, 11)), 25)

    def test_unfollowed_it_comes_through(self):
        # what the helper did before: the copy read at its own speed, the song slipping away from it
        _, heard, playing = song_and_stream(200)
        fixed = follow.Follower.measure
        follow.Follower.measure = lambda self, frames: None
        try:
            _, out = run(heard, playing)
        finally:
            follow.Follower.measure = fixed
        self.assertLess(removed_db(heard, out, (8, 11)), 10)

    def test_under_a_voice_still_followed(self):
        _, heard, playing = song_and_stream(200, voice=0.05)
        filt, _ = run(heard, playing)
        self.assertAlmostEqual(filt.follower.rate * 1e6, 200, delta=10)

    def test_a_song_far_under_a_voice_is_still_found_in_step(self):
        # (the song about 8 dB under a hiss at every pitch: little of the whole sound comes out, but the copy is
        # plainly the song playing, which is what keeps it from being taken for another version)
        _, heard, playing = song_and_stream(200, voice=0.5)
        filt, out = run(heard, playing)
        self.assertLess(removed_db(heard, out, (8, 11)), 2)
        self.assertGreater(filt.follower.clear, 100)

    def test_no_song_in_the_stream_leaves_place_and_speed(self):
        _, _, playing = song_and_stream(0)
        noise = np.random.default_rng(9).normal(0, 0.1, (2, 6 * RATE)).astype(np.float32)
        filt, _ = run(noise, playing)
        self.assertFalse(filt.follower.known)
        self.assertEqual(filt.follower.clear, 0)
        self.assertEqual(filt.follower.rate, 0.0)

    def test_a_learned_speed_outlasts_a_new_place(self):
        f = follow.Follower()
        f.rate, f.known = 3e-4, True
        f.place(1000, rate=0.0)
        self.assertEqual((f.pos, f.rate), (1000.0, 3e-4))
        g = follow.Follower()
        g.place(1000, rate=5.0)  # (a speed from the helper, held to what can be)
        self.assertEqual(g.rate, follow.MAX_RATE)


if __name__ == "__main__":
    unittest.main()
