// The Ear condom's limiter (audio/guard-worklet.js): loud moments down to the limit, quiet ones untouched, the gain
// moving smoothly (no clicks), and what it tells the hub's graph.
const test = require("node:test");
const assert = require("node:assert");
const { Guard, WINDOW_S, HOLD_S, RELEASE_S, REPORT_S, FLOOR_DB } = require("../audio/guard-worklet.js");

const RATE = 48000;
const BLOCK = 128;

// seconds of a sine at this RMS level (dB of full scale), both channels
function tone(seconds, db, hz = 440) {
  const n = Math.round(seconds * RATE);
  const amp = Math.pow(10, db / 20) * Math.SQRT2;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin(2 * Math.PI * hz * i / RATE);
  return out;
}

function join(...parts) {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// the sound through a guard, block by block as the worklet gets it: {left, right, reports}
function run(guard, left, right = left.slice()) {
  const outL = left.slice(), outR = right.slice();
  const reports = [];
  for (let at = 0; at < outL.length; at += BLOCK) {
    guard.process(outL.subarray(at, at + BLOCK), outR.subarray(at, at + BLOCK), (level, gain) => reports.push({ level, gain }));
  }
  return { left: outL, right: outR, reports };
}

function rmsDb(samples, from, to) {
  let sum = 0;
  for (let i = from; i < to; i++) sum += samples[i] * samples[i];
  return 10 * Math.log10(sum / (to - from));
}

test("sound under the limit goes through as it was, held back half a window", () => {
  const guard = new Guard(RATE, -20);
  const input = tone(1, -30);
  const { left } = run(guard, input);
  const delay = Math.round(WINDOW_S * RATE) >> 1;
  for (let i = delay; i < input.length; i++) assert.ok(Math.abs(left[i] - input[i - delay]) < 1e-6);
});

test("a loud moment comes out at the limit, and the gain falls before it's heard", () => {
  const guard = new Guard(RATE, -20);
  const input = join(tone(1, -30), tone(1, -6), tone(1, -30));
  const { left } = run(guard, input);
  const loud = [RATE, 2 * RATE];
  assert.ok(Math.abs(rmsDb(left, loud[0] + RATE / 10, loud[1]) - -20) < 0.5); // 14 dB over: turned down to the limit
  // its first milliseconds too: nothing of it goes out at full loudness
  assert.ok(rmsDb(left, loud[0], loud[0] + Math.round(0.01 * RATE)) < -16);
});

test("the gain never jumps: no clicks, also at a sudden loud start", () => {
  const guard = new Guard(RATE, -30);
  const input = join(tone(0.5, -40), tone(0.5, 0), tone(0.5, -40));
  const gains = [];
  const g = new Guard(RATE, -30);
  for (let at = 0; at < input.length; at += BLOCK) {
    const block = input.slice(at, at + BLOCK);
    g.process(block, block, null);
    gains.push(g.gain);
  }
  const steps = gains.slice(1).map((v, i) => Math.abs(v - gains[i]));
  // one block (2.7 ms) moves the gain by at most what the attack allows: smooth, not a step from 1 to 0.03
  assert.ok(Math.max(...steps) < 0.9);
  const { left } = run(guard, input);
  // the output never has a jump bigger than the loud sine's own biggest step between samples
  const sineStep = 2 * Math.PI * 440 / RATE * Math.SQRT2;
  for (let i = 1; i < left.length; i++) assert.ok(Math.abs(left[i] - left[i - 1]) <= sineStep + 1e-3);
});

test("after a loud moment it holds, then comes back up slowly", () => {
  const guard = new Guard(RATE, -20);
  run(guard, tone(0.5, -6));
  const down = guard.gain;
  assert.ok(down < 0.25);
  run(guard, tone(HOLD_S * 0.8, -40)); // quiet again: held down a moment (no pumping between syllables)
  assert.ok(guard.gain < down * 1.05);
  run(guard, tone(RELEASE_S, -40)); // then on its way back
  assert.ok(guard.gain > down && guard.gain < 0.9);
  run(guard, tone(RELEASE_S * 6, -40));
  assert.ok(guard.gain > 0.99);
});

test("a new limit applies at once, both ways", () => {
  const guard = new Guard(RATE, -40);
  run(guard, tone(0.3, -20));
  assert.ok(guard.gain < 0.15);
  guard.setLimit(0);
  run(guard, tone(2, -20));
  assert.ok(guard.gain > 0.99);
});

test("stereo: both channels turned down by the same gain, and mono in place", () => {
  const guard = new Guard(RATE, -20);
  const left = tone(0.5, -6), right = tone(0.5, -12, 330);
  const monoGuard = new Guard(RATE, -20);
  const out = run(guard, left, right);
  const end = left.length - (Math.round(WINDOW_S * RATE) >> 1);
  const ratioL = out.left[end] / left[end - (Math.round(WINDOW_S * RATE) >> 1)];
  const ratioR = out.right[end] / right[end - (Math.round(WINDOW_S * RATE) >> 1)];
  assert.ok(Math.abs(ratioL - ratioR) < 1e-6);
  // one array for both channels (mono): turned down once, the same as two copies of it
  const mono = tone(0.2, -6);
  const twice = run(new Guard(RATE, -20), mono, mono.slice()).left;
  for (let at = 0; at < mono.length; at += BLOCK) {
    const block = mono.subarray(at, at + BLOCK);
    monoGuard.process(block, block, null);
  }
  for (let i = 0; i < mono.length; i++) assert.ok(Math.abs(mono[i] - twice[i]) < 1e-7);
});

test("it tells the loudest level and the lowest gain every REPORT_S, silence at the floor", () => {
  const guard = new Guard(RATE, -20);
  const { reports } = run(guard, join(tone(0.5, -6), new Float32Array(RATE / 2)));
  const every = Math.round(REPORT_S * RATE);
  assert.strictEqual(reports.length, Math.floor(RATE / every));
  const loud = reports[5];
  assert.ok(Math.abs(loud.level - -6) < 0.3);
  assert.ok(Math.abs(loud.gain - -14) < 0.5); // turned down by what it was over
  assert.strictEqual(reports[reports.length - 1].level, FLOOR_DB);
});
