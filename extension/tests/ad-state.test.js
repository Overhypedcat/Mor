// Twitch's player's own ad state (content/ad-state.js): its metadata events read as Twitch reads them, and the
// break's time left counted as Twitch counts it.
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { read, channelOf, Tracker, GAP_S, LATE_S, PLAYED_PAST_S, RELOAD_CLEAN_S, RELOAD_WAIT_MS } = require("../content/ad-state.js");

// A metadata event as Twitch's media player sends it for a DATERANGE.
const event = (fields) => ({ type: "text/json", data: JSON.stringify(fields) });
const adStart = (position, extra = {}) => event({ CLASS: "twitch-stitched-ad", "X-TV-TWITCH-AD-POD-POSITION": String(position),
  "X-TV-TWITCH-AD-POD-LENGTH": "3", "X-TV-TWITCH-AD-POD-FILLED-DURATION": "62", DURATION: "20.5",
  "X-TV-TWITCH-AD-ROLL-TYPE": "MIDROLL", ...extra });
const streamBack = event({ CLASS: "twitch-stream-source", "X-TV-TWITCH-STREAM-SOURCE": "live" });

test("an ad's metadata is read as Twitch's player reads it", () => {
  assert.deepStrictEqual(read(adStart(0)), { start: { id: null, position: 1, of: 3, podS: 62, adS: 20.5, roll: "midroll" } });
  assert.strictEqual(read(adStart(0, { "X-TV-TWITCH-AD-ROLL-TYPE": "PREROLL" })).start.roll, "preroll");
  assert.deepStrictEqual(read(streamBack), { end: "the stream is back" });
  assert.deepStrictEqual(read(event({ CLASS: "twitch-ad-quartile", "X-TV-TWITCH-AD-QUARTILE": "4" })), { quartile: 4 });
  // the stream's other metadata, and what isn't metadata of Twitch's, are nothing
  assert.strictEqual(read(event({ CLASS: "twitch-stream-source", "X-TV-TWITCH-STREAM-SOURCE": "other" })), null);
  assert.strictEqual(read(event({ CLASS: "twitch-session" })), null);
  assert.strictEqual(read(adStart(0, { ID: "stitched-ad-7" })).start.id, "stitched-ad-7");
  assert.strictEqual(read({ type: "text/json", data: "{not json" }), null);
  assert.strictEqual(read({ type: "id3", data: "x" }), null);
  assert.strictEqual(read(null), null);
});

test("the break's time left is its length less what the player played, standing still while it stands still", () => {
  const t = new Tracker();
  assert.match(t.metadata(read(adStart(0)), 0, 100), /^ad 1 of 3 \(midroll, the break 62 s, this ad 21 s\)/);
  assert.strictEqual(t.left(), 62);
  t.time(101, 1000);
  t.time(102, 2000);
  assert.strictEqual(t.left(), 60);
  // the player stands still on the ad: the count stands with it
  t.time(102, 30000);
  assert.strictEqual(t.left(), 60);
  // a jump (the player skipping ahead) isn't played time
  t.time(102 + GAP_S + 5, 31000);
  assert.strictEqual(t.left(), 60);
  t.time(102 + GAP_S + 6, 32000);
  assert.strictEqual(t.left(), 59);
});

test("the break's next ads go on with its count; the stream back ends it", () => {
  const t = new Tracker();
  t.metadata(read(adStart(0)), 0, 0);
  for (let s = 1; s <= 20; s++) t.time(s, s * 1000);
  t.metadata(read(adStart(1)), 21000, 20);
  assert.strictEqual(t.left(), 42, "not started afresh at its second ad");
  assert.strictEqual(t.ad.position, 2);
  assert.match(t.metadata(read(streamBack), 40000, 40), /^ad break over: the stream is back/);
  assert.strictEqual(t.ad, null);
  assert.strictEqual(t.mark(), null);
  assert.strictEqual(t.metadata(read(streamBack), 41000, 41), null, "said once");
});

test("a postroll ends with its last ad's fourth quartile", () => {
  const t = new Tracker();
  t.metadata(read(adStart(2, { "X-TV-TWITCH-AD-ROLL-TYPE": "POSTROLL" })), 0, 0);
  assert.strictEqual(t.metadata(read(event({ CLASS: "twitch-ad-quartile", "X-TV-TWITCH-AD-QUARTILE": "4" })), 1, 1) != null, true);
  assert.strictEqual(t.ad, null);
});

test("an ad whose end never comes is let go past its length, played or by the clock", () => {
  const played = new Tracker();
  played.metadata(read(adStart(0)), 0, 0);
  let said = null;
  for (let s = 1; s <= 62 + PLAYED_PAST_S + 1 && !said; s++) said = played.time(s, s * 1000);
  assert.match(said, /^ad break over: no end came/);
  const stood = new Tracker();
  stood.metadata(read(adStart(0)), 0, 0);
  assert.strictEqual(stood.time(0, (62 + LATE_S) * 1000), null, "a player standing still a minute past it is still covered");
  assert.match(stood.time(0, (62 + LATE_S) * 1000 + 1), /^ad break over/);
});

