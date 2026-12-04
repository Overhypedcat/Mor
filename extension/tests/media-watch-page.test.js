// content/media-watch.js in a fake Twitch page: its wrapper around the page's SourceBuffer.appendBuffer must hand
// every piece on as it is (the page's own `this`, return value and errors) whatever it makes of it, and its summary
// must go on when a buffer it knew was taken away.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function box(type, ...parts) {
  const body = Buffer.concat(parts.map((p) => Buffer.from(p)));
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
}
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const zeros = (n) => Buffer.alloc(n);
function init(kind, track = 1) {
  const tkhd = box("tkhd", zeros(4), zeros(8), u32(track), zeros(60));
  const mdhd = box("mdhd", zeros(4), zeros(8), u32(1000), zeros(8));
  const hdlr = box("hdlr", zeros(4), zeros(4), Buffer.from(kind, "latin1"), zeros(12));
  return Buffer.concat([box("ftyp", Buffer.from("iso6")), box("moov", box("trak", tkhd, box("mdia", mdhd, hdlr)))]);
}
// A piece: [track, ms] for each of its tracks (one track 1 piece when given a number).
function media(...tracks) {
  if (typeof tracks[0] === "number") tracks = [[1, tracks[0]]];
  const trafs = tracks.map(([track, ms]) => box("traf", box("tfhd", zeros(4), u32(track)), box("tfdt", zeros(4), u32(ms))));
  return Buffer.concat([box("moof", ...trafs), box("mdat", zeros(8))]);
}

function load() {
  const appended = [];
  const notes = [];
  const intervals = [];
  class SourceBuffer {
    constructor(name) { this.name = name; this.removed = false; }
    get buffered() {
      if (this.removed) throw new Error("InvalidStateError: removed from its MediaSource");
      return { length: 1, start: () => 0, end: () => 4 };
    }
  }
  SourceBuffer.prototype.appendBuffer = function (data) {
    if (data.byteLength === 0) throw new Error("QuotaExceededError");
    appended.push([this.name, data.byteLength]);
    return "the page's own answer";
  };
  const page = { SourceBuffer, Uint8Array };
  const context = {
    window: { wrappedJSObject: page },
    exportFunction: (fn, target, { defineAs }) => { target[defineAs] = fn; },
    browser: { runtime: { sendMessage: (m) => { notes.push(m.text); return Promise.resolve(); } } },
    document: { querySelectorAll: () => [], addEventListener: () => {} },
    HTMLVideoElement: class {},
    setInterval: (fn) => intervals.push(fn),
    Date, Uint8Array, Math, String, Map, Error, console,
  };
  vm.createContext(context);
  for (const file of ["../lib/mp4.js", "../content/media-watch.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, file), "utf8"), context, { filename: file });
  }
  return { page, appended, notes, intervals, SourceBuffer };
}

test("every piece reaches the page's own appendBuffer, with its this, its answer and its errors", () => {
  const { page, appended } = load();
  const sound = new page.SourceBuffer("sound");
  assert.strictEqual(sound.appendBuffer(new Uint8Array(init("soun"))), "the page's own answer");
  assert.strictEqual(sound.appendBuffer(new Uint8Array(media(2000)).subarray(0)), "the page's own answer");
  assert.throws(() => sound.appendBuffer(new Uint8Array(0)), /QuotaExceededError/, "the page's error, unchanged");
  const junk = new Uint8Array([0, 0, 0, 1, 9, 9, 9, 9, 1, 2, 3]);
  assert.strictEqual(sound.appendBuffer(junk.buffer), "the page's own answer", "a piece it can't read goes on too");
  assert.deepStrictEqual(appended, [["sound", init("soun").length], ["sound", media(2000).length], ["sound", 11]]);
});

test("the summary goes on, and leaves out a buffer taken away from its MediaSource", () => {
  const { page, notes, intervals } = load();
  const sound = new page.SourceBuffer("sound");
  const picture = new page.SourceBuffer("picture");
  sound.appendBuffer(new Uint8Array(init("soun")));
  picture.appendBuffer(new Uint8Array(init("vide")));
  sound.appendBuffer(new Uint8Array(media(1000)));
  picture.appendBuffer(new Uint8Array(media(1000)));
  intervals[0]();
  assert.match(notes.at(-1), /sound buffered 0\.00-4\.00; picture buffered 0\.00-4\.00$/);
  picture.removed = true; // (the player started again with sound only)
  sound.appendBuffer(new Uint8Array(media(2000)));
  assert.doesNotThrow(() => intervals[0]());
  assert.match(notes.at(-1), /sound buffered 0\.00-4\.00$/);
  // (and its last piece isn't compared with the sound's any more: that would show them apart when they aren't)
  assert.match(notes.at(-1), /newest pieces sound 2\.000 picture -; sound buffered/);
  assert.ok(!notes.at(-1).includes("sound-picture"), notes.at(-1));
});

test("a piece carrying more than one track is read on its buffer's own track", () => {
  const { page, notes, intervals } = load();
  const sound = new page.SourceBuffer("sound");
  const picture = new page.SourceBuffer("picture");
  sound.appendBuffer(new Uint8Array(init("soun", 1)));
  picture.appendBuffer(new Uint8Array(init("vide", 2)));
  sound.appendBuffer(new Uint8Array(media([1, 1000])));
  picture.appendBuffer(new Uint8Array(media([1, 5000], [2, 1000]))); // (another track's piece first)
  intervals[0]();
  assert.match(notes.at(-1), /newest pieces sound 1\.000 picture 1\.000 \(sound-picture \+0\.000 s\)/);
});

test("a player started again with new buffers isn't compared with its old ones", () => {
  const { page, notes, intervals } = load();
  const [oldSound, oldPicture, sound, picture] = ["s0", "p0", "s1", "p1"].map((n) => new page.SourceBuffer(n));
  oldSound.appendBuffer(new Uint8Array(init("soun")));
  oldPicture.appendBuffer(new Uint8Array(init("vide")));
  oldSound.appendBuffer(new Uint8Array(media(500000)));
  oldPicture.appendBuffer(new Uint8Array(media(500000)));
  sound.appendBuffer(new Uint8Array(init("soun"))); // (no piece yet)
  picture.appendBuffer(new Uint8Array(init("vide")));
  picture.appendBuffer(new Uint8Array(media(10000)));
  intervals[0]();
  assert.match(notes.at(-1), /newest pieces sound - picture 10\.000/);
  assert.ok(!notes.at(-1).includes("sound-picture"), notes.at(-1));
});

test("another player's buffers on the page don't take the watched one's place", () => {
  const { page, notes, intervals } = load();
  const [sound, picture, preview] = ["s", "p", "preview"].map((n) => new page.SourceBuffer(n));
  sound.appendBuffer(new Uint8Array(init("soun")));
  picture.appendBuffer(new Uint8Array(init("vide")));
  preview.appendBuffer(new Uint8Array(init("vide"))); // (a preview starting elsewhere on the page)
  sound.appendBuffer(new Uint8Array(media(4000)));
  picture.appendBuffer(new Uint8Array(media(4000)));
  intervals[0]();
  assert.match(notes.at(-1), /newest pieces sound 4\.000 picture 4\.000 \(sound-picture \+0\.000 s\)/);
});
