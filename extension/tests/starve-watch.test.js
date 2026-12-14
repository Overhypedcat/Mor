// The stream running out of video, for the unlock to move to another VPN server (content/starve-watch.js).
const test = require("node:test");
const assert = require("node:assert");
const { Watch, WINDOW_MS, STARVED_MS } = require("../content/starve-watch.js");

const video = (readyState = 4, paused = false) => ({ readyState, paused, ended: false });

// Looks every 250 ms from `from` to `to` (ms); returns the first report, or null.
function run(w, v, from, to, viewerPaused = false) {
  for (let t = from; t <= to; t += 250) {
    const said = w.sample(v, t, viewerPaused);
    if (said) return { at: t, ...said };
  }
  return null;
}

test("a video that keeps waiting for data is said once the waiting adds up, then counted afresh", () => {
  const w = new Watch();
  const v = video();
  assert.strictEqual(run(w, v, 0, 2000), null, "plays");
  v.readyState = 2;
  const said = run(w, v, 2250, 20000);
  assert.ok(said, "said");
  assert.ok(said.starvedMs >= STARVED_MS && said.starvedMs < STARVED_MS + 300, `${said.starvedMs}`);
  assert.ok(said.at >= 2000 + STARVED_MS && said.at <= 2000 + STARVED_MS + 300, `${said.at}`);
  assert.strictEqual(said.windowMs, WINDOW_MS);
  assert.strictEqual(w.sample(v, said.at + 250), null, "counted afresh");
});

test("short waits far apart, as on a good server, are never said", () => {
  const w = new Watch();
  const v = video();
  run(w, v, 0, 1000);
  for (let t = 1000; t < 300000; t += 20000) {
    v.readyState = 2;
    assert.strictEqual(run(w, v, t, t + 750), null);
    v.readyState = 4;
    assert.strictEqual(run(w, v, t + 1000, t + 19750), null);
  }
});

test("many short waits close together, as on his slow server, are said", () => {
  const w = new Watch();
  const v = video();
  run(w, v, 0, 1000);
  let said = null;
  for (let t = 1000; t < 30000 && !said; t += 2000) { // a second waiting in every two
    v.readyState = 2;
    said = run(w, v, t, t + 1000);
    v.readyState = 4;
    if (!said) said = run(w, v, t + 1250, t + 1750);
  }
  assert.ok(said, "said");
  assert.ok(said.at < 15000, `${said.at}`);
});

test("a stream's start, a paused viewer and an ended video aren't waiting", () => {
  const w = new Watch();
  const v = video(1, false);
  assert.strictEqual(run(w, v, 0, 20000), null, "never played yet: its start");
  v.readyState = 4;
  run(w, v, 20250, 21000);
  v.readyState = 2;
  v.paused = true;
  assert.strictEqual(run(w, v, 21250, 60000, true), null, "the viewer's pause");
  v.paused = false;
  v.ended = true;
  assert.strictEqual(run(w, v, 60250, 90000), null, "ended");
});

test("the player stopping itself while it waits still counts", () => {
  const w = new Watch();
  const v = video();
  run(w, v, 0, 1000);
  v.readyState = 2;
  v.paused = true; // (Twitch's player pauses itself a moment into a long wait)
  assert.ok(run(w, v, 1250, 10000));
});

test("a reload's start isn't counted, the waiting before it is; another video starts afresh", () => {
  const w = new Watch();
  const v = video();
  run(w, v, 0, 1000);
  v.readyState = 2;
  assert.strictEqual(run(w, v, 1250, 4000), null); // 3 s
  w.loaded(v);
  v.readyState = 0;
  assert.strictEqual(run(w, v, 4250, 10000), null, "the new load's start");
  v.readyState = 4;
  run(w, v, 10250, 10500);
  v.readyState = 2;
  const said = run(w, v, 10750, 14000);
  assert.ok(said && said.at <= 13000, "3 s before the reload + 2 s after it");
  const other = video(2);
  assert.strictEqual(run(w, other, 14250, 30000), null, "another video: never played yet");
});

test("a long gap between looks counts a second at most", () => {
  const w = new Watch();
  const v = video();
  w.sample(v, 0);
  v.readyState = 2;
  assert.strictEqual(w.sample(v, 60000), null);
  assert.strictEqual(w.waits[0].ms, 1000);
});

test("an ad break's waiting is dropped: what comes after it is counted afresh", () => {
  const w = new Watch();
  const v = video();
  run(w, v, 0, 1000);
  v.readyState = 2;
  for (let t = 1250; t <= 40000; t += 250) assert.strictEqual(w.sample(v, t, false, true), null);
  assert.strictEqual(run(w, v, 40250, 44000), null, "under 5 s since the break");
  assert.ok(run(w, v, 44250, 46000));
});
