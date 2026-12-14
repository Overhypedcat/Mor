// Twitch's live playlists as the ad blocker reads them (lib/hls.js): the lines, the list of qualities and the
// quality of another feed that matches the player's, and the test ad.
const test = require("node:test");
const assert = require("node:assert");
const MorHls = require("../lib/hls.js");
const MorAdblock = require("../background/adblock.js");
const Playlists = require("./playlists.js");

// a seeded generator, so a failure can be repeated
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// the test ad

test("the newest segments become a stitched ad, as the ad blocker reads one", () => {
  const plain = Playlists.media("n", 100, "llll", false);
  const text = MorHls.fakeAd(plain, 2);
  assert.deepStrictEqual(MorAdblock.adSegments(text), [Playlists.segment("n", 102), Playlists.segment("n", 103)]);
  assert.deepStrictEqual(MorAdblock.adSegments(plain), []);
});

test("the test ad gives the ad blocker a break with its length", () => {
  const text = MorHls.fakeAd(Playlists.media("n", 100, "llll", false), 2);
  const timing = MorAdblock.adTiming(text);
  assert.strictEqual(timing.podS, 30);
  assert.strictEqual(timing.podStart, Playlists.time(102));
});

test("the test ad is dated at its first segment, with an ad source marker, as Twitch's own", () => {
  const text = MorHls.fakeAd(Playlists.media("n", 100, "llll", false), 2);
  const dates = text.split("\n").filter((l) => l.startsWith("#EXT-X-PROGRAM-DATE-TIME:")).map((l) => l.slice(25));
  const start = /ID="stitched-ad-test",CLASS="twitch-stitched-ad",START-DATE="([^"]+)"/.exec(text)[1];
  assert.strictEqual(Date.parse(start), Date.parse(dates[2]), "the third segment, the first made an ad");
  assert.match(text, new RegExp(`CLASS="twitch-stream-source",START-DATE="${start}",END-ON-NEXT=YES,X-TV-TWITCH-STREAM-SOURCE="Amazon\\|test-ad"`));
  assert.match(text, /X-TV-TWITCH-AD-POD-POSITION="0"/);
});

test("a playlist without live segments gets no test ad", () => {
  const text = "#EXTM3U\n#EXT-X-VERSION:3\n";
  assert.strictEqual(MorHls.fakeAd(text, 3), text);
});

// the lines
// the lines

// What splitting at \r?\n gives, the empty lines at the end dropped (one empty line for empty text).
function splitAtLineBreaks(text) {
  if (text === "") return [""];
  const out = text.split(/\r?\n/);
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out;
}

function sameLines(text) {
  assert.deepStrictEqual(MorHls.lines(text), splitAtLineBreaks(text), JSON.stringify(text));
}

test("lines are split like the regular expression does", () => {
  const cases = ["", "a", "\n", "\n\n", "a\n", "a\r\n", "\r\n", "a\nb", "a\r\nb\r\n", "\na", "\r\na",
    "a\r\r\nb", "a\rb", "a\n\n\nb\n\n", "a\n\r\nb", "\r", "a\r", Playlists.media("n", 100, "llaa", true),
    Playlists.media("n", 100, "llll", false).replaceAll("\n", "\r\n")];
  for (const text of cases) sameLines(text);
});

test("random text is split like the regular expression does", () => {
  const next = random(3);
  const alphabet = ["a", "#", "\r", "\n", " "];
  for (let i = 0; i < 20000; i++) {
    let text = "";
    const length = Math.floor(next() * 12);
    for (let j = 0; j < length; j++) text += alphabet[Math.floor(next() * alphabet.length)];
    sameLines(text);
  }
});

// the list of qualities

test("the qualities are read", () => {
  const variants = MorHls.parseMaster(Playlists.master("https://w.example/a.m3u8", "https://w.example/b.m3u8"));

  assert.strictEqual(variants.length, 2);
  assert.strictEqual(variants[0].resolution, "1920x1080");
  assert.strictEqual(variants[0].frameRate, "60.000");
  assert.strictEqual(variants[0].codecs, "avc1.64002A,mp4a.40.2");
  assert.strictEqual(variants[1].url, "https://w.example/b.m3u8");
});

