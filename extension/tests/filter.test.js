// The tab's music filter against the helper's Python one (fixtures/filter.bin, made by make_filter_fixture.py):
// the same stream and song through every case the Filter tells apart must come out the same.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { Canceller, Filter, Follower, Playing, FFT, HOP, DELAY, SIZE, readCopy, MAX_RATE } = require("../audio/filter-worklet.js");

const SONGS = { 1: ["k1", "Title", "Artist"], 2: ["k2", "Other", "Artist"] };

function readFixture() {
  const buf = fs.readFileSync(path.join(__dirname, "fixtures", "filter.bin"));
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let at = 0;
  const int = () => { const v = view.getInt32(at, true); at += 4; return v; };
  const n = int(), songLength = int(), pieces = int();
  const timeline = [];
  for (let i = 0; i < pieces; i++) timeline.push({ at: int(), song: int(), offset: int(), round: int() });
  const floats = (count) => {
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) { out[i] = view.getFloat32(at, true); at += 4; }
    return out;
  };
  const stream = [floats(n), floats(n)];
  const shorts = (count) => {
    const out = new Int16Array(count);
    for (let i = 0; i < count; i++) { out[i] = view.getInt16(at, true); at += 2; }
    return out;
  };
  const song = { left: shorts(songLength), right: shorts(songLength) };
  const outLength = int();
  const expected = [floats(outLength), floats(outLength)];
  return { n, timeline, stream, song, expected };
}

test("the port takes the song out exactly as the Python filter does", () => {
  const { n, timeline, stream, song, expected } = readFixture();
  const heard = [];
  const filter = new Filter((mono) => heard.push(mono.length), () => assert.fail("broke"));
  const got = [[], []];
  let seq = 0;
  for (let start = 0; start < n; start += 128) {
    for (const piece of timeline) {
      if (piece.at !== start) continue;
      if (piece.song < 0) filter.wanted = null;
      else {
        const [key, title, artist] = SONGS[piece.song];
        filter.wanted = new Playing(++seq, { key, title, artist, offset: piece.offset, round: piece.round }, song);
      }
    }
    for (const [, result] of filter.push([stream[0].subarray(start, start + 128), stream[1].subarray(start, start + 128)])) {
      got[0].push(...result[0]); got[1].push(...result[1]);
    }
  }
  assert.strictEqual(got[0].length, expected[0].length);
  let worst = 0, energy = 0;
  for (let ch = 0; ch < 2; ch++) {
    for (let i = 0; i < got[ch].length; i++) {
      worst = Math.max(worst, Math.abs(got[ch][i] - expected[ch][i]));
      energy = Math.max(energy, Math.abs(expected[ch][i]));
    }
  }
  assert.ok(worst < 1e-4 * Math.max(energy, 1), `largest difference ${worst} (peak ${energy})`);
  assert.strictEqual(heard.reduce((a, b) => a + b, 0), n); // every sample went to the helper
});

test("the song is mostly gone once the cancellers have learned it, the voice over it left", () => {
  const { n, stream, expected } = readFixture();
  // the fixture's song plays from HOP*20 on, 300 parts in a million fast, under a hiss of 0.05 (its "voice", a
  // sixth of the stream's power): once learned, what's left is about that hiss and little of the song
  const from = HOP * 30, to = HOP * 110;
  let inPower = 0, outPower = 0;
  for (let i = from; i < to; i++) {
    inPower += stream[0][i] ** 2;
    outPower += expected[0][i + DELAY] ** 2;
  }
  const voice = 0.05 ** 2 * (to - from);
  assert.ok(outPower < voice * 1.3, `left ${outPower / voice} of the voice's power`);
  assert.ok(outPower < inPower * 0.25);
  assert.ok(n > to);
});

test("the copy is read at the stream's speed: its place and speed follow the song", () => {
  const { n, timeline, stream, song } = readFixture();
  const filter = new Filter(() => {}, () => assert.fail("broke"));
  const [key, title, artist] = SONGS[1];
  filter.wanted = new Playing(1, { key, title, artist, offset: 0, round: 0 }, song);
  const end = timeline.find((p) => p.at > 0 && (p.offset !== 0 || p.song !== 1)).at; // (until the first move)
  for (let start = 0; start < end; start += 128) {
    filter.push([stream[0].subarray(start, start + 128), stream[1].subarray(start, start + 128)]);
  }
  assert.ok(filter.follower.known);
  assert.ok(Math.abs(filter.follower.rate * 1e6 - 300) < 20, `speed ${filter.follower.rate * 1e6} ppm`);
  assert.ok(n > end);
});

