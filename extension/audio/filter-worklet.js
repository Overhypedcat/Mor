// The music filter's subtraction, in the tab: the stream's sound in, the same with the song taken out.
//
// Canceller, Follower and Filter are line-for-line ports of helper/mor_helper/musicfilter/canceller.py, follow.py and
// relay.Filter (the Python ones are the reference: tests/filter.test.js checks this port against them sample for
// sample). The Follower keeps the song's copy in step with the stream to a fraction of a sample, at the stream's own
// speed (the streamer's PC plays the song by one clock and sends the stream by another). The helper
// works out which song plays and where (relay.Tracker) from the sound this sends it, and sends back the song's
// clean copy and each new place; until it knows, the sound goes through as it is.
//
// Runs in an AudioWorklet (registerProcessor below); under Node it only exports the classes, for the tests.

const RATE = 48000;
const SIZE = 2048; // samples per analysis frame
const HOP = 512; // samples between frames: the slice the stream moves on by
const DELAY = SIZE - HOP; // how far the result runs behind the stream
const TAPS = 2;
const SHAPE_RATE = 0.01;
const VOLUME_SECONDS = 0.2;
const WARMUP_FRAMES = 50;
const LEFTOVER_FLOOR = 0.15;
const QUIET_VOLUME = 0.05;
const MAX_VOLUME = 4.0;
const LEARN_FLOOR = 0.05;
const SHARE_GAIN = 4.0;
const LEARN_VOLUME = 0.3;
const SETTLE = 0.002;
const LEAK_SECONDS = 0.3;
const LEAK_RISE_SECONDS = 2.0;
const STEP_SECONDS = 0.1;
const CHANCE = 2.0;
const OVERSUBTRACT = 3.0;
const BINS = SIZE / 2 + 1;
// follow.py
const HALF = 16;
const PHASES = 512;
const BLOCK = 4;
const MAX_GAP = 64;
const KP = 0.4;
const KI = 0.05;
const MAX_RATE = 1e-3;
const SURE = 0.25;
const LOW_BIN = 5;
const HIGH_BIN = 700;
const REMOVAL_SLICES = Math.round(RATE / HOP); // slices of a song taken out per removal told (about a second)
// One ear's canceller can lock itself out: a wrong EQ learned (on a copy that didn't match) makes the song seem too
// quiet there, and a song too quiet isn't learned from, so it stays wrong, song after song. Such an ear (taking out
// less than EAR_STUCK_DB a second while the other takes out EAR_WORKS_DB or more, EAR_STUCK_S seconds running) gets
// a fresh start (reset: what it learned goes, the sound flowing through it stays), and learns the stream's EQ again
// in a few seconds. Only a canceller locked out that way: its volume under QUIET_VOLUME (one ear's talk over the song,
// a mic in one ear, keeps a working canceller's volume up, and it keeps what it learned).
const EAR_STUCK_DB = 2;
const EAR_WORKS_DB = 6;
const EAR_STUCK_S = 5;
const JUMP = HOP; // the song's place moving by more than this: the cancellers start over there (keeping the shape)
const HEARD_BATCH = 4096; // mono samples per message to the helper
const QUEUE = 8192; // room for filtered sound waiting to play: a few HOPs is all it ever holds