test("a quality is found by its address, whatever the query", () => {
  const variants = MorHls.parseMaster(Playlists.master("https://w.example/a.m3u8?x=1"));
  assert.strictEqual(MorHls.variantByUrl(variants, "https://w.example/a.m3u8?y=2").resolution, "1920x1080");
  assert.strictEqual(MorHls.variantByUrl(variants, "https://w.example/other.m3u8"), null);
});

test("the same size and frame rate is the closest quality", () => {
  const variants = MorHls.parseMaster("#EXTM3U\n"
    + "#EXT-X-STREAM-INF:RESOLUTION=1280x720,FRAME-RATE=30.000\nhttps://b/720p30.m3u8\n"
    + "#EXT-X-STREAM-INF:RESOLUTION=1280x720,FRAME-RATE=60.000\nhttps://b/720p60.m3u8\n");
  const target = MorHls.parseMaster(
    "#EXT-X-STREAM-INF:RESOLUTION=1280x720,FRAME-RATE=60\nhttps://a/720p60.m3u8\n")[0];

  assert.strictEqual(MorHls.closestVariant(variants, target).url, "https://b/720p60.m3u8");
});

test("without the same size, the closest count of pixels is the closest quality", () => {
  const variants = MorHls.parseMaster("#EXTM3U\n"
    + "#EXT-X-STREAM-INF:RESOLUTION=640x360\nhttps://b/360p.m3u8\n"
    + "#EXT-X-STREAM-INF:RESOLUTION=1280x720\nhttps://b/720p.m3u8\n");
  const target = MorHls.parseMaster(
    "#EXT-X-STREAM-INF:RESOLUTION=1920x1080\nhttps://a/1080p.m3u8\n")[0];

  assert.strictEqual(MorHls.closestVariant(variants, target).url, "https://b/720p.m3u8");
});

test("of two copies of the same quality, the one in the player's own video codec is taken", () => {
  const variants = MorHls.parseMaster("#EXTM3U\n"
    + '#EXT-X-STREAM-INF:RESOLUTION=2560x1440,FRAME-RATE=60.000,CODECS="avc1.64002A,mp4a.40.2"\nhttps://b/1440-avc.m3u8\n'
    + '#EXT-X-STREAM-INF:RESOLUTION=2560x1440,FRAME-RATE=60.000,CODECS="hvc1.2.4.L150,mp4a.40.2"\nhttps://b/1440-hevc.m3u8\n');
  const hevc = MorHls.parseMaster(
    '#EXT-X-STREAM-INF:RESOLUTION=2560x1440,FRAME-RATE=60,CODECS="hev1.2.4.L150,mp4a.40.2"\nhttps://a/1440.m3u8\n')[0];
  assert.strictEqual(MorHls.closestVariant(variants, hevc).url, "https://b/1440-hevc.m3u8");
  const avc = MorHls.parseMaster(
    '#EXT-X-STREAM-INF:RESOLUTION=2560x1440,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2"\nhttps://a/1440.m3u8\n')[0];
  assert.strictEqual(MorHls.closestVariant(variants, avc).url, "https://b/1440-avc.m3u8");
  // (no copy in its codec: the same quality in another is still better than none)
  assert.strictEqual(MorHls.closestVariant(variants.slice(0, 1), hevc).url, "https://b/1440-avc.m3u8");
});

test("sound only matches sound only", () => {
  const variants = MorHls.parseMaster("#EXTM3U\n"
    + "#EXT-X-STREAM-INF:RESOLUTION=640x360\nhttps://b/360p.m3u8\n"
    + '#EXT-X-STREAM-INF:BANDWIDTH=160000,CODECS="mp4a.40.2"\nhttps://b/audio.m3u8\n');
  const target = MorHls.parseMaster(
    "#EXT-X-STREAM-INF:BANDWIDTH=160000\nhttps://a/audio.m3u8\n")[0];

  assert.strictEqual(MorHls.closestVariant(variants, target).url, "https://b/audio.m3u8");
});

// a media playlist
