// A stream Twitch's player left paused when it loaded is played (content/autoplay.js).
const test = require("node:test");
const assert = require("node:assert");
const { Starter, START_MS, TRY_EVERY_MS, TRIES, INPUT_MS } = require("../content/autoplay.js");

const video = (paused = true, readyState = 4) => ({ paused, readyState });

test("a stream left paused once it has enough to play is played at once, a try a second, a few tries at most", () => {
  const s = new Starter();
  const v = video();
  s.loaded(v, 0);
  assert.strictEqual(s.next(v, 100, true), "play");
  assert.strictEqual(s.next(v, 100 + TRY_EVERY_MS - 1, true), null, "not again within a second");
  let t = 100;
  for (let i = 2; i <= TRIES; i++) {
    t += TRY_EVERY_MS;
    assert.strictEqual(s.next(v, t, true), "play");
  }
  assert.strictEqual(s.tries(v), TRIES);
  t += TRY_EVERY_MS;
  assert.strictEqual(s.next(v, t, true), "gave-up", "still paused after every try: said once");
  assert.strictEqual(s.next(v, t + 5000, true), null);
});

test("a stream still loading is left to the player: played only once it has enough to play", () => {
  const s = new Starter();
  const v = video(true, 2);
  s.loaded(v, 0);
  assert.strictEqual(s.next(v, 500, true), null);
  v.readyState = 3;
  assert.strictEqual(s.next(v, 600, true), "play");
});

test("a stream that plays by itself is left alone, and isn't played again if paused later", () => {
  const s = new Starter();
  const v = video(false);
  s.loaded(v, 0);
  assert.strictEqual(s.next(v, 100, true), null);
  v.paused = true; // (later: a pause of any kind)
  assert.strictEqual(s.next(v, 2000, true), null);
});

test("the viewer's own pause (right after their click or key) is never undone", () => {
  const s = new Starter();
  const v = video(false);
  s.loaded(v, 0);
  s.input(1000);
  v.paused = true;
  s.paused(v, 1000 + INPUT_MS - 1);
  assert.strictEqual(s.next(v, 1500, true), null);
  // a pause with no click or key before it (Twitch's own) is still played
  const w = video(false);
  s.loaded(w, 5000);
  w.paused = true;
  s.paused(w, 5000 + INPUT_MS + 10);
  assert.strictEqual(s.next(w, 7000, true), "play");
});

test("only a load's first seconds count: a stream paused later, or one never ready in time, is left alone", () => {
  const s = new Starter();
  const v = video(true, 1);
  s.loaded(v, 0);
  assert.strictEqual(s.next(v, START_MS + 1, true), null);
  v.readyState = 4;
  assert.strictEqual(s.next(v, START_MS + 100, true), null, "its time is over");
  const w = video();
  s.loaded(w, 0);
  assert.strictEqual(s.next(w, START_MS + 1, true), null, "paused past the start: not tried, nothing said");
});

test("a tab in the background isn't played; its first seconds start when it's shown", () => {
  const s = new Starter();
  const v = video();
  s.loaded(v, 0);
  assert.strictEqual(s.next(v, 60000, false), null);
  assert.strictEqual(s.next(v, 60100, true), "play", "shown a minute later: still played");
});

test("Twitch loading its player again on the same channel keeps the viewer's pause; another channel starts afresh", () => {
  const s = new Starter();
  const v = video();
  s.loaded(v, 0, "a");
  s.input(0);
  s.paused(v, 10);
  assert.strictEqual(s.next(v, 100, true), null);
  s.loaded(v, 20000, "a"); // (after a break, after an error: the viewer's pause stays)
  assert.strictEqual(s.next(v, 20100, true), null);
  s.loaded(v, 40000, "b"); // a channel switched to
  assert.strictEqual(s.next(v, 40100, true), "play");
  assert.strictEqual(s.next(video(), 20100, true), null, "a video Mor never saw load: left alone");
});

test("a stream that played while its tab was hidden is done: a pause there isn't undone when the tab is shown", () => {
  const s = new Starter();
  const v = video(false);
  s.loaded(v, 0);
  assert.strictEqual(s.next(v, 100, false), null);
  v.paused = true; // (a media key, with the tab in the background)
  assert.strictEqual(s.next(v, 5000, true), null);
});

test("once the viewer plays again, Twitch's next load on that channel is looked after again", () => {
  const s = new Starter();
  const v = video(false);
  s.loaded(v, 0, "a");
  s.input(1000);
  v.paused = true;
  s.paused(v, 1001);
  assert.strictEqual(s.next(v, 1500, true), null);
  v.paused = false; // the viewer plays again
  assert.strictEqual(s.next(v, 3000, true), null);
  v.paused = true;
  s.loaded(v, 60000, "a"); // Twitch loads its player again, paused
  assert.strictEqual(s.next(v, 60100, true), "play");
});

test("a pause the page knows is the viewer's another way (under the ad cover) stays, across Twitch's reloads", () => {
  const s = new Starter();
  const v = { paused: true, readyState: 4 };
  s.loaded(v, 0, "a");
  s.byViewer(v);
  assert.strictEqual(s.viewerPaused(v), true);
  assert.strictEqual(s.next(v, 2000, true), null);
  s.loaded(v, 3000, "a");
  assert.strictEqual(s.next(v, 5000, true), null, "kept when Twitch loads the same channel again");
  v.paused = false;
  assert.strictEqual(s.viewerPaused(v), false);
});

test("a pause with no input while the video ran out of picture is Twitch's player stopping itself", () => {
  const s = new Starter();
  const v = { paused: false, readyState: 4 };
  s.loaded(v, 0, "a");
  v.paused = true;
  v.readyState = 2; // (a break waited out on empty pieces)
  s.paused(v, 60000);
  assert.strictEqual(s.stoppedItself(v), true);
  assert.strictEqual(s.viewerPaused(v), false);
  v.paused = false;
  v.readyState = 4;
  s.played(v);
  assert.strictEqual(s.stoppedItself(v), false, "playing again: weighed afresh at the next pause");
});

test("a pause with no input while the video could play (a media key, earbuds' button) is the viewer's: never undone", () => {
  const s = new Starter();
  const v = { paused: false, readyState: 4 };
  s.loaded(v, 0, "a");
  v.paused = true;
  s.paused(v, 60000);
  assert.strictEqual(s.stoppedItself(v), false);
});

test("a click or key right before a pause makes it the viewer's, picture or not", () => {
  const s = new Starter();
  const v = { paused: false, readyState: 2 };
  s.loaded(v, 0, "a");
  s.input(59500);
  v.paused = true;
  s.paused(v, 60000);
  assert.strictEqual(s.stoppedItself(v), false);
  assert.strictEqual(s.viewerPaused(v), true);
});
