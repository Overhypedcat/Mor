// What Twitch's player is handed, read back for the ad blocker's log: lib/mp4.js and content/media-watch.js.
const test = require("node:test");
const assert = require("node:assert");
const MorMp4 = require("../lib/mp4.js");
global.MorMp4 = MorMp4;
const { Watch } = require("../content/media-watch.js");

function box(type, ...parts) {
  const body = Buffer.concat(parts.map((p) => Buffer.from(p)));
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
}
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const zeros = (n) => Buffer.alloc(n);

function init(kind, timescale, id = 1) {
  const tkhd = box("tkhd", zeros(4), zeros(8), u32(id), zeros(60));
  const mdhd = box("mdhd", zeros(4), zeros(8), u32(timescale), zeros(8));
  const hdlr = box("hdlr", zeros(4), zeros(4), Buffer.from(kind, "latin1"), zeros(12));
  return box("ftyp", Buffer.from("iso6")).length ? Buffer.concat([box("ftyp", Buffer.from("iso6")),
    box("moov", box("trak", tkhd, box("mdia", mdhd, hdlr)))]) : null;
}

function media(time, id = 1, version = 1) {
  const tfhd = box("tfhd", zeros(4), u32(id));
  const tfdt = version === 1
    ? box("tfdt", Buffer.from([1, 0, 0, 0]), u32(Math.floor(time / 2 ** 32)), u32(time % 2 ** 32))
    : box("tfdt", zeros(4), u32(time));
  return Buffer.concat([box("moof", box("mfhd", zeros(8)), box("traf", tfhd, tfdt)), box("mdat", zeros(16))]);
}

test("an init segment says which track it is and its clock", () => {
  const info = MorMp4.read(new Uint8Array(init("soun", 48000, 2)));
  assert.deepStrictEqual(info.tracks, [{ id: 2, kind: "soun", timescale: 48000 }]);
  assert.deepStrictEqual(info.fragments, []);
});

test("a media segment says where it starts, in 64-bit and 32-bit times", () => {
  const big = 5_000_000_000_123;
  assert.deepStrictEqual(MorMp4.read(new Uint8Array(media(big))).fragments, [{ track: 1, time: big }]);
  assert.deepStrictEqual(MorMp4.read(new Uint8Array(media(90000, 1, 0))).fragments, [{ track: 1, time: 90000 }]);
});

test("a piece cut short or not a box at all says nothing, without throwing", () => {
  const whole = media(1234);
  assert.doesNotThrow(() => MorMp4.read(new Uint8Array(whole.subarray(0, 30))));
  assert.deepStrictEqual(MorMp4.read(new Uint8Array([0, 0, 0, 3, 1, 2, 3, 4])), { tracks: [], fragments: [] });
});

test("sound and picture going out of step shows as a jump on one track", () => {
  const notes = [];
  const watch = new Watch((text) => notes.push(text));
  const sound = {};
  const picture = {};
  watch.init(sound, MorMp4.read(new Uint8Array(init("soun", 1000000))), 0);
  watch.init(picture, MorMp4.read(new Uint8Array(init("vide", 1000000))), 0);
  assert.deepStrictEqual(notes, ["sound track starts (clock 1000000/s)", "picture track starts (clock 1000000/s)"]);
  for (let s = 0; s < 4; s++) {
    watch.media(sound, MorMp4.read(new Uint8Array(media(s * 2000000))), s);
    watch.media(picture, MorMp4.read(new Uint8Array(media(s * 2000000))), s);
  }
  assert.strictEqual(notes.length, 2, "steady pieces say nothing");
  watch.media(picture, MorMp4.read(new Uint8Array(media(12000000))), 5); // picture jumps 6 s ahead
  assert.strictEqual(notes.at(-1), "picture jumps +6.000 s to 12.000 (sound at 6.000)");
  watch.media(sound, MorMp4.read(new Uint8Array(media(5000000))), 6); // sound goes back
  assert.strictEqual(notes.at(-1), "sound jumps -1.000 s to 5.000 (picture at 12.000)");
  assert.deepStrictEqual(watch.tracks(), { sound: 5, picture: 12, apart: -7 });
  assert.ok(watch.active(6) && !watch.active(6 + 5000));
});

test("a player started again keeps only its latest buffers in mind", () => {
  const watch = new Watch(() => {});
  for (let i = 0; i < 20; i++) watch.init({}, MorMp4.read(new Uint8Array(init(i % 2 ? "soun" : "vide", 1000))), i);
  assert.ok(watch.buffers.size <= 6);
});