test("the removal is told about once a second while a song is taken out", () => {
  const { stream, song } = readFixture();
  const told = [];
  const filter = new Filter(() => {}, () => {}, (r) => told.push(r));
  const [key, title, artist] = SONGS[1];
  filter.wanted = new Playing(1, { key, title, artist, offset: 0, round: 0, rate: 3e-4, anchor: 0 }, song);
  for (let start = 0; start + 128 <= 2.2 * 48000; start += 128) {
    filter.push([stream[0].subarray(start, start + 128), stream[1].subarray(start, start + 128)]);
  }
  assert.strictEqual(told.length, 2);
  assert.ok(told[1].removed > 3, `${told[1].removed} dB`);
  assert.ok(Math.abs(told[1].rate - 3e-4) < 5e-5);
  assert.ok(told[1].clear > 0, "the song was found in step with its copy");
});

test("the interpolator reads whole samples as they are, and between them the sound there", () => {
  const tone = Int16Array.from({ length: 4000 }, (_, i) => Math.round(Math.sin(2 * Math.PI * 440 * i / 48000) * 16000));
  const whole = readCopy(tone, 1000, 0, 64);
  for (let i = 0; i < 64; i++) assert.ok(Math.abs(whole[i] - tone[1000 + i] / 32768) < 1e-6);
  const half = readCopy(tone, 1000.5, 0, 64);
  for (let i = 0; i < 64; i++) {
    assert.ok(Math.abs(half[i] - Math.sin(2 * Math.PI * 440 * (1000.5 + i) / 48000) * 16000 / 32768) < 2e-4);
  }
  assert.ok(readCopy(tone, -500, 0, 64).every((x) => x === 0));
});

test("a learned speed outlasts a new place; the helper's first guess is held to what can be", () => {
  const f = new Follower();
  f.rate = 3e-4; f.known = true;
  f.place(1000, 0);
  assert.deepStrictEqual([f.pos, f.rate], [1000, 3e-4]);
  const g = new Follower();
  g.place(1000, 5);
  assert.strictEqual(g.rate, MAX_RATE);
});

test("without a song the sound goes through, DELAY behind", () => {
  const c = new Canceller();
  const input = Float32Array.from({ length: HOP * 8 }, (_, i) => Math.sin(i / 7) * 0.5);
  const out = [];
  for (let i = 0; i < 8; i++) out.push(...c.process(input.subarray(i * HOP, (i + 1) * HOP)));
  for (let i = SIZE; i < out.length; i++) assert.ok(Math.abs(out[i] - input[i - DELAY]) < 1e-5);
});

test("the FFT and its inverse give back the samples", () => {
  const x = Float64Array.from({ length: SIZE }, (_, i) => Math.cos(i * 0.37) + (i % 5) * 0.1);
  const re = new Float64Array(SIZE / 2 + 1), im = new Float64Array(SIZE / 2 + 1), back = new Float64Array(SIZE);
  FFT.rfft(x, re, im);
  let dc = 0;
  for (const v of x) dc += v;
  assert.ok(Math.abs(re[0] - dc) < 1e-9);
  FFT.irfft(re, im, back);
  for (let i = 0; i < SIZE; i++) assert.ok(Math.abs(back[i] - x[i]) < 1e-9);
});

test("a song's slice: its sound under the stream, nothing before or after", () => {
  const copy = { left: Int16Array.from([16384, -16384, 0, 8192]), right: Int16Array.from([1, 2, 3, 4]) };
  const p = new Playing(1, { key: "k", title: "t", artist: "a", offset: 1, round: 0 }, copy);
  assert.deepStrictEqual(Array.from(p.slice(0, 2)[0]), [-0.5, 0]);
  assert.deepStrictEqual(Array.from(p.slice(2, 3)[0]), [0.25, 0, 0]);
  assert.strictEqual(p.slice(3, 2), null);
  assert.strictEqual(p.slice(-5, 2), null);
});

