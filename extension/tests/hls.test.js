// Twitch's live playlists as the ad blocker reads and rewrites them (lib/hls.js): the ad markers, the lines, the
// list of qualities, a media playlist's segments, the test ad, and the stitcher with its hand back to Twitch.
const test = require("node:test");
const assert = require("node:assert");
const MorHls = require("../lib/hls.js");
const Playlists = require("./playlists.js");

const NATIVE = MorHls.NATIVE;
const H = MorHls;
const parse = MorHls.parseMedia;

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

function count(text, part) {
  return text.split(part).length - 1;
}

// the ad markers

test("a stitched ad's date range is an ad marker", () => {
  assert.ok(MorHls.hasAdTags(Playlists.AD_DATERANGE));
});

test("a cue out is an ad marker", () => {
  assert.ok(MorHls.hasAdTags("#EXT-X-CUE-OUT:30"));
});

test("the session's own markers are no ad markers", () => {
  const line = '#EXT-X-DATERANGE:ID="source-1",CLASS="twitch-stream-source",START-DATE="2026-10-28T12:00:00Z"';
  assert.ok(!MorHls.hasAdTags(line));
  assert.ok(!MorHls.isAdTagLine(line));
});

test("ad tag lines include the cue in and the tracking attributes", () => {
  assert.ok(MorHls.isAdTagLine("#EXT-X-CUE-IN"));
  assert.ok(MorHls.isAdTagLine('#EXT-X-DATERANGE:ID="x",X-TV-TWITCH-AD-URL="https://ads"'));
  assert.ok(!MorHls.isAdTagLine("https://edge.example/stitched-ad/1.ts"));
});

test("suspicious markers find new ad classes and tags", () => {
  const text = "#EXTM3U\n"
    + '#EXT-X-DATERANGE:ID="a",CLASS="twitch-video-ad",START-DATE="2026-10-28T12:00:00Z"\n'
    + "#EXT-X-SPLICE-POINT:1\n"
    + '#EXT-X-DATERANGE:ID="b",CLASS="twitch-stream-source",START-DATE="2026-10-28T12:00:00Z"\n';

  assert.deepStrictEqual([...MorHls.suspiciousMarkers(text)].sort(),
    ['CLASS="twitch-video-ad"', "#EXT-X-SPLICE-POINT"].sort());
});

test("a quartile marker left after its ad is not suspicious", () => {
  const text = '#EXTM3U\n#EXT-X-DATERANGE:ID="q",CLASS="twitch-ad-quartile",START-DATE="2026-10-28T12:00:00Z",'
    + 'X-TV-TWITCH-AD-QUARTILE="2",X-TV-TWITCH-AD-URL="https://ads.example"\n';

  assert.strictEqual(MorHls.suspiciousMarkers(text).length, 0);
  assert.ok(!MorHls.hasAdTags(text));
  assert.ok(MorHls.isAdTagLine(text.split("\n")[1]));
});

test("ad classes match wherever the class stands in the line", () => {
  assert.ok(MorHls.hasAdTags('#EXT-X-DATERANGE:ID="m",CLASS="twitch-maf-ad",START-DATE="2026-10-28T12:00:00Z"'));
  assert.ok(MorHls.hasAdTags('#EXT-X-DATERANGE:CLASS="twitch-maf-ad",ID="m"'));
});

test("the trigger marker every stream carries is no ad", () => {
  const trigger = '#EXT-X-DATERANGE:ID="t",CLASS="twitch-trigger",START-DATE="2026-10-28T12:00:00Z",'
    + 'X-TV-TWITCH-TRIGGER-URL="https://euc13.playlist.ttvnw.net/trigger/x"';
  assert.ok(!MorHls.hasAdTags(trigger));
  assert.ok(!MorHls.isAdTagLine(trigger));
  assert.strictEqual(MorHls.suspiciousMarkers(trigger).length, 0, "nor a marker to report as unknown");
});

test("an ordinary playlist has no suspicious markers", () => {
  assert.strictEqual(MorHls.suspiciousMarkers(Playlists.media("n", 100, "llll", false)
    + '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="x"\n').length, 0);
});