// A real FFT of SIZE samples through a complex one (iterative radix 2), and its inverse as numpy.fft.irfft does it
// (the imaginary parts of the first and last bins are left out).
const FFT = (() => {
  const n = SIZE;
  const bits = Math.log2(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  const re = new Float64Array(n);
  const im = new Float64Array(n);

  function transform(sign) {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let k = 0; k < half; k++) {
          const wr = cos[k * step];
          const wi = sign * sin[k * step];
          const a = start + k;
          const b = a + half;
          const xr = re[b] * wr - im[b] * wi;
          const xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
  }

  return {
    // samples (length SIZE) -> spectrum (BINS) as outRe, outIm
    rfft(samples, outRe, outIm) {
      for (let i = 0; i < n; i++) { re[i] = samples[i]; im[i] = 0; }
      transform(-1);
      for (let k = 0; k < BINS; k++) { outRe[k] = re[k]; outIm[k] = im[k]; }
    },
    // spectrum (BINS) -> samples (SIZE)
    irfft(inRe, inIm, out) {
      re[0] = inRe[0]; im[0] = 0;
      re[n / 2] = inRe[n / 2]; im[n / 2] = 0;
      for (let k = 1; k < n / 2; k++) {
        re[k] = inRe[k]; im[k] = inIm[k];
        re[n - k] = inRe[k]; im[n - k] = -inIm[k];
      }
      transform(1);
      for (let i = 0; i < n; i++) out[i] = re[i] / n;
    },
  };
})();

// numpy.hanning(SIZE + 1)[:SIZE] as float32: periodic, so overlapping frames sum evenly
const WINDOW = (() => {
  const w = new Float32Array(SIZE);
  for (let i = 0; i < SIZE; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / SIZE);
  return w;
})();
const NORM = (() => {
  let total = 0;
  for (let i = 0; i < SIZE; i++) total += Math.fround(WINDOW[i] * WINDOW[i]);
  return total / HOP;
})();

// One channel of sound. Feed it a slice of the stream and the matching slice of the song (null while there's no
// song to take out); it gives back a slice of the result, DELAY samples behind what went in.
class Canceller {
  constructor(rate = RATE) {
    this.volumeKeep = Math.exp(-HOP / (rate * VOLUME_SECONDS));
    this.shapeKeep = Math.exp(-HOP / (rate * 2.0));
    this.stream = new Float32Array(SIZE);
    this.song = new Float32Array(SIZE);
    this.overlap = new Float32Array(SIZE);
    this.shareGain = SHARE_GAIN;
    this.frame = new Float64Array(SIZE);
    this.Yr = new Float64Array(BINS); this.Yi = new Float64Array(BINS);
    this.Xr = new Float64Array(BINS); this.Xi = new Float64Array(BINS);
    this.Er = new Float64Array(BINS); this.Ei = new Float64Array(BINS);
    this.back = new Float64Array(SIZE);
    this.share = new Float64Array(BINS);
    this.sr = new Float64Array(BINS); this.si = new Float64Array(BINS);
    this.heard = new Float64Array(BINS);
    this.leakKeep = Math.exp(-HOP / (rate * LEAK_SECONDS));
    this.stepKeep = Math.exp(-HOP / (rate * STEP_SECONDS));
    this.leakRise = Math.exp(Math.log(1.5) * HOP / (rate * LEAK_RISE_SECONDS));
    this.hasParts = false; // the latest slice took a song out: Yr/Yi, the newest song frame and share are its
    this.reset();
  }

  // Forget everything learned, the streamer's setup too.
  reset() {
    this.shapeRe = new Float64Array(BINS * TAPS);
    this.shapeIm = new Float64Array(BINS * TAPS);
    this.power = new Float64Array(BINS);
    this.songPower = 0.0;
    this.frames = 0;
    this.fresh = true;
    this.leftPower = new Float64Array(BINS);
    this.musicPower = new Float64Array(BINS);
    this.leak = new Float64Array(BINS).fill(1);
    this.inStepRe = new Float64Array(BINS);
    this.inStepIm = new Float64Array(BINS);
    this.songNow = new Float64Array(BINS);
    this.leftNow = new Float64Array(BINS);
    this.restart();
  }

  // Another song, or the same one somewhere else: its frames and the volume start over; the shape is kept.
  restart() {
    this.histRe = new Float64Array(BINS * TAPS); // the song's latest frames, newest first: [bin * TAPS + tap]
    this.histIm = new Float64Array(BINS * TAPS);
    this.num = 0.0;
    this.den = 0.0;
    this.volume = 1.0;
    if (!this.fresh) this.frames = WARMUP_FRAMES;
  }

  // HOP samples of the stream (and the song lined up with them) in, HOP samples of the result out.
  process(stream, song = null) {
    this.stream.copyWithin(0, HOP); this.stream.set(stream, SIZE - HOP);
    this.song.copyWithin(0, HOP);
    if (song) this.song.set(song, SIZE - HOP); else this.song.fill(0, SIZE - HOP);
    for (let i = 0; i < SIZE; i++) this.frame[i] = Math.fround(this.stream[i] * WINDOW[i]);
    FFT.rfft(this.frame, this.Yr, this.Yi);
    if (song === null) {
      this.Er.set(this.Yr); this.Ei.set(this.Yi);
      this.hasParts = false;
    } else {
      for (let i = 0; i < SIZE; i++) this.frame[i] = Math.fround(this.song[i] * WINDOW[i]);
      FFT.rfft(this.frame, this.Xr, this.Xi);
      this._cancel();
    }
    FFT.irfft(this.Er, this.Ei, this.back);
    for (let i = 0; i < SIZE; i++) this.overlap[i] += Math.fround(this.back[i]) * WINDOW[i] / NORM;
    const out = this.overlap.slice(0, HOP);
    this.overlap.copyWithin(0, HOP); this.overlap.fill(0, SIZE - HOP);
    return out;
  }

  _cancel() {
    const { Yr, Yi, Xr, Xi, Er, Ei, histRe, histIm, shapeRe, shapeIm, share, sr, si, heard } = this;
    for (let k = 0; k < BINS; k++) {
      for (let t = TAPS - 1; t > 0; t--) {
        histRe[k * TAPS + t] = histRe[k * TAPS + t - 1];
        histIm[k * TAPS + t] = histIm[k * TAPS + t - 1];
      }
      histRe[k * TAPS] = Xr[k]; histIm[k * TAPS] = Xi[k];
      let a = 0, b = 0;
      for (let t = 0; t < TAPS; t++) { // the song as the shape predicts it, before the volume
        const i = k * TAPS + t;
        a += shapeRe[i] * histRe[i] - shapeIm[i] * histIm[i];
        b += shapeRe[i] * histIm[i] + shapeIm[i] * histRe[i];
      }
      sr[k] = a; si[k] = b;
    }
    this.frames += 1;
    if (this.fresh && this.frames > WARMUP_FRAMES) this.fresh = false;
    const heardAt = this.frames > WARMUP_FRAMES ? Math.max(this.volume, LEARN_VOLUME) : 1.0;
    let numSum = 0, denSum = 0;
    for (let k = 0; k < BINS; k++) {
      let value = 1;
      if (!this.fresh) {
        const gr = heardAt * sr[k], gi = heardAt * si[k];
        const guess = gr * gr + gi * gi;
        const dr = Yr[k] - gr, di = Yi[k] - gi;
        value = guess / (guess + dr * dr + di * di + 1e-12);
      }
      value = Math.min(value * this.shareGain, 1.0);
      share[k] = value;
      numSum += value * (sr[k] * Yr[k] + si[k] * Yi[k]);
      denSum += value * (sr[k] * sr[k] + si[k] * si[k]);
    }
    const vk = this.volumeKeep;
    this.num = vk * this.num + (1 - vk) * numSum;
    this.den = vk * this.den + (1 - vk) * denSum;
    if (this.frames > WARMUP_FRAMES && this.den > 1e-12) {
      this.volume = Math.min(Math.max(this.num / this.den, 0.0), MAX_VOLUME);
    }
    const vol = this.volume;
    let heardMean = 0;
    for (let k = 0; k < BINS; k++) {
      Er[k] = Yr[k] - vol * sr[k]; Ei[k] = Yi[k] - vol * si[k];
      let h = 0;
      for (let t = 0; t < TAPS; t++) {
        const i = k * TAPS + t;
        h += histRe[i] * histRe[i] + histIm[i] * histIm[i];
      }
      heard[k] = h;
      heardMean += h;
    }
    heardMean /= BINS;
    if (this.frames === 1) { // the averages start from the song's first frame, not from silence
      this.power.set(heard);
      this.songPower = heardMean;
    }
    const sk = this.shapeKeep;
    for (let k = 0; k < BINS; k++) this.power[k] = sk * this.power[k] + (1 - sk) * heard[k];
    this.songPower = sk * this.songPower + (1 - sk) * heardMean;
    const volume = this.frames > WARMUP_FRAMES ? this.volume : 1.0;
    if (volume >= QUIET_VOLUME) {
      const floor = 1e-3 * this.songPower + 1e-12;
      const scale = Math.max(volume, LEARN_VOLUME);
      for (let k = 0; k < BINS; k++) {
        const step = SHAPE_RATE * Math.max(share[k], LEARN_FLOOR) / (this.power[k] + floor);
        const wr = Yr[k] / scale - sr[k], wi = Yi[k] / scale - si[k];
        for (let t = 0; t < TAPS; t++) {
          const i = k * TAPS + t;
          const xr = histRe[i], xi = -histIm[i]; // conj(x)
          shapeRe[i] += step * (xr * wr - xi * wi);
          shapeIm[i] += step * (xr * wi + xi * wr);
        }
      }
    }
    if (this.frames > WARMUP_FRAMES && this.volume >= QUIET_VOLUME) {
      const f = Math.pow(this.volume, SETTLE);
      for (let i = 0; i < shapeRe.length; i++) { shapeRe[i] *= f; shapeIm[i] *= f; }
      this.num *= f; this.den *= f * f; this.volume /= f;
    }
    this.hasParts = true;
    this._leftoverGain(vol, this.volume >= QUIET_VOLUME);
  }

  // What's left of each frequency, turned down as far as the song is measured to leak there (canceller.py).
  _leftoverGain(vol, heard) {
    const { Er, Ei, sr, si, leak, leftPower, musicPower, inStepRe, inStepIm, songNow, leftNow } = this;
    const lk = this.leakKeep, sk = this.stepKeep;
    for (let k = 0; k < BINS; k++) {
      const mr = vol * sr[k], mi = vol * si[k];
      const left = Er[k] * Er[k] + Ei[k] * Ei[k];
      const song = mr * mr + mi * mi;
      inStepRe[k] = sk * inStepRe[k] + (1 - sk) * (Er[k] * mr + Ei[k] * mi);
      inStepIm[k] = sk * inStepIm[k] + (1 - sk) * (Ei[k] * mr - Er[k] * mi);
      songNow[k] = sk * songNow[k] + (1 - sk) * song;
      leftNow[k] = sk * leftNow[k] + (1 - sk) * left;
      if (heard) {
        leftPower[k] = lk * leftPower[k] + (1 - lk) * left;
        musicPower[k] = lk * musicPower[k] + (1 - lk) * song;
        const ratio = leftPower[k] / (musicPower[k] + 1e-30);
        leak[k] = Math.min(Math.min(ratio, leak[k] * this.leakRise), 1.0);
      }
      const chance = leftNow[k] * songNow[k] * (1 - sk) / (1 + sk);
      const step = inStepRe[k] * inStepRe[k] + inStepIm[k] * inStepIm[k];
      const inStep = Math.max(step - CHANCE * chance, 0.0) / (songNow[k] * songNow[k] + 1e-30);
      const measured = Math.min(Math.max(OVERSUBTRACT * leak[k], inStep), 1.0);
      const keep = Math.min(Math.max(1 - measured * song / (left + 1e-30), LEFTOVER_FLOOR), 1);
      Er[k] *= keep; Ei[k] *= keep;
    }
  }
}

// The interpolator's taps (follow.py _table): TAPS[phase * 2 * HALF + j] weighs copy sample i - HALF + 1 + j for a
// read at i + phase / PHASES (a Blackman-windowed sinc, each phase's taps summing to 1).
const SINC = (() => {
  const width = 2 * HALF;
  const taps = new Float64Array(PHASES * width);
  for (let p = 0; p < PHASES; p++) {
    const f = p / PHASES;
    let total = 0;
    for (let j = 0; j < width; j++) {
      const x = (j - HALF + 1) - f;
      const window = 0.42 + 0.5 * Math.cos(Math.PI * x / HALF) + 0.08 * Math.cos(2 * Math.PI * x / HALF);
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      taps[p * width + j] = sinc * window;
      total += taps[p * width + j];
    }
    for (let j = 0; j < width; j++) taps[p * width + j] /= total;
  }
  return taps;
})();

// length samples of a 16-bit sound read from song position start (fractional) on, each the next 1 + rate on;
// floats in -1..1, zeros where the song has none.
function readCopy(sound, start, rate, length) {
  const out = new Float32Array(length);
  const width = 2 * HALF, n = sound.length;
  for (let i = 0; i < length; i++) {
    const pos = start + (1.0 + rate) * i;
    let whole = Math.floor(pos);
    let phase = Math.floor((pos - whole) * PHASES + 0.5);
    if (phase === PHASES) { whole += 1; phase = 0; }
    let acc = 0;
    const base = phase * width;
    for (let j = 0; j < width; j++) {
      const at = whole - HALF + 1 + j;
      if (at >= 0 && at < n) acc += sound[at] * SINC[base + j];
    }
    out[i] = acc / 32768.0;
  }
  return out;
}

// Where the song is (pos: the song sample under the next slice's first stream sample) and how fast it goes; every
// BLOCK slices, how far the stream is from the copy, from the cancellers' spectra, moves both (follow.py).
class Follower {
  constructor() {
    this.pos = 0.0;
    this.rate = 0.0;
    this.known = false;
    this.crossRe = new Float64Array(BINS);
    this.crossIm = new Float64Array(BINS);
    this.size = new Float64Array(BINS);
    this.count = 0;
    this.gap = null;
    this.clear = 0; // gaps measured clearly so far: the copy is the song playing (a song under talking too)
    this.wRe = new Float64Array(BINS);
    this.wIm = new Float64Array(BINS);
    this.lags = new Float64Array(SIZE);
  }

  place(pos, rate = null) {
    this.pos = pos;
    if (rate !== null && rate !== undefined && !this.known) this.rate = Math.min(Math.max(rate, -MAX_RATE), MAX_RATE);
    this.crossRe.fill(0); this.crossIm.fill(0); this.size.fill(0);
    this.count = 0;
  }

  slice(left, right, length = HOP) {
    const out = [readCopy(left, this.pos, this.rate, length), readCopy(right, this.pos, this.rate, length)];
    this.pos += (1.0 + this.rate) * length;
    return out;
  }

  // the cancellers that just took a slice's song out
  measure(cancellers) {
    for (const c of cancellers) {
      const { Yr, Yi, histRe, histIm, share } = c;
      for (let k = 0; k < BINS; k++) {
        const xr = histRe[k * TAPS], xi = histIm[k * TAPS]; // (the newest song frame)
        const w = share[k];
        this.crossRe[k] += w * (Yr[k] * xr + Yi[k] * xi);
        this.crossIm[k] += w * (Yi[k] * xr - Yr[k] * xi);
        this.size[k] += w * Math.sqrt(Yr[k] * Yr[k] + Yi[k] * Yi[k]) * Math.sqrt(xr * xr + xi * xi);
      }
    }
    this.count += 1;
    if (this.count < BLOCK) return;
    const gap = this._gap();
    this.crossRe.fill(0); this.crossIm.fill(0); this.size.fill(0);
    this.count = 0;
    this.gap = gap;
    if (gap === null) return;
    this.clear += 1;
    this.pos -= KP * gap;
    this.rate = Math.min(Math.max(this.rate - KI * gap / (BLOCK * HOP), -MAX_RATE), MAX_RATE);
    this.known = true;
  }

  _gap() {
    const { wRe, wIm, lags } = this;
    wRe.fill(0); wIm.fill(0);
    let total = 0;
    for (let k = LOW_BIN; k < HIGH_BIN; k++) {
      wRe[k] = this.crossRe[k] / (this.size[k] + 1e-30);
      wIm[k] = this.crossIm[k] / (this.size[k] + 1e-30);
      total += Math.sqrt(wRe[k] * wRe[k] + wIm[k] * wIm[k]);
    }
    if (total <= 1e-12) return null;
    FFT.irfft(wRe, wIm, lags);
    let peak = 0, best = -Infinity;
    const near = (i) => lags[(i - MAX_GAP + SIZE) % SIZE] * SIZE / 2;
    for (let i = 0; i <= 2 * MAX_GAP; i++) {
      const v = near(i);
      if (v > best) { best = v; peak = i; }
    }
    if (best < SURE * total || peak === 0 || peak === 2 * MAX_GAP) return null;
    const a = near(peak - 1), b = best, c = near(peak + 1);
    const bend = a - 2 * b + c;
    const fine = bend < 0 ? 0.5 * (a - c) / bend : 0.0;
    return peak - MAX_GAP + fine;
  }
}

// A song being taken out: its copy (16-bit, left and right), the song sample at stream sample 0 (offset).
class Playing {
  constructor(seq, info, copy) {
    this.seq = seq;
    this.key = info.key; this.title = info.title; this.artist = info.artist;
    this.offset = info.offset; this.round = info.round;
    this.rate = Number.isFinite(info.rate) ? info.rate : 0; this.anchor = Number.isFinite(info.anchor) ? info.anchor : 0;
    this.left = copy.left; this.right = copy.right;
  }

  // The song sample (fractional) under stream sample start.
  at(start) {
    return start + this.offset + this.rate * (start - this.anchor);
  }

  sameSong(other) {
    return this.key === other.key && this.title === other.title && this.artist === other.artist;
  }

  // The song's sound under these stream samples, [left, right]; null once it's over or before it starts.
  slice(start, length) {
    const at = start + this.offset;
    const n = this.left.length;
    if (at + length <= 0 || at >= n) return null;
    const out = [new Float32Array(length), new Float32Array(length)];
    const lo = Math.max(at, 0), hi = Math.min(at + length, n);
    for (let i = lo; i < hi; i++) {
      out[0][i - at] = this.left[i] / 32768.0;
      out[1][i - at] = this.right[i] / 32768.0;
    }
    return out;
  }
}

// The stream's sound in, the same with the song taken out; DELAY samples behind. playing is what the helper said
// last (a Playing, or null); onHeard gets the mono sound for the helper, onProblem what went wrong.
class Filter {
  constructor(onHeard, onProblem, onRemoval = () => {}) {
    this.onHeard = onHeard; this.onProblem = onProblem; this.onRemoval = onRemoval;
    this.cancellers = [new Canceller(RATE), new Canceller(RATE)];
    this.follower = new Follower();
    // the sound in and out while a song is taken out (both ears, and each), and the follower's clear gaps then,
    // toward a removal
    this.taken = { slices: 0, into: 0, out: 0, clear: 0, earIn: [0, 0], earOut: [0, 0] };
    this.stuck = [0, 0]; // seconds running each ear took nothing out while the other did
    this.pending = [new Float32Array(HOP), new Float32Array(HOP)]; // sound not yet a whole HOP
    this.pendingLength = 0;
    this.fed = 0;
    this.current = null; // the Playing the cancellers follow
    this.wanted = null; // the latest Playing from the helper
    this.broken = false;
    this.held = [new Float32Array(DELAY), new Float32Array(DELAY)];
  }

  // Stereo samples [left, right] in; [[stream index of the first sample, [left, right] of HOP]] out.
  push(sound) {
    const n = sound[0].length;
    const mono = new Float32Array(n);
    for (let i = 0; i < n; i++) mono[i] = (sound[0][i] + sound[1][i]) / 2;
    this.onHeard(mono);
    const out = [];
    let at = 0;
    while (at < n) {
      const take = Math.min(n - at, HOP - this.pendingLength);
      this.pending[0].set(sound[0].subarray(at, at + take), this.pendingLength);
      this.pending[1].set(sound[1].subarray(at, at + take), this.pendingLength);
      this.pendingLength += take;
      at += take;
      if (this.pendingLength < HOP) break;
      this.pendingLength = 0;
      const block = this.pending;
      let result = null;
      if (!this.broken) {
        const song = this._song(this.fed);
        try {
          result = [0, 1].map((ch) => this.cancellers[ch].process(block[ch], song === null ? null : song[ch]));
          if (song !== null) {
            this.follower.measure(this.cancellers);
            this._removal(block, result);
          } else {
            this.taken.slices = 0; this.taken.into = 0; this.taken.out = 0; this.taken.clear = this.follower.clear;
            this.taken.earIn = [0, 0]; this.taken.earOut = [0, 0]; this.stuck = [0, 0];
          }
        } catch (error) { // the filter must never stop the sound: from now on it goes through
          this.broken = true;
          this.onProblem(`Filter broke | The music filter broke, the sound plays unfiltered: ${error.name}: `
            + error.message);
        }
      }
      if (this.broken) { // still DELAY behind, so it stays in step
        result = [0, 1].map((ch) => {
          const joined = concat(this.held[ch], block[ch]);
          this.held[ch] = joined.slice(HOP);
          return joined.slice(0, HOP);
        });
      }
      out.push([this.fed - DELAY, result]);
      this.fed += HOP;
    }
    return out;
  }

  // How far the sound was turned down while the song was taken out, told about once a second (dB, with the
  // follower's speed and its last gap): the helper changes a copy that takes nothing out.
  _removal(block, result) {
    const t = this.taken;
    for (let ch = 0; ch < 2; ch++) {
      let into = 0; let out = 0;
      for (let i = 0; i < HOP; i++) { into += block[ch][i] * block[ch][i]; out += result[ch][i] * result[ch][i]; }
      t.into += into; t.out += out; t.earIn[ch] += into; t.earOut[ch] += out;
    }
    if (++t.slices < REMOVAL_SLICES) return;
    const ears = [0, 1].map((ch) => (t.earIn[ch] > 1e-9 ? 10 * Math.log10(t.earIn[ch] / Math.max(t.earOut[ch], 1e-12)) : null));
    const volumes = this.cancellers.map((c) => c.volume); // (before a fresh start: what locked it out, for the log)
    const fresh = this.checkEars(ears);
    // clear: how many times this second the song was found in step with its copy. A song quiet under talking or a
    // game comes out little (the whole sound is hardly turned down), but it's found in step all the same; a copy
    // of another version never is
    const clear = this.follower.clear - t.clear;
    if (t.into > 1e-9) {
      this.onRemoval({ removed: 10 * Math.log10(t.into / Math.max(t.out, 1e-12)), clear, rate: this.follower.rate,
        gap: this.follower.gap, ears, fresh, volumes });
    }
    t.slices = 0; t.into = 0; t.out = 0; t.clear = this.follower.clear; t.earIn = [0, 0]; t.earOut = [0, 0];
  }

  // A second's dB taken out of each ear (null: nothing heard there): the ears whose canceller was stuck and was
  // made afresh just now.
  checkEars(ears) {
    const fresh = [];
    for (let ch = 0; ch < 2; ch++) {
      const other = ears[1 - ch];
      const stuck = ears[ch] !== null && other !== null && ears[ch] < EAR_STUCK_DB && other >= EAR_WORKS_DB
        && this.cancellers[ch].volume < QUIET_VOLUME;
      this.stuck[ch] = stuck ? this.stuck[ch] + 1 : 0;
    }
    for (let ch = 0; ch < 2; ch++) {
      if (this.stuck[ch] < EAR_STUCK_S) continue;
      this.cancellers[ch].reset(); // (not a new one: its sound buffers would start empty, a gap in that ear)
      this.stuck[ch] = 0;
      fresh.push(ch);
    }
    return fresh;
  }

  _song(start) {
    const playing = this.wanted;
    const before = this.current;
    if (playing !== before) {
      const place = playing ? playing.at(start) : null;
      if (playing && before && playing.round !== before.round) {
        // a retry: from nothing, what they learned of the stream's EQ, delay and speed too (it may be what failed)
        for (const c of this.cancellers) c.reset(); // (not new ones: their sound buffers would start empty, a gap)
        this.follower = new Follower();
        this.stuck = [0, 0];
        this.taken.clear = 0;
      } else if (playing === null || before === null || !playing.sameSong(before)
                 || Math.abs(place - this.follower.pos) > JUMP) {
        for (const c of this.cancellers) c.restart(); // the streamer's EQ, delay and speed they learned stay
      }
      if (playing) this.follower.place(place, playing.rate);
      this.current = playing;
    }
    if (!playing) return null;
    if (this.follower.pos + HOP * 2 <= 0 || this.follower.pos >= playing.left.length) {
      this.follower.pos += HOP; // (before it starts, or over: nothing to take out, but its place goes on)
      return null;
    }
    return this.follower.slice(playing.left, playing.right);
  }
}

function concat(a, b) {
  const out = new Float32Array(a.length + b.length);
  out.set(a); out.set(b, a.length);
  return out;
}

if (typeof registerProcessor === "function") {
  // The node in the tab: 128 samples at a time in, the filtered sound out a constant DELAY (and a HOP's gathering)
  // behind. Its port takes the helper's news ({type: "copy"}, {type: "playing"}) and sends the stream's sound
  // ({type: "heard"}) and problems ({type: "broken"}) back.
  class MorFilter extends AudioWorkletProcessor {
    constructor() {
      super();
      this.copy = null; // {id, left, right}: the song copy the helper sent last
      this.heard = new Float32Array(HEARD_BATCH);
      this.heardCount = 0;
      this.queue = [new Float32Array(QUEUE), new Float32Array(QUEUE)]; // filtered sound waiting to play (a ring)
      this.queueStart = 0;
      this.queueLength = 0;
      this.paused = false;
      this.filter = new Filter((mono) => this._heard(mono),
                               (text) => this.port.postMessage({ type: "broken", text }),
                               (removal) => this.port.postMessage({ type: "removal", ...removal }));
      this.port.onmessage = (event) => this._message(event.data);
    }

    _message(message) {
      if (message.type === "copy") {
        this.copy = { id: message.copy, left: message.left, right: message.right };
      } else if (message.type === "playing") {
        const info = message.playing;
        if (info && this.copy && this.copy.id === info.copy) {
          this.filter.wanted = new Playing(message.seq, info, this.copy);
        } else {
          this.filter.wanted = null;
          if (info) this.port.postMessage({ type: "broken-copy", copy: info.copy });
        }
      } else if (message.type === "stop") { // its tab is done with it: it ends (else it would run on unheard)
        this.stopped = true;
      } else if (message.type === "paused") {
        this.paused = message.paused;
      }
    }

    _heard(mono) {
      let at = 0;
      while (at < mono.length) {
        const take = Math.min(mono.length - at, HEARD_BATCH - this.heardCount);
        this.heard.set(mono.subarray(at, at + take), this.heardCount);
        this.heardCount += take;
        at += take;
        if (this.heardCount === HEARD_BATCH) {
          const full = this.heard;
          this.port.postMessage({ type: "heard", samples: full }, [full.buffer]);
          this.heard = new Float32Array(HEARD_BATCH);
          this.heardCount = 0;
        }
      }
    }

    process(inputs, outputs) {
      if (this.stopped) return false;
      const input = inputs[0];
      const output = outputs[0];
      const frames = output[0].length;
      if (input && input.length && !this.paused) {
        const left = input[0];
        const right = input.length > 1 ? input[1] : input[0];
        for (const [, result] of this.filter.push([left, right])) {
          for (let i = 0; i < result[0].length && this.queueLength < QUEUE; i++) {
            const slot = (this.queueStart + this.queueLength) % QUEUE;
            this.queue[0][slot] = result[0][i];
            this.queue[1][slot] = result[1][i];
            this.queueLength++;
          }
        }
      }
      const ready = Math.min(frames, this.queueLength);
      for (let ch = 0; ch < output.length; ch++) {
        const from = this.queue[Math.min(ch, 1)];
        const out = output[ch];
        out.fill(0);
        for (let i = 0; i < ready; i++) out[i] = from[(this.queueStart + i) % QUEUE];
      }
      this.queueStart = (this.queueStart + ready) % QUEUE;
      this.queueLength -= ready;
      return true;
    }
  }
  registerProcessor("mor-filter", MorFilter);
}

if (typeof module !== "undefined") {
  module.exports = { Canceller, Filter, Follower, Playing, FFT, WINDOW, NORM, RATE, SIZE, HOP, DELAY, JUMP, HEARD_BATCH,
    readCopy, SINC, MAX_RATE, REMOVAL_SLICES, EAR_STUCK_DB, EAR_WORKS_DB, EAR_STUCK_S };
}