test("the mark on the video says the time left, the ad's place and when the break began", () => {
  const t = new Tracker();
  t.metadata(read(adStart(0)), 5000, 0);
  assert.deepStrictEqual(JSON.parse(t.mark()), { left: 62, position: 1, of: 3, roll: "midroll", since: 5000 });
  const unknown = new Tracker();
  unknown.metadata(read(adStart(0, { "X-TV-TWITCH-AD-POD-FILLED-DURATION": "" })), 0, 0);
  assert.strictEqual(JSON.parse(unknown.mark()).left, null, "no length given: no count");
});

test("the same ad's marker again changes nothing; another break's first ad starts the count afresh", () => {
  const t = new Tracker();
  t.metadata(read(adStart(0, { ID: "a" })), 0, 0);
  for (let s = 1; s <= 20; s++) t.time(s, s * 1000);
  assert.strictEqual(t.metadata(read(adStart(0, { ID: "a" })), 21000, 20), null);
  assert.strictEqual(t.left(), 42);
  // (Twitch's player went on to a new stream, a fresh pre-roll, without the old break's end)
  t.metadata(read(adStart(0, { ID: "b", "X-TV-TWITCH-AD-ROLL-TYPE": "PREROLL" })), 22000, 0);
  assert.strictEqual(t.left(), 62, "the new break's whole length");
  assert.strictEqual(t.ad.since, 22000);
  assert.strictEqual(t.ad.roll, "preroll");
});

test("a pause of the viewer's doesn't count towards letting an ad go; one of the player's own does", () => {
  const t = new Tracker();
  t.metadata(read(adStart(0)), 0, 0);
  t.time(0, 1000, true);
  assert.strictEqual(t.time(0, (62 + LATE_S) * 1000 + 5000, true), null, "paused by the viewer: still covered");
  t.time(0, (62 + LATE_S) * 1000 + 6000, false);
  assert.ok(t.ad, "the paused time isn't counted");
  assert.match(t.time(0, (62 + LATE_S) * 1000 + 300000, false), /^ad break over: no end came/);
});

test("a player loaded again during an ad keeps it until the new load plays without one, or names it again", () => {
  const t = new Tracker();
  t.metadata(read(adStart(0, { ID: "a" })), 0, 100);
  for (let s = 1; s <= 10; s++) t.time(100 + s, s * 1000);
  t.reloaded(11000); // (a stall's recovery, say: the same stream)
  t.time(5, 11500);
  t.time(6, 12500);
  assert.ok(t.ad, "still covered while it loads");
  assert.strictEqual(t.metadata(read(adStart(0, { ID: "a" })), 13000, 6), null, "the same ad named again");
  t.time(7, 14000);
  assert.strictEqual(t.left(), 62 - 11, "its count goes on from where it was");
  // another channel's clean stream: over after a few seconds of play
  t.reloaded(20000);
  let said = null;
  for (let s = 1; s <= RELOAD_CLEAN_S + 1 && !said; s++) said = t.time(s, 20000 + s * 1000);
  assert.match(said, /^ad break over: its player loaded the stream again, without the ad/);
});

test("a load that names a later ad of a break (joined mid-break) is an ad, not a clean load", () => {
  const t = new Tracker();
  t.metadata(read(adStart(0, { ID: "a" })), 0, 0);
  t.reloaded(1000);
  t.metadata(read(adStart(1, { ID: "b" })), 1500, 0);
  for (let s = 1; s <= RELOAD_CLEAN_S + 2; s++) t.time(s, 1500 + s * 1000);
  assert.ok(t.ad, "still the break's");
});

test("an ad ends at once when the page goes to another channel, and after a reload that never plays", () => {
  const t = new Tracker();
  t.metadata(read(adStart(0)), 0, 0, "/one");
  assert.match(t.reloaded(1000, "/two"), /^ad break over: the page went to another channel/);
  assert.strictEqual(t.ad, null);
  const stuck = new Tracker();
  stuck.metadata(read(adStart(0)), 0, 0, "/one");
  assert.strictEqual(stuck.reloaded(1000, "/one"), null);
  assert.strictEqual(JSON.parse(stuck.mark()).reloading, true, "the cover says it loads");
  assert.strictEqual(stuck.time(0, 1000 + RELOAD_WAIT_MS), null);
  assert.match(stuck.time(0, 1001 + RELOAD_WAIT_MS), /^ad break over: its player loaded again and didn't play/);
});

test("an ad goes on when the page moves within its channel, and ends when it goes to another", () => {
  assert.strictEqual(channelOf("/One/about"), "one");
  assert.strictEqual(channelOf("/popout/one/player"), "one");
  assert.strictEqual(channelOf("/moderator/one"), "one");
  const t = new Tracker();
  t.metadata(read(adStart(0)), 0, 0, "/one");
  assert.strictEqual(t.reloaded(1000, "/one/videos"), null);
  assert.ok(t.ad);
  assert.match(t.reloaded(2000, "/two"), /another channel/);
});