test("ad segment addresses are recognised", () => {
  assert.ok(MorHls.isAdSegmentUrl("https://edge.example/adsquared/1.ts"));
  assert.ok(!MorHls.isAdSegmentUrl("https://edge.example/live/1.ts"));
  // Placeholders are not ads by themselves: Twitch also serves them when a stream hiccups.
  assert.ok(!MorHls.isAdSegmentUrl("https://edge.example/_404/1.ts"));
  assert.ok(MorHls.isPlaceholderUrl("https://edge.example/_404/1.ts"));
  assert.ok(MorHls.isPlaceholderUrl("https://edge.example/processing/1.ts"));
});

test("a cue in left after its ad is not suspicious", () => {
  const text = Playlists.media("n", 100, "llll", false).replace("#EXT-X-VERSION:3\n", "#EXT-X-VERSION:3\n#EXT-X-CUE-IN\n");

  assert.strictEqual(MorHls.suspiciousMarkers(text).length, 0);
});

test("the ad word check gives the same answer every time", () => {
  for (let round = 0; round < 3; round++) {
    assert.ok(MorHls.hasAdWord("EXT-X-TWITCH-AD-BREAK"));
    assert.ok(MorHls.hasAdWord("twitch-maf-ad"));
    assert.ok(!MorHls.hasAdWord("EXT-X-PROGRAM-DATE-TIME"));
    assert.ok(!MorHls.hasAdWord("twitch-session"));
  }
  for (let i = 0; i < 1000; i++) {
    assert.strictEqual(MorHls.hasAdWord(i % 2 === 0 ? "EXT-X-AD-" + i : "EXT-X-OTHER-" + i), i % 2 === 0);
  }
});

// the test ad

test("the newest segments become a stitched ad", () => {
  const playlist = parse(MorHls.fakeAd(Playlists.media("n", 100, "llll", false), 2));

  assert.ok(playlist.hasStitchedAdTags);
  assert.ok(!playlist.segments[0].ad);
  assert.ok(!playlist.segments[1].ad);
  assert.ok(playlist.segments[2].ad);
  assert.ok(playlist.segments[3].ad);
});