test("a filter that breaks lets the sound through, still in step", () => {
  const problems = [];
  const filter = new Filter(() => {}, (text) => problems.push(text));
  filter.cancellers[0].process = () => { throw new Error("boom"); };
  const block = Float32Array.from({ length: HOP }, (_, i) => i / HOP);
  const outs = [];
  for (let i = 0; i < 6; i++) outs.push(...filter.push([block, block]).map(([, r]) => r[0]));
  assert.strictEqual(problems.length, 1);
  assert.match(problems[0], /broke, the sound plays unfiltered: Error: boom/);
  const flat = outs.flatMap((o) => Array.from(o));
  for (let i = DELAY; i < flat.length; i++) assert.ok(Math.abs(flat[i] - block[(i - DELAY) % HOP]) < 1e-7);
});

test("an ear that takes nothing out while the other does, five seconds running, gets a fresh canceller", () => {
  const filter = new Filter(() => {}, () => {});
  const [left, right] = filter.cancellers;
  left.volume = 0.9; right.volume = 0.01; // (the right one locked out: it hears the song at almost nothing)
  right.shapeRe.fill(0.5); right.fresh = false;
  for (let s = 0; s < 4; s++) assert.deepStrictEqual(filter.checkEars([20, 0.5]), []);
  assert.deepStrictEqual(filter.checkEars([20, 0.5]), [1]);
  assert.strictEqual(filter.cancellers[1], right, "the same canceller, its sound flowing on");
  assert.ok(right.fresh && right.shapeRe.every((x) => x === 0), "what it learned is gone");
  right.volume = 0.01;
  // not an ear whose canceller works (a mic in that ear only: the talk keeps it from taking much out)
  right.volume = 0.8;
  for (let s = 0; s < 10; s++) assert.deepStrictEqual(filter.checkEars([20, 0.5]), []);
  right.volume = 0.01; left.volume = 0.01;
  // not when both ears take little out (the song quiet under talk), nor when a second between breaks the run
  for (let s = 0; s < 10; s++) assert.deepStrictEqual(filter.checkEars([3, 0.5]), []);
  for (let s = 0; s < 4; s++) filter.checkEars([0.5, 12]);
  filter.checkEars([4, 12]);
  for (let s = 0; s < 4; s++) assert.deepStrictEqual(filter.checkEars([0.5, 12]), []);
  assert.deepStrictEqual(filter.checkEars([0.5, 12]), [0]);
  assert.deepStrictEqual(filter.checkEars([null, 12]), []); // (nothing heard in an ear: not judged)
});

test("while a song is taken out, each ear's removal is told, and a stuck one is made afresh", () => {
  const { stream, song } = readFixture();
  const told = [];
  const filter = new Filter(() => {}, () => {}, (r) => told.push(r));
  const [key, title, artist] = SONGS[1];
  filter.wanted = new Playing(1, { key, title, artist, offset: 0, round: 0, rate: 3e-4, anchor: 0 }, song);
  const real = filter.cancellers[1];
  const locked = Object.create(real); // learns as before, but gives the stream back untouched: a locked-out ear
  locked.process = (block, part) => { real.process(block, part); return Float32Array.from(block); };
  filter.cancellers[1] = locked;
  filter.stuck[1] = 2; // (the fixture is 3 s: as if locked out two seconds before it)
  let resets = 0;
  locked.reset = () => { resets += 1; };
  Object.defineProperty(locked, "volume", { get: () => 0.01, set: () => {} }); // (locked out: hears the song at nothing)
  for (let start = 0; start + 128 <= stream[0].length; start += 128) {
    filter.push([stream[0].subarray(start, start + 128), stream[1].subarray(start, start + 128)]);
  }
  assert.ok(told.every((r) => Array.isArray(r.ears) && r.ears.length === 2));
  assert.ok(told.every((r) => r.ears[1] < 0.5 && r.ears[0] > 6), "the right ear gives the stream back, the left takes the song out");
  assert.ok(told.some((r) => r.fresh.includes(1)), "the locked-out right ear started afresh");
  assert.strictEqual(resets, 1);
  assert.ok(told.every((r) => r.volumes.length === 2 && r.volumes[1] === 0.01));
});
