"""Keeping the song's copy in step with the stream, to a fraction of a sample, while it's taken out.

The streamer's PC plays the song by one clock and sends the stream by another, so the song in the stream runs a
little faster or slower than its copy (199 parts in a million measured on one stream: 9.5 samples a second, a full
turn of a 5 kHz tone's phase each second). The canceller learns the streamer's EQ far slower than that, so the copy
is read at the stream's own speed instead: from where the song is (pos, a song sample, fractional) moving on by
1 + rate song samples per stream sample, through a windowed-sinc interpolator (read()).

Every BLOCK slices (about 43 ms), how far the stream is from the copy is measured from what the cancellers already have: the
stream's and the copy's spectra, where the song is what's heard (their share), averaged and weighted by how steady
their phase difference stays (a cross-correlation whose peak says the gap, pinned between samples by a parabola).
A gap moves pos part of the way (KP) and the speed a little (KI): a loop that settles on the stream's speed, then
holds it through talking (a block without a clear peak changes nothing; the speed carries on).

The helper's line-up gives the place and a first speed; the speed learned belongs to the streamer's setup, so it
outlasts songs and jumps (as the cancellers' shape does).
"""
import numpy as np

from mor_helper.musicfilter.canceller import HOP, SIZE

HALF = 16  # samples each side the interpolator reads (32 taps): flat to about 18 kHz at 48 kHz
PHASES = 512  # fractions of a sample the interpolator has taps for (a 1/1024 sample error at most)
BLOCK = 4  # slices measured together before the place and speed are moved (2048 samples, about 43 ms): quick, so
# the cancellers' shape has little time to take a gap on that the loop takes away again (16 took twice as long to
# reach 30 dB on a song 200 ppm fast)
MAX_GAP = 64  # samples either way a gap is looked for: the helper's line-up is closer than that
KP = 0.4  # share of a measured gap the place moves by
KI = 0.05  # share of a measured gap (per block's samples) the speed moves by: settles in about 20 blocks (1 s)
MAX_RATE = 1e-3  # the speed is never thought further off than this (1000 parts in a million)
SURE = 0.25  # how clear the peak must stand (its height against a perfect one) for a gap to count
LOW_BIN, HIGH_BIN = 5, 700  # the bins measured: about 120 Hz to 16 kHz (the lowest are too few periods per frame)


def _table():
    """taps[phase, j]: the weight of copy sample i - HALF + 1 + j for a read at i + phase / PHASES."""
    j = np.arange(-HALF + 1, HALF + 1, dtype=np.float64)
    f = np.arange(PHASES, dtype=np.float64)[:, None] / PHASES
    x = j[None, :] - f
    window = 0.42 + 0.5 * np.cos(np.pi * x / HALF) + 0.08 * np.cos(2 * np.pi * x / HALF)  # Blackman
    taps = np.sinc(x) * window
    return taps / taps.sum(1, keepdims=True)


TAPS = _table()


def read(sound, start, rate, length):
    """length samples of sound (one channel, int16 or float) read from song position start (fractional) on, each the
    next 1 + rate on; float32 in -1..1 (16-bit sound scaled), zeros where the song has none."""
    pos = start + (1.0 + rate) * np.arange(length, dtype=np.float64)
    whole = np.floor(pos)
    phase = np.floor((pos - whole) * PHASES + 0.5).astype(np.int64)  # (half up, as the tab's Math.floor does)
    whole = whole.astype(np.int64) + (phase == PHASES)
    phase[phase == PHASES] = 0
    idx = whole[:, None] + np.arange(-HALF + 1, HALF + 1)[None, :]
    inside = (idx >= 0) & (idx < len(sound))
    samples = np.where(inside, np.asarray(sound)[np.clip(idx, 0, len(sound) - 1)], 0).astype(np.float64)
    out = (samples * TAPS[phase]).sum(1)
    if np.asarray(sound).dtype == np.int16:
        out = out / 32768.0
    return out.astype(np.float32)


class Follower:
    """Where the song is (pos: the song sample under the next slice's first stream sample) and how fast it goes."""

    def __init__(self):
        self.pos = 0.0
        self.rate = 0.0
        self.known = False  # the speed was learned here (not only the helper's first guess)
        bins = SIZE // 2 + 1
        self.cross = np.zeros(bins, complex)
        self.size = np.zeros(bins)
        self.count = 0
        self.gap = None  # the last gap measured (samples; positive: the copy is read too early), for the log
        self.clear = 0  # gaps measured clearly so far: the copy is the song playing (a song under talking too)

    def place(self, pos, rate=None):
        """Start over at pos (a new song, a jump); a speed from the helper only while none is learned here."""
        self.pos = float(pos)
        if rate is not None and not self.known:
            self.rate = min(max(float(rate), -MAX_RATE), MAX_RATE)
        self.cross[:] = 0
        self.size[:] = 0
        self.count = 0

    def slice(self, sound, length=HOP):
        """The copy's next slice (both channels, (2, length)), and moves on past it."""
        out = np.stack([read(sound[ch], self.pos, self.rate, length) for ch in range(2)])
        self.pos += (1.0 + self.rate) * length
        return out

    def measure(self, frames):
        """A slice's spectra from each channel's canceller, [(Y, X, share)]; every BLOCK of them, the gap is
        measured and the place and speed follow it."""
        for Y, X, share in frames:
            c = share * Y * np.conj(X)
            self.cross += c
            self.size += share * np.abs(Y) * np.abs(X)
        self.count += 1
        if self.count < BLOCK:
            return
        gap = self._gap()
        self.cross[:] = 0
        self.size[:] = 0
        self.count = 0
        self.gap = gap
        if gap is None:
            return  # not clear enough (talking, a quiet part): place and speed carry on as they are
        self.clear += 1
        self.pos -= KP * gap
        self.rate = min(max(self.rate - KI * gap / (BLOCK * HOP), -MAX_RATE), MAX_RATE)
        self.known = True

    def _gap(self):
        """How many samples later the song is in the stream than in the copy, or None when it can't be told."""
        weight = np.zeros_like(self.cross)
        band = slice(LOW_BIN, HIGH_BIN)
        weight[band] = self.cross[band] / (self.size[band] + 1e-30)
        steady = np.abs(weight[band])
        total = float(steady.sum())
        if total <= 1e-12:
            return None
        lags = np.fft.irfft(weight, SIZE) * SIZE / 2  # (each bin counted once, as in total)
        near = np.concatenate([lags[SIZE - MAX_GAP:], lags[:MAX_GAP + 1]])
        peak = int(np.argmax(near))
        if near[peak] < SURE * total or peak in (0, len(near) - 1):
            return None
        a, b, c = near[peak - 1], near[peak], near[peak + 1]
        bend = a - 2 * b + c
        fine = 0.5 * (a - c) / bend if bend < 0 else 0.0
        return float(peak - MAX_GAP + fine)