test("the test ad looks like a real ad to the blocker", () => {
  const text = MorHls.fakeAd(Playlists.media("n", 100, "llll", false), 4);

  assert.ok(MorHls.hasAdTags(text));
  assert.strictEqual(parse(text).segments.filter((s) => s.ad).length, 4);
  // Nothing unknown to complain about.
  assert.strictEqual(MorHls.suspiciousMarkers(Playlists.media("n", 100, "llll", false)).length, 0);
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

test("a live playlist is read", () => {
  const playlist = parse(Playlists.media("n", 100, "lll", false));

  assert.strictEqual(playlist.mediaSequence, 100);
  assert.strictEqual(playlist.segments.length, 3);
  assert.strictEqual(playlist.segments[2].sequence, 102);
  assert.strictEqual(playlist.segments[1].uri, Playlists.segment("n", 101));
  assert.strictEqual(playlist.segments[1].programDateTime, Playlists.time(101));
  assert.ok(!MorHls.hasAds(playlist));
  assert.ok(playlist.trailer[0].startsWith("#EXT-X-TWITCH-PREFETCH:"));
  assert.ok(playlist.header.includes("#EXT-X-TARGETDURATION:6"));
});

test("a stitched ad's segments are marked", () => {
  const playlist = parse(Playlists.media("n", 100, "llaa", true));

  assert.ok(playlist.hasAdTags);
  assert.ok(MorHls.hasAdSegments(playlist));
  assert.ok(!playlist.segments[1].ad);
  assert.ok(playlist.segments[2].ad);
  assert.ok(playlist.segments[2].discontinuity);
});

test("ad markers without ad segments", () => {
  const playlist = parse(Playlists.media("n", 100, "lll", true));

  assert.ok(MorHls.hasAds(playlist));
  assert.ok(!MorHls.hasAdSegments(playlist));
});

test("untitled segments are not ads when no segment is titled live", () => {
  const playlist = parse("#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:5\n#EXTINF:2.000,\nhttps://e/5.ts\n");

  assert.ok(!playlist.segments[0].ad);
});

test("other markers do not turn segments into ads", () => {
  const text = "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:5\n"
    + '#EXT-X-DATERANGE:ID="t",CLASS="twitch-trigger",START-DATE="2026-10-28T12:00:00Z"\n'
    + "#EXTINF:2.000,live\nhttps://e/5.ts\n#EXTINF:2.000,\nhttps://e/6.ts\n";
  const playlist = parse(text);

  assert.ok(!playlist.hasAdTags, "the trigger marker is no ad marker");
  assert.ok(!MorHls.hasAdSegments(playlist));
});

test("segments not titled live are ads while a stitched ad is announced", () => {
  const text = "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:5\n" + Playlists.AD_DATERANGE + "\n"
    + "#EXTINF:2.000,live\nhttps://e/5.ts\n#EXTINF:2.000,Amazon|1\nhttps://e/6.ts\n";

  assert.ok(parse(text).segments[1].ad);
});

test("a playlist of only ads is all ads", () => {
  const playlist = parse(Playlists.media("n", 100, "aa", true));

  assert.ok(playlist.segments[0].ad);
  assert.ok(playlist.segments[1].ad);
});

test("the init segment applies to every segment", () => {
  const playlist = parse(Playlists.withInitSegment(Playlists.media("n", 100, "lll", false), "n"));

  assert.strictEqual(playlist.segments[0].map, Playlists.map("n"));
  assert.strictEqual(playlist.segments[2].map, Playlists.map("n"));
  assert.ok(!playlist.header.includes(Playlists.map("n")));
  assert.ok(!playlist.segments[0].tags.includes(Playlists.map("n")));
});

test("relative addresses are made whole against the playlist's address", () => {
  const text = '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.000,live\nseg/1.mp4\n'
    + "#EXT-X-TWITCH-PREFETCH:seg/2.mp4\n";
  const playlist = parse(text, "https://w.example/v1/playlist/abc.m3u8");

  assert.strictEqual(playlist.segments[0].uri, "https://w.example/v1/playlist/seg/1.mp4");
  assert.strictEqual(playlist.segments[0].map, '#EXT-X-MAP:URI="https://w.example/v1/playlist/init.mp4"');
  assert.strictEqual(playlist.trailer[0], "#EXT-X-TWITCH-PREFETCH:https://w.example/v1/playlist/seg/2.mp4");
});

test("whole addresses are kept", () => {
  const playlist = parse(Playlists.media("n", 100, "l", false), "https://other.example/x.m3u8");

  assert.strictEqual(playlist.segments[0].uri, Playlists.segment("n", 100));
});

test("an ad segment's address makes it an ad, whatever its title", () => {
  const playlist = parse("#EXTM3U\n#EXTINF:2.000,live\nhttps://e/adsquared/1.ts\n");

  assert.ok(playlist.segments[0].ad);
});

test("Twitch's times are read to the millisecond", () => {
  const next = random(7);
  const fractions = ["", ".4", ".43", ".434", ".4345", ".123456789"];
  for (let i = 0; i < 20000; i++) {
    // 1900 to 2200, leap years and month ends included.
    const seconds = -2208988800 + Math.floor(next() * 9467280000);
    const fraction = fractions[i % fractions.length];
    const text = new Date(seconds * 1000).toISOString().replace(".000Z", fraction + "Z");
    const expected = seconds * 1000 + Number((fraction.slice(1) + "000").slice(0, 3));
    assert.strictEqual(MorHls.parseTime(text), expected, text);
  }
});

test("other time formats still work, and what is no time is unknown", () => {
  assert.strictEqual(MorHls.parseTime("2026-11-09T11:25:59.434+02:00"), Date.parse("2026-11-09T09:25:59.434Z"));
  assert.strictEqual(MorHls.parseTime("not a time"), MorHls.UNKNOWN_TIME);
});

// Twitch's own playlist handed on: its numbers shifted after a break, its prefetch hints held back only ahead of one

test("numbers are shifted, nothing else", () => {
  const text = "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:100\n#EXT-X-DISCONTINUITY-SEQUENCE:2\n#EXTINF:2.000,live\nhttps://e/1.ts\n"
    + '#EXT-X-PART:DURATION=0.5,URI="https://e/1.0.ts"\n#EXT-X-RENDITION-REPORT:URI="x.m3u8",LAST-MSN=104\n';
  const out = MorHls.shifted(text, -3, 1);
  assert.strictEqual(out, "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:97\n#EXT-X-DISCONTINUITY-SEQUENCE:3\n#EXTINF:2.000,live\nhttps://e/1.ts\n"
    + '#EXT-X-PART:DURATION=0.5,URI="https://e/1.0.ts"\n#EXT-X-RENDITION-REPORT:URI="x.m3u8",LAST-MSN=101\n');
  assert.ok(MorHls.shifted("#EXT-X-MEDIA-SEQUENCE:5\nx\n", 0, 2).startsWith("#EXT-X-MEDIA-SEQUENCE:5\n#EXT-X-DISCONTINUITY-SEQUENCE:2\n"),
    "no discontinuity sequence given: one is added after the media sequence");
  assert.strictEqual(MorHls.shifted(text, 0, 0), text, "nothing to shift");
});

test("a break is ahead only when it starts after the newest segment", () => {
  const newest = Playlists.time(104);
  const at = Playlists.AD_DATERANGE.replace("2026-10-28T12:00:00.000Z", "2026-10-28T12:03:28.000Z"); // = 104
  const after = Playlists.AD_DATERANGE.replace("2026-10-28T12:00:00.000Z", "2026-10-28T12:03:29.500Z");
  assert.ok(!MorHls.breakAhead(at, newest), "begun: its ad segments say so themselves");
  assert.ok(MorHls.breakAhead(after, newest));
  assert.ok(MorHls.breakAhead(Playlists.AD_DATERANGE + "\n" + after, newest), "a past marker and a future one");
  assert.ok(!MorHls.breakAhead('#EXT-X-DATERANGE:ID="a",CLASS="twitch-stitched-ad"', newest), "no start date");
  assert.ok(!MorHls.breakAhead(after, MorHls.UNKNOWN_TIME), "no time to compare with");
});

test("ad markers go, but parts and hints stay", () => {
  const text = "#EXTM3U\n" + Playlists.AD_DATERANGE + "\n#EXTINF:2.000,live\nhttps://e/1.ts\n"
    + '#EXT-X-PART:DURATION=0.5,URI="https://e/2.0.ts"\n#EXT-X-TWITCH-PREFETCH:https://e/2.ts\n';
  const out = MorHls.withoutAdTags(text, false);
  assert.ok(!out.includes("stitched-ad"));
  assert.ok(out.includes("#EXT-X-PART:") && out.includes("#EXT-X-TWITCH-PREFETCH:"));
  assert.ok(!MorHls.withoutAdTags(text, true).includes("#EXT-X-TWITCH-PREFETCH:"));
});

test("a trigger marker alone leaves the playlist byte for byte", () => {
  // Twitch's session trigger, there all stream long: not an ad, so the playlist goes on as Twitch sent it.
  const text = "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:2337\n"
    + '#EXT-X-DATERANGE:ID="trigger-1",CLASS="twitch-trigger",START-DATE="2026-11-24T18:39:57.109Z",'
    + 'END-ON-NEXT=YES,X-TV-TWITCH-TRIGGER-URL="https://euc13.playlist.ttvnw.net/trigger/x"\n'
    + "#EXTINF:2.000,live\nhttps://e/1.ts\n#EXT-X-TWITCH-PREFETCH:https://e/2.ts\n";
  assert.strictEqual(MorHls.withoutAdTags(text, false), text);
  // a maf-ad marker (an ad cue the player would act on) still goes
  const maf = text + '#EXT-X-DATERANGE:ID="m",CLASS="twitch-maf-ad",START-DATE="2026-11-24T18:40:00.000Z"\n';
  assert.ok(!MorHls.withoutAdTags(maf, false).includes("twitch-maf-ad"));
  assert.ok(MorHls.withoutAdTags(maf, false).includes("twitch-trigger"));
});

// the stitcher

// A stitcher and a way to give it a playlist's text.
function stitching() {
  const stitcher = new MorHls.Stitcher();
  return { stitcher, process: (text, source) => stitcher.process(parse(text), text, source) };
}

test("a clean playlist goes through untouched", () => {
  const { stitcher, process } = stitching();
  const text = Playlists.media("n", 100, "llll", false);

  assert.strictEqual(process(text, NATIVE), text);
  assert.ok(!stitcher.rewriting);
});

test("ad segments and markers are taken out", () => {
  const { stitcher, process } = stitching();
  process(Playlists.media("n", 100, "llll", false), NATIVE);
  const out = process(Playlists.media("n", 102, "llaa", true), NATIVE);

  assert.ok(out.includes("#EXT-X-MEDIA-SEQUENCE:102\n"));
  assert.ok(out.includes(Playlists.segment("n", 103)));
  assert.ok(!out.includes("/ads/"));
  assert.ok(!out.includes("stitched-ad"));
  assert.ok(!out.includes("#EXT-X-TWITCH-PREFETCH"));
  assert.ok(stitcher.rewriting);
});

test("a playlist of only segments the player had, older than its newest, gets the last playlist again", () => {
  const { process } = stitching();
  process(Playlists.media("n", 100, "llll", false), NATIVE);
  const last = process(Playlists.media("n", 102, "llaa", true), NATIVE);
  const out = process(Playlists.media("n", 101, "llaa", true), NATIVE); // (a window that went back a segment)
  assert.strictEqual(out, last, "never one that goes backwards");
});

test("live content after ads continues the sequence", () => {
  const { process } = stitching();
  process(Playlists.media("n", 100, "llll", false), NATIVE);
  process(Playlists.media("n", 102, "llaa", true), NATIVE);
  const out = process(Playlists.media("n", 104, "aall", true), NATIVE);

  assert.ok(out.includes("#EXT-X-MEDIA-SEQUENCE:104\n"));
  assert.ok(out.includes("#EXT-X-DISCONTINUITY\n#EXT-X-PROGRAM-DATE-TIME"));
  const first = out.indexOf(Playlists.segment("n", 106));
  const second = out.indexOf(Playlists.segment("n", 107));
  assert.ok(first > 0 && second > first);
});

test("the discontinuity sequence counts the discontinuities that slid out", () => {
  const { process } = stitching();
  process(Playlists.media("n", 100, "llll", false), NATIVE);
  process(Playlists.media("n", 102, "llaa", true), NATIVE);
  process(Playlists.media("n", 104, "aall", true), NATIVE);
  const out = process(Playlists.media("n", 108, "ll", false), NATIVE);

  assert.ok(out.includes("#EXT-X-MEDIA-SEQUENCE:106\n"));
  assert.ok(out.includes("#EXT-X-DISCONTINUITY-SEQUENCE:1\n"));
  assert.ok(!out.includes("#EXT-X-DISCONTINUITY\n"));
});

test("switching to a backup skips content already played", () => {
  const { process } = stitching();
  process(Playlists.media("n", 100, "llll", false), NATIVE);
  // The backup has other segment addresses but covers the same moments in time.
  const out = process(Playlists.media("b", 101, "llll", false), "backup:popout");

  assert.ok(out.includes("#EXT-X-MEDIA-SEQUENCE:104\n"));
  assert.ok(out.includes("#EXT-X-DISCONTINUITY\n"));
  assert.ok(out.includes(Playlists.segment("b", 104)));
  assert.ok(!out.includes(Playlists.segment("b", 103)));
});

test("a backup's numbers stay the same from poll to poll", () => {
  const { process } = stitching();
  process(Playlists.media("n", 100, "llll", false), NATIVE);
  process(Playlists.media("b", 101, "llll", false), "backup:popout");
  const out = process(Playlists.media("b", 102, "llll", false), "backup:popout");

  assert.ok(out.includes("#EXT-X-MEDIA-SEQUENCE:104\n"));
  assert.ok(out.includes(Playlists.segment("b", 104)));
  assert.ok(out.includes(Playlists.segment("b", 105)));
});

test("the last playlist is given again when nothing new can be played", () => {
  const { process } = stitching();
  process(Playlists.media("n", 100, "llll", false), NATIVE);
  const stripped = process(Playlists.media("n", 102, "llaa", true), NATIVE);
  const out = process(Playlists.media("n", 104, "aaaa", true), NATIVE);

  assert.strictEqual(out, stripped);
});

test("the init segment stays when its first segment is skipped", () => {
  const { process } = stitching();
  process(Playlists.withInitSegment(Playlists.media("n", 100, "llll", false), "n"), NATIVE);
  // The backup's first segments overlap what was played and are skipped, but its init segment is still needed.
  const out = process(Playlists.withInitSegment(Playlists.media("b", 101, "llll", false), "b"), "backup:popout");

  const map = out.indexOf(Playlists.map("b"));
  const segment = out.indexOf(Playlists.segment("b", 104));
  assert.ok(map > 0 && map < segment);
  assert.ok(!out.includes(Playlists.map("n")));
});

test("the init segment is given again when switching back to Twitch's playlist", () => {
  const { process } = stitching();
  process(Playlists.withInitSegment(Playlists.media("n", 100, "llll", false), "n"), NATIVE);
  process(Playlists.withInitSegment(Playlists.media("b", 101, "llll", false), "b"), "backup:popout");
  const out = process(Playlists.withInitSegment(Playlists.media("n", 103, "llll", false), "n"), NATIVE);

  assert.ok(out.includes(Playlists.map("n")));
  assert.ok(out.indexOf(Playlists.map("n")) < out.indexOf(Playlists.segment("n", 105)));
});

test("a late clock does not stall the stream for good", () => {
  const { process } = stitching();
  process(Playlists.media("n", 100, "llll", false), NATIVE);
  // A backup whose times lag far behind: every segment looks already played.
  const lagging = Playlists.media("b", 50, "llll", false);
  const first = process(lagging, "backup:autoplay");
  process(lagging, "backup:autoplay");
  process(lagging, "backup:autoplay");
  const out = process(lagging, "backup:autoplay");

  assert.ok(!first.includes(Playlists.segment("b", 53)));
  assert.ok(out.includes(Playlists.segment("b", 53)));
});

test("the prefetch hints stay when the rewritten playlist is clean", () => {
  const { process } = stitching();
  process(Playlists.media("n", 100, "llll", false), NATIVE);
  process(Playlists.media("n", 102, "llaa", true), NATIVE);
  const out = process(Playlists.media("n", 106, "llll", false), NATIVE);

  assert.ok(out.includes("#EXT-X-TWITCH-PREFETCH:"));
});

test("old segments are forgotten on streams without ads", () => {
  const { stitcher, process } = stitching();
  // A day without ads would otherwise remember every segment address the stream ever had.
  for (let sequence = 100; sequence < 5100; sequence++) {
    process(Playlists.media("n", sequence, "llll", false), NATIVE);
  }

  assert.ok(stitcher.sequenceByUri.size <= 1210, "remembered " + stitcher.sequenceByUri.size);
  assert.ok(!stitcher.rewriting);
  // The newest segments are still known, so a stream that moves servers is still recognised.
  assert.ok(stitcher.recognises(parse(Playlists.media("n", 5099, "llll", false))));
});

test("many ad segments do not add a discontinuity where there is none", () => {
  const { process } = stitching();
  process(Playlists.media("n", 100, "llll", false), NATIVE);
  // A long ad: 600 different ad segments seen, the most the stitcher remembers.
  for (let sequence = 104; sequence <= 700; sequence++) {
    process(Playlists.media("n", sequence, "aaaa", true), NATIVE);
  }
  // One more new ad segment goes past that limit, as live content comes back (705).
  process(Playlists.media("n", 701, "aaaal", true), NATIVE);
  const next = process(Playlists.media("n", 702, "aaall", true), NATIVE);

  // Ad segments 702 to 704 were seen before: only 705 starts after a cut, 706 simply follows it.
  assert.ok(next.includes(Playlists.segment("n", 706)));
  assert.strictEqual(count(next, "#EXT-X-DISCONTINUITY\n"), 1);
});

// a backup whose clock lags the stream's: let through after a few polls, without playing its window again

test("only a lagging backup's newest segment comes through after the wait", () => {
  const { process } = stitching();
  // the break begins: the stream's own segments up to 101
  process(Playlists.media("n", 100, "llaa", true), NATIVE);
  // the backup's segments are all from before that moment, three polls running
  for (let i = 0; i < 3; i++) process(Playlists.media("b", 96, "llll", false), "backup");
  const out = process(Playlists.media("b", 97, "llll", false), "backup");

  assert.ok(out.includes(Playlists.segment("b", 100)), "its newest, so playback goes on");
  assert.ok(!out.includes(Playlists.segment("b", 97)), "not its whole window (played already)");
  // and from there it goes by that backup's clock: its next segment follows at once, no new wait
  assert.ok(process(Playlists.media("b", 98, "llll", false), "backup").includes(Playlists.segment("b", 101)));
});

test("a new break starts the wait to hand back again", () => {
  const { stitcher, process } = stitching();
  process(Playlists.media("n", 100, "llaa", true), NATIVE);
  const clean = Playlists.media("x", 500, "llll", false); // nothing the player has: not ready
  for (let i = 0; i < MorHls.HAND_BACK_MAX_WAITS - 2; i++) {
    assert.ok(!stitcher.readyToHandBack(parse(clean)));
  }
  process(Playlists.media("n", 104, "llaa", true), NATIVE); // another break
  for (let i = 0; i < 5; i++) {
    assert.ok(!stitcher.readyToHandBack(parse(clean)), "the wait counts from the new break");
  }
});

test("a lagging backup's clock doesn't let Twitch's playlist play again", () => {
  const { process } = stitching();
  process(Playlists.media("n", 100, "llaa", true), NATIVE);
  process(Playlists.media("b1", 102, "llll", false), "b1"); // one backup serves up to 105
  // another lags behind, and is let through after the wait
  for (let i = 0; i < 3; i++) process(Playlists.media("b2", 96, "llll", false), "b2");
  process(Playlists.media("b2", 97, "llll", false), "b2");
  // Twitch's own playlist again: up to 105 was shown already, by the first backup
  const out = process(Playlists.media("n", 102, "llll", false), NATIVE);
  assert.ok(!out.includes(Playlists.segment("n", 104)), "not played twice");
});

test("a lagging backup's clock is forgotten when its break ends", () => {
  const { stitcher, process } = stitching();
  process(Playlists.media("n", 100, "llaa", true), NATIVE);
  for (let i = 0; i < 3; i++) process(Playlists.media("b", 96, "llll", false), "backup");
  process(Playlists.media("b", 97, "llll", false), "backup"); // let through: its clock at 100
  // the break ends: Twitch's own playlist takes over and plays on to 130
  for (let at = 101; at <= 127; at++) {
    const own = Playlists.media("n", at, "llll", false);
    const parsed = parse(own);
    if (stitcher.rewriting && stitcher.readyToHandBack(parsed)) stitcher.passThrough(parsed, own);
    else if (stitcher.rewriting) stitcher.process(parsed, own, NATIVE);
    else stitcher.passThrough(parsed, own);
  }
  // the next break, with the same backup: what Twitch's playlist already played isn't played again
  process(Playlists.media("n", 128, "llaa", true), NATIVE);
  const out = process(Playlists.media("b", 120, "llll", false), "backup");
  assert.ok(!out.includes(Playlists.segment("b", 121)));
});

test("an ad handed on mid-stitch keeps its markers, carried to the next segment served when theirs is left out", () => {
  const stitcher = new H.Stitcher();
  stitcher.passThrough(H.parseMedia(Playlists.media("n", 100, "llll", false)), Playlists.media("n", 100, "llll", false));
  const copy = Playlists.media("c", 102, "llll", false);
  stitcher.process(H.parseMedia(copy), copy, "copy:x");
  // Twitch's playlist with the ad's marker on a segment the player has had from the copy already (left out)
  const text = Playlists.media("n", 104, "llla", true);
  const out = stitcher.process(H.parseMedia(text), text, H.NATIVE, true);
  assert.ok(out.includes("/ads/n107.ts"), "the ad goes on");
  assert.ok(out.includes('CLASS="twitch-stitched-ad"'), "its marker with it");
  assert.ok(out.indexOf('CLASS="twitch-stitched-ad"') < out.indexOf("/ads/n107.ts"));
});

test("a tag given for the first new segment waits for one when the playlist brings none, then stays with it", () => {
  const stitcher = new H.Stitcher();
  const text = Playlists.media("n", 100, "llll", false);
  stitcher.passThrough(H.parseMedia(text), text);
  const tag = '#EXT-X-DATERANGE:ID="x",CLASS="twitch-stream-source",START-DATE="2026-10-28T12:00:00.000Z",X-TV-TWITCH-STREAM-SOURCE="live"';
  const behind = Playlists.media("c", 100, "llll", false); // (nothing newer than what was served)
  assert.ok(!stitcher.process(H.parseMedia(behind), behind, "copy:x", false, tag).includes(tag));
  const next = Playlists.media("c", 101, "llll", false);
  const out = stitcher.process(H.parseMedia(next), next, "copy:x");
  assert.ok(out.indexOf(tag) >= 0 && out.indexOf(tag) < out.indexOf("/c/104.ts"));
  const later = Playlists.media("c", 102, "llll", false);
  assert.ok(stitcher.process(H.parseMedia(later), later, "copy:x").includes(tag), "kept while its segment is served");
});

test("tags waiting for a new segment can be taken back", () => {
  const stitcher = new H.Stitcher();
  stitcher.pendingTags.push("#A", '#EXT-X-DATERANGE:ID="b",CLASS="twitch-stream-source",X-TV-TWITCH-STREAM-SOURCE="live"');
  assert.strictEqual(stitcher.dropPending((tag) => tag.includes("twitch-stream-source")), 1);
  assert.deepStrictEqual(stitcher.pendingTags, ["#A"]);
});
