// The ad blocker (background/adblock.js): which playlists it looks at, what it hands the player during an ad
// (the ad-free stream of another player type, or the ad cut out), how a break ends, a stream moving to another
// playlist server, other players' playlists, the access tokens, and what it says it is doing (status).
const { test, afterEach } = require("node:test");
const assert = require("node:assert");
const MorAdblock = require("../background/adblock.js");
const Playlists = require("./playlists.js");

const MASTER_URL = "https://usher.ttvnw.net/api/v2/channel/hls/SomeChannel.m3u8"
  + "?allow_source=true&token=app-token&sig=app-sig&player_backend=mediaplayer";
const NATIVE_1080 = "https://weaver.example/native-1080.m3u8";
const NATIVE_720 = "https://weaver.example/native-720.m3u8";
const PREVIEW_VARIANT = "https://video-weaver.example.hls.ttvnw.net/v1/playlist/preview.m3u8";
const { COPY_TYPES, PROVEN_MS, WARM_READ_MS, PROBLEMS, BANNER_MS, PROBLEM_KEPT_MS } = MorAdblock;
const media = Playlists.media;
const segment = Playlists.segment;

// Every timer a test started (the blocker's, the slow answers', the pauses): stopped when the test ends, so
// none outlives it.
const running = new Set();

function startTimer(run, ms) {
  const timer = setTimeout(() => {
    running.delete(timer);
    run();
  }, ms);
  running.add(timer);
  return timer;
}

function stopTimer(timer) {
  clearTimeout(timer);
  running.delete(timer);
}

afterEach(() => {
  for (const timer of running) clearTimeout(timer);
  running.clear();
});

const timers = { setTimeout: startTimer, clearTimeout: stopTimer };

function pause(ms) {
  return new Promise((resolve) => startTimer(resolve, ms));
}

// Waits ms, or fails as soon as the request is given up.
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error("given up"));
    const timer = startTimer(resolve, ms);
    if (signal) {
      signal.addEventListener("abort", () => {
        stopTimer(timer);
        reject(new Error("given up"));
      }, { once: true });
    }
  });
}

// Answers requests whose address (or POST body) contains a registered key, the first registered first.
class FakeHttp {
  constructor() {
    this.getResponses = new Map();
    this.postResponses = new Map();
    this.requests = [];
    this.delays = new Map(); // requests whose address (or body) contains a key take this many milliseconds
    this.crashes = []; // requests whose address (or body) contains one of these throw instead of answering
  }

  get(url, signal) {
    this.requests.push("GET " + url);
    return this.find(this.getResponses, url, signal);
  }

  post(url, headers, body, signal) {
    // (an ask made logged out, as another device, is told apart in its platform: "anon-android")
    if (headers && headers["X-Device-Id"] !== "device") body = body.replace('"platform":"', '"platform":"anon-');
    this.requests.push("POST " + body);
    return this.find(this.postResponses, body, signal);
  }

  count(prefix) {
    return this.requests.filter((request) => request.startsWith(prefix)).length;
  }

  find(responses, key, signal) {
    for (const crash of this.crashes) {
      if (key.includes(crash)) throw new Error("crash for " + crash);
    }
    let wait = 0;
    for (const [part, ms] of this.delays) if (key.includes(part)) wait += ms;
    return (async () => {
      if (wait > 0) await delay(wait, signal);
      for (const [part, body] of responses) {
        if (key.includes(part)) return { status: 200, body };
      }
      throw new Error("No fake response for " + key);
    })();
  }
}

// A backup type's name in addresses ("site@android" -> "site-android"), and what its token ask's body says.
const slug = (type) => type.replace("@", "-");
function asked(type) {
  const { playerType, platform, anon } = MorAdblock.typeParts(type);
  return '"playerType":"' + playerType + '","platform":"' + (anon ? "anon-" : "") + platform + '"';
}

function tokenResponse(playerType) {
  return '{"data":{"streamPlaybackAccessToken":{"value":"{\\"player_type\\":\\"' + playerType
    + '\\"}","signature":"sig-' + playerType + '","__typename":"PlaybackAccessToken"}}}';
}

// A tab's blocker with a clock the test moves, and what it told along the way: notices holds "blocking 1080p"
// (the banner naming the ad-free stream's quality), "blocking" (the ad cut out) and "over" (a break counted).
function tab() {
  const c = { now: 1000000, http: new FakeHttp(), notices: [], lines: [], changes: 0, detailed: false, blocked: 0 };
  let banner = null;
  let breaks = 0;
  c.blocker = new MorAdblock.Blocker({
    http: c.http,
    clock: () => c.now,
    timers,
    deviceId: "device",
    prewarm: false, // (the copies are asked for by warm(), unless a test is about asking them ahead)
    log: (line) => c.lines.push(line),
    blocked: () => { c.blocked += 1; },
    detailed: () => c.detailed,
    changed: () => {
      c.changes += 1;
      const status = c.blocker.status();
      if (status.breaks > breaks) {
        c.notices.push("over");
        banner = null;
      }
      breaks = status.breaks;
      if (status.banner !== banner) {
        banner = status.banner;
        if (banner != null) {
          const quality = /^Blocking ads \((.+)\)$/.exec(banner);
          c.notices.push(quality ? "blocking " + quality[1] : "blocking");
        }
      }
    },
  });
  c.poll = (url, body) => c.blocker.process(url, body);
  c.status = () => c.blocker.status();
  c.problems = () => [...c.blocker.problems.keys()];
  c.knows = (url) => c.blocker.sessionsByVariant.has(url);
  c.backupHasAds = (type, ads) => {
    c.http.getResponses.set(slug(type) + "-1080.m3u8", media(slug(type), 101, ads ? "llaa" : "llll", ads));
  };
  return c;
}

// The same with a stream open: its list of qualities read, and every player type's ad-free stream to be had.
async function watching() {
  const c = tab();
  for (const type of COPY_TYPES) {
    c.http.postResponses.set(asked(type), tokenResponse(slug(type)));
    c.http.getResponses.set("sig=sig-" + slug(type) + "&", Playlists.master(
      "https://weaver.example/" + slug(type) + "-1080.m3u8", "https://weaver.example/" + slug(type) + "-720.m3u8"));
  }
  await c.poll(MASTER_URL, Playlists.master(NATIVE_1080, NATIVE_720));
  return c;
}

// Segment addresses to the numbers a playlist gives them.
function numbers(playlist) {
  const out = new Map();
  let next = -1;
  for (const line of playlist.split("\n")) {
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) next = Number(line.slice(22).trim());
    else if (line !== "" && !line.startsWith("#")) out.set(line, next++);
  }
  return out;
}

function newest(playlist) {
  return Math.max(...numbers(playlist).values());
}

function discontinuitySequence(playlist) {
  for (const line of playlist.split("\n")) {
    if (line.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE:")) return Number(line.slice(30).trim());
  }
  return 0;
}

function assertSameNumbers(before, after) {
  const was = numbers(before);
  let shared = 0;
  for (const [uri, number] of numbers(after)) {
    if (!was.has(uri)) continue;
    shared++;
    assert.strictEqual(number, was.get(uri), "segment " + uri);
  }
  assert.ok(shared > 0, "the two playlists share segments");
}

function previewMaster(channel, playerType) {
  return "https://usher.ttvnw.net/api/v2/channel/hls/" + channel + ".m3u8?allow_source=true"
    + "&token=" + encodeURIComponent('{"player_type":"' + playerType + '"}') + "&sig=s";
}

test("only usher and known playlists are looked at", async () => {
  const c = await watching();
  assert.ok(c.blocker.shouldInspect(MASTER_URL));
  assert.ok(c.blocker.shouldInspect(NATIVE_1080 + "?reassign=1"));
  assert.ok(!c.blocker.shouldInspect("https://weaver.example/unknown.m3u8"));
  assert.ok(!c.blocker.shouldInspect("https://edge.example/n/100.ts"));
});

test("only playlists are looked at", async () => {
  const c = await watching();
  assert.ok(!c.blocker.shouldInspect("https://weaver.example/native-1080.ts"));
  assert.ok(!c.blocker.shouldInspect("https://video-edge.example.hls.ttvnw.net/v1/segment/abc.ts"));
  c.blocker.checkRequest("https://usher.ttvnw.net/api/channel/hls/x/segment.ts");
  assert.deepStrictEqual(c.problems(), []);
});

test("the new playlist hosts are recognised", () => {
  assert.ok(MorAdblock.isLiveMediaPlaylist("https://euc11.playlist.ttvnw.net/v1/playlist/CqQH5w.m3u8"));
  assert.ok(MorAdblock.isLiveMediaPlaylist("https://video-weaver.fra05.hls.ttvnw.net/v1/playlist/abc.m3u8"));
  assert.ok(!MorAdblock.isLiveMediaPlaylist("https://cbb007b04906.j.cloudfront.hls.ttvnw.net/v1/segment/abc.ts"));
});

test("an usher playlist it doesn't recognise is reported", async () => {
  const c = await watching();
  c.blocker.checkRequest("https://usher.ttvnw.net/api/v3/live/somechannel.m3u8?token=x");
  c.blocker.checkRequest("https://usher.ttvnw.net/vod/123.m3u8");
  c.blocker.checkRequest("https://edge.example/n/100.ts");

  assert.deepStrictEqual(c.problems(), ["playlist"]);
  assert.strictEqual(c.status().problem, PROBLEMS.playlist.join(" | ")
    + ": https://usher.ttvnw.net/api/v3/live/somechannel.m3u8");
});

test("Twitch's ad server is blocked, and nothing else", () => {
  for (const host of MorAdblock.BLOCKED_HOSTS) assert.ok(MorAdblock.isBlockedHost(host), host);
  assert.ok(MorAdblock.isBlockedHost("ads.twitch.tv"));
  assert.ok(MorAdblock.isBlockedHost("ADS.Twitch.TV"));
  assert.ok(MorAdblock.isBlockedHost("ads.twitch.tv."));
  assert.ok(MorAdblock.isBlockedHost("video.ads.twitch.tv"));
  // where Twitch counts what was watched (channel points and drops go by it)
  assert.ok(!MorAdblock.isBlockedHost("spade.twitch.tv"));
  assert.ok(!MorAdblock.isBlockedHost("twitch.tv"));
  assert.ok(!MorAdblock.isBlockedHost("www.twitch.tv"));
  assert.ok(!MorAdblock.isBlockedHost("gql.twitch.tv"));
  assert.ok(!MorAdblock.isBlockedHost("usher.ttvnw.net"));
  assert.ok(!MorAdblock.isBlockedHost("notads.twitch.tv"));
  assert.ok(!MorAdblock.isBlockedHost("ads.twitch.tv.example.com"));
  assert.ok(!MorAdblock.isBlockedHost(""));
  assert.ok(!MorAdblock.isBlockedHost(null));
});

test("a stream's previews are left alone", async () => {
  const c = await watching();
  const url = "https://usher.ttvnw.net/api/v2/channel/hls/other.m3u8?allow_source=true"
    + "&token=%7B%22channel%22%3A%22other%22%2C%22player_type%22%3A%22mobile-feed%22%7D&sig=s";
  await c.poll(url, Playlists.master(PREVIEW_VARIANT));

  assert.ok(!c.blocker.shouldInspect(PREVIEW_VARIANT));
  assert.ok(!c.blocker.isUnrecognizedLivePlaylist(PREVIEW_VARIANT));
  assert.deepStrictEqual(c.http.requests, []);
  assert.deepStrictEqual(c.notices, []);
});

test("previews on the front page are not a stream being watched", async () => {
  const c = tab();
  await c.poll(previewMaster("other", "mobile-feed"), Playlists.master(PREVIEW_VARIANT));

  assert.ok(!c.blocker.shouldInspect(PREVIEW_VARIANT));
  assert.ok(!c.blocker.isWatching());
});

test("the other preview player types are left alone too", () => {
  const usher = (playerType) => "https://usher.ttvnw.net/x.m3u8?token=%7B%22player_type%22%3A%22" + playerType + "%22%7D";
  assert.ok(MorAdblock.isPreview(usher("autoplay")));
  assert.ok(MorAdblock.isPreview(usher("creator_mode_preview")));
  assert.ok(MorAdblock.isPreview(usher("some_new_preview_player")));
  assert.ok(MorAdblock.isPreview(usher("frontpage")));
  assert.ok(!MorAdblock.isPreview(usher("mobile_player")));
});

test("the player type is read from the token", () => {
  assert.strictEqual(MorAdblock.tokenPlayerType(
    "https://usher.ttvnw.net/x.m3u8?a=1&token=%7B%22player_type%22%3A%22mobile-feed%22%7D&sig=s"), "mobile-feed");
  assert.strictEqual(MorAdblock.tokenPlayerType(MASTER_URL), null);
  assert.strictEqual(MorAdblock.tokenPlayerType("https://usher.ttvnw.net/x.m3u8?token=%E0%A4%A&sig=s"), null);
  assert.ok(!MorAdblock.isPreview("https://usher.ttvnw.net/x.m3u8?token=%7B%22player_type%22%3A%22site%22%7D"));
});

test("many previews don't push out the ones still playing", async () => {
  const c = tab();
  for (let i = 0; i < 600; i++) {
    await c.poll(previewMaster("c" + i, "mobile-feed"),
      Playlists.master("https://video-weaver.example.hls.ttvnw.net/v1/playlist/p" + i + ".m3u8"));
  }

  // Preview 450 was opened before the list filled up: it is kept.
  const recent = "https://video-weaver.example.hls.ttvnw.net/v1/playlist/p450.m3u8";
  assert.ok(!c.blocker.shouldInspect(recent));
  c.blocker.checkRequest(recent);
  assert.deepStrictEqual(c.problems(), []);
  // The oldest ones are the ones dropped.
  assert.ok(c.blocker.shouldInspect("https://video-weaver.example.hls.ttvnw.net/v1/playlist/p0.m3u8"));
});

test("a clean playlist is untouched", async () => {
  const c = await watching();
  const text = media("n", 100, "llll", false);

  assert.strictEqual(await c.poll(NATIVE_1080, text), text);
  assert.deepStrictEqual(c.http.requests, []);
});

test("markers alone are taken out without a search for an ad-free stream", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  const out = await c.poll(NATIVE_1080, media("n", 101, "llll", true));

  assert.ok(!out.includes("stitched-ad"));
  assert.ok(out.includes(segment("n", 104)));
  assert.deepStrictEqual(c.http.requests, []);
});

test("markers alone leave Twitch's playlist as it is but for the markers", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  const marked = media("n", 101, "llll", true);

  const out = await c.poll(NATIVE_1080, marked);

  assert.ok(!out.includes("stitched-ad"), "the player mustn't show its ad screen");
  assert.ok(out.includes("#EXT-X-MEDIA-SEQUENCE:101"), "Twitch's numbering");
  assert.ok(out.includes("#EXT-X-TWITCH-PREFETCH:" + segment("n", 105)),
    "the low latency hint stays: without it one slow playlist stalls the player");
  assert.strictEqual(out, marked.replaceAll(Playlists.AD_DATERANGE + "\n", ""), "nothing else changed");
});

test("a break announced ahead takes the prefetch hints", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  // a stitched break starting after the newest segment (101..104: 12:03:22..12:03:28)
  const ahead = media("n", 101, "llll", false).replaceAll("#EXT-X-TWITCH-ELAPSED-SECS:100.0\n",
    "#EXT-X-TWITCH-ELAPSED-SECS:100.0\n" + Playlists.AD_DATERANGE.replaceAll("2026-10-28T12:00:00.000Z",
      "2026-10-28T12:03:40.000Z") + "\n");

  const out = await c.poll(NATIVE_1080, ahead);

  assert.ok(!out.includes("#EXT-X-TWITCH-PREFETCH"), "its first ad segments mustn't be fetched early");
  assert.ok(out.includes("#EXT-X-MEDIA-SEQUENCE:101"));
});

test("markers without ad segments show no banner", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 101, "llll", true));
  await c.poll(NATIVE_1080, media("n", 102, "llll", false));

  assert.deepStrictEqual(c.notices, []);
  assert.strictEqual(c.status().banner, null);
});

test("markers alone are no break to count", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 101, "llll", true));
  await c.poll(NATIVE_1080, media("n", 102, "llll", false));

  assert.strictEqual(c.status().breaks, 0);
  assert.strictEqual(c.status().activity, MorAdblock.WATCHING);
});

test("a stream's hiccup placeholders are not ads", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  const hiccup = media("n", 101, "llll", false).replaceAll("/n/104.ts", "/_404/104.ts");

  await c.poll(NATIVE_1080, hiccup);

  assert.deepStrictEqual(c.http.requests, []);
  assert.deepStrictEqual(c.notices, []);
});

test("a stream is watched only while it polls", async () => {
  const c = await watching();
  // Only the list of qualities so far: the stream is opening, not playing yet.
  assert.ok(!c.blocker.isWatching());

  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  assert.ok(c.blocker.isWatching());

  c.now += 3000;
  assert.ok(c.blocker.isWatching());

  // Left the stream: no playlist for a while.
  c.now += 4000;
  assert.ok(!c.blocker.isWatching());
});

test("a moved stream is followed while another player is around", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  // another player's playlist, polled together with the stream (blocked on its own, quietly)
  c.now += 300;
  await c.poll("https://euc11.playlist.ttvnw.net/v1/playlist/other.m3u8", media("o", 300, "llll", false));
  // the stream moves: its old address stops, the new one shares its segments
  c.now += 2000;
  const moved = "https://euc12.playlist.ttvnw.net/v1/playlist/moved.m3u8";
  const out = await c.poll(moved, media("n", 101, "llll", false));
  assert.ok(out.includes(segment("n", 104)));
  assert.ok(c.knows(moved), "taken as the stream watched");
  assert.strictEqual(c.blocker.sessionsByVariant.get(moved), c.blocker.sessionsByVariant.get(NATIVE_1080));
  assert.deepStrictEqual(c.problems(), []);
});

test("another player of the same stream isn't taken for it moving", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  const second = "https://euc11.playlist.ttvnw.net/v1/playlist/second.m3u8";

  // Same segments, polled half a second after the stream's own poll: another player of it, on its own.
  c.now += 500;
  const text = media("n", 100, "llll", false);
  assert.strictEqual(await c.poll(second, text), text, "no ad: as Twitch sent it");
  // the stream watched goes on at its own address, untouched by it
  const next = media("n", 101, "llll", false);
  assert.strictEqual(await c.poll(NATIVE_1080, next), next);
});

test("ad markers it doesn't recognise are reported", async () => {
  const c = await watching();
  const changed = media("n", 100, "llll", false).replaceAll("#EXT-X-TWITCH-ELAPSED-SECS:100.0",
    '#EXT-X-DATERANGE:ID="x",CLASS="twitch-video-ad",START-DATE="2026-10-28T12:00:00Z"');

  await c.poll(NATIVE_1080, changed);

  assert.deepStrictEqual(c.problems(), ["markers"]);
  assert.strictEqual(c.status().problem, PROBLEMS.markers.join(" | ") + ': CLASS="twitch-video-ad"');
});

test("only Twitch's changes are called updates", () => {
  assert.strictEqual(PROBLEMS.markers[0], "Needs an update");
  assert.strictEqual(PROBLEMS.playlist[0], "Needs an update");
  assert.ok(!PROBLEMS.backups[0].includes("update"), "the network or Twitch refusing");
  assert.ok(!PROBLEMS.failed[0].includes("update"));
  assert.ok(!PROBLEMS.cover[0].includes("update"));
  assert.ok(!PROBLEMS.restart[0].includes("update") && !PROBLEMS.restarts[0].includes("update"));
  assert.deepStrictEqual(Object.keys(PROBLEMS).sort(), ["backups", "cover", "failed", "markers", "playlist", "restart", "restarts"]);
  for (const [short, story] of Object.values(PROBLEMS)) {
    assert.ok(short.length > 0 && story.length > 0);
    assert.ok(!short.includes(" | ") && !story.includes(" | "), "the separator of the few words and the story");
  }
});

test("a problem goes by itself a while after it last happened", async () => {
  const c = await watching();
  c.blocker.checkRequest("https://usher.ttvnw.net/api/v3/live/somechannel.m3u8");
  assert.ok(c.status().problem.startsWith("Needs an update | "));

  c.now += PROBLEM_KEPT_MS - 1;
  assert.ok(c.status().problem.startsWith("Needs an update | "));

  c.now += 1;
  assert.strictEqual(c.status().problem, null);
  assert.deepStrictEqual(c.problems(), []);
});

test("a problem that keeps happening stays shown", async () => {
  const c = await watching();
  const unknown = "https://usher.ttvnw.net/api/v3/live/somechannel.m3u8";
  c.blocker.checkRequest(unknown);
  const told = c.changes;
  for (let i = 0; i < 5; i++) {
    c.now += 20000;
    c.blocker.checkRequest(unknown);
    assert.ok(c.status().problem.startsWith("Needs an update | "));
  }
  assert.strictEqual(c.changes, told, "the same problem again is nothing new to tell");
  assert.strictEqual(c.blocker.problems.get("playlist").at, c.now);

  // ...and goes a while after the last time.
  c.now += PROBLEM_KEPT_MS - 1;
  assert.ok(c.status().problem.startsWith("Needs an update | "));
  c.now += 1;
  assert.strictEqual(c.status().problem, null);
});

test("a problem is told when it is new or its reason changed", async () => {
  const c = await watching();
  const told = c.changes;
  c.blocker.report("failed", "one reason");
  assert.strictEqual(c.changes, told + 1);
  c.blocker.report("failed", "one reason");
  assert.strictEqual(c.changes, told + 1);
  c.blocker.report("failed", "another reason");
  assert.strictEqual(c.changes, told + 2);
  assert.strictEqual(c.status().problem, PROBLEMS.failed.join(" | ") + ": another reason");
});

test("of two problems the one that happened last is shown, and the other one after it went", async () => {
  const c = await watching();
  c.blocker.report("markers", "a");
  c.now += 10000;
  c.blocker.report("failed", "b");
  assert.strictEqual(c.status().problem, PROBLEMS.failed.join(" | ") + ": b");
  c.now += 10000;
  c.blocker.report("markers", "a"); // happening again: the latest now
  assert.strictEqual(c.status().problem, PROBLEMS.markers.join(" | ") + ": a");

  c.now += PROBLEM_KEPT_MS - 10000; // the other one's time is up
  assert.strictEqual(c.status().problem, PROBLEMS.markers.join(" | ") + ": a");
  assert.deepStrictEqual(c.problems(), ["markers"]);
});

test("a list of qualities with no quality in it is no stream", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  const before = c.status();
  const sessions = c.blocker.sessionsByVariant.size;
  const told = c.changes;

  const offline = "#EXTM3U\n";
  assert.strictEqual(await c.poll("https://usher.ttvnw.net/api/v2/channel/hls/offline.m3u8?token=t&sig=s", offline), offline);

  assert.deepStrictEqual(c.status(), before);
  assert.strictEqual(c.blocker.sessionsByVariant.size, sessions);
  assert.strictEqual(c.changes, told);
});

test("the served line says what the player was given", async () => {
  const c = await watching();
  c.detailed = true;
  const text = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:100\n"
    + "#EXT-X-PROGRAM-DATE-TIME:2026-12-03T23:34:10.000Z\n#EXTINF:2.000,live\nhttps://a/1.ts\n"
    + "#EXT-X-DISCONTINUITY\n#EXT-X-PROGRAM-DATE-TIME:2026-12-03T23:34:12.000Z\n#EXTINF:2.000,live\nhttps://a/2.ts\n"
    + "#EXT-X-TWITCH-PREFETCH:https://a/3.ts\n";

  await c.poll(NATIVE_1080, text);

  assert.ok(c.lines.includes("Served somechannel: numbers 100-101, newest from 23:34:12.000, 1 discontinuities, 1 prefetch"),
    c.lines.join("\n"));
});

test("quality labels", () => {
  assert.strictEqual(MorAdblock.qualityLabel("640x360"), "360p");
  assert.strictEqual(MorAdblock.qualityLabel(null), null);
});

test("the token request asks as a web player for the source quality types", () => {
  const body = MorAdblock.tokenRequestBody("somechannel", "popout");

  assert.ok(body.includes('"login":"somechannel"'));
  assert.ok(body.includes('"playerType":"popout"'));
  assert.ok(body.includes('"platform":"web"'));
  assert.ok(body.includes('"sha256Hash":"'));
  assert.ok(body.includes('"operationName":"PlaybackAccessToken"'));
});

test("the token request for the autoplay stream asks as the platform that stream is made for", () => {
  assert.ok(MorAdblock.tokenRequestBody("somechannel", "autoplay").includes('"platform":"android"'));
});

test("a token whose value is JSON in a string is read", () => {
  const token = MorAdblock.parseToken(tokenResponse("site"));

  assert.strictEqual(token.value, '{"player_type":"site"}');
  assert.strictEqual(token.signature, "sig-site");
});

test("a missing token is null", () => {
  assert.strictEqual(MorAdblock.parseToken('{"errors":[{"message":"server error"}]}'), null);
  assert.strictEqual(MorAdblock.parseToken('{"data":{"streamPlaybackAccessToken":null}}'), null);
  assert.strictEqual(MorAdblock.parseToken("<html>bad gateway</html>"), null);
});

test("the usher address gets the other token and keeps its other parameters", () => {
  const token = MorAdblock.parseToken(tokenResponse("site"));
  const url = MorAdblock.usherUrl("https://usher.ttvnw.net/api/v2/channel/hls/x.m3u8?token=old&a=1&sig=old", token);

  assert.strictEqual(url, "https://usher.ttvnw.net/api/v2/channel/hls/x.m3u8?a=1&sig=sig-site"
    + "&token=%7B%22player_type%22%3A%22site%22%7D");
});

test("a list of qualities naming a playlist the player is on adds its other qualities to that stream", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  const stream = c.blocker.sessionsByVariant.get(NATIVE_1080);
  const added = "https://weaver.example/native-480.m3u8";
  await c.poll(MASTER_URL, Playlists.master(NATIVE_1080, added));
  assert.strictEqual(c.blocker.sessionsByVariant.get(NATIVE_1080), stream);
  assert.strictEqual(c.blocker.sessionsByVariant.get(added), stream); // one numbering for all of them
  assert.strictEqual(stream.variants.length, 3);
});

test("a list of qualities naming playlists of two streams of the channel goes to the one played last", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  const first = c.blocker.sessionsByVariant.get(NATIVE_1080);
  const again = "https://weaver.example/again-1080.m3u8";
  c.now += 1000;
  await c.poll(MASTER_URL, Playlists.master(again));
  c.now += 1000;
  await c.poll(again, media("r", 300, "llll", false));
  const second = c.blocker.sessionsByVariant.get(again);
  assert.notStrictEqual(second, first);
  await c.poll(MASTER_URL, Playlists.master(again, NATIVE_1080)); // the newer stream named first, the older last
  assert.strictEqual(c.blocker.sessionsByVariant.get(again), second);
  assert.strictEqual(c.blocker.sessionsByVariant.get(NATIVE_1080), second);
  const third = "https://weaver.example/third-1080.m3u8";
  await c.poll(MASTER_URL, Playlists.master(third)); // and with the older one named first
  c.now += 1000;
  await c.poll(third, media("t", 500, "llll", false));
  const newest = c.blocker.sessionsByVariant.get(third);
  assert.notStrictEqual(newest, second);
  await c.poll(MASTER_URL, Playlists.master(again, third));
  assert.strictEqual(c.blocker.sessionsByVariant.get(again), newest);
});

test("a player that couldn't be started again is said in the hub, and goes when one is", async () => {
  const c = await watching();
  c.blocker.restarted(false, "Twitch's player wasn't found");
  assert.match(c.status().problem, /^Sound may lag \| .*: Twitch's player wasn't found$/);
  c.blocker.restarted(true, null, "pause/play");
  assert.strictEqual(c.status().problem, null);
  assert.ok(c.lines.includes("Twitch's player's sound put back in step (pause/play)"));
});

// A break answered with the ad-free copy (site), from a clean poll at `at` to its end two polls later.
async function copiedBreak(c, at) {
  await c.poll(NATIVE_1080, media("n", at, "llll", false));
  await c.poll(NATIVE_1080, media("n", at + 2, "llaa", true));
  await c.poll(NATIVE_1080, media("n", at + 6, "llll", false));
  await c.poll(NATIVE_1080, media("n", at + 7, "llll", false));
}

test("a restart that didn't happen is tried again with growing waits, its notice staying until one does", async () => {
  const c = await watching();
  let restarts = 0;
  c.blocker.restart = () => { restarts += 1; };
  c.blocker.restarted(false, "Twitch's player wasn't found");
  c.now += 60000; // (a minute: longer than other problems are kept)
  assert.match(c.status().problem, /^Sound may lag \| .*wasn't found$/);
  await pause(2100);
  assert.strictEqual(restarts, 1, "tried again after 2 s");
  c.blocker.restarted(false, "Twitch's player wasn't found");
  await pause(2100);
  assert.strictEqual(restarts, 1, "the next after 4 s, not 2");
  await pause(2100);
  assert.strictEqual(restarts, 2);
  c.blocker.restarted(true, null, "setSrc");
  assert.strictEqual(c.status().problem, null);
  await pause(8200);
  assert.strictEqual(restarts, 2, "no more tries once it worked");
});

test("a new stream in the player ends the tries and the notice: it started afresh", async () => {
  const c = await watching();
  let restarts = 0;
  c.blocker.restart = () => { restarts += 1; };
  c.blocker.restarted(false, "Twitch's player wasn't found");
  await c.poll(MASTER_URL.replace(/somechannel/i, "Another"), Playlists.master(NATIVE_1080, NATIVE_720));
  assert.strictEqual(c.status().problem, null);
  await pause(2100);
  assert.strictEqual(restarts, 0);
});

test("a backup type names its player type and platform; autoplay is always asked as Android", () => {
  const body = (type) => JSON.parse(MorAdblock.tokenRequestBody("chan", type)).variables;
  assert.deepStrictEqual([body("site@android").playerType, body("site@android").platform], ["site", "android"]);
  assert.deepStrictEqual([body("picture-by-picture@android").playerType, body("picture-by-picture@android").platform],
    ["picture-by-picture", "android"]);
  assert.strictEqual(body("site").platform, "web");
  assert.strictEqual(body("autoplay").platform, "android");
  assert.strictEqual(COPY_TYPES[0], "site@android~anon", "the full-quality copy is the one wanted most");
  assert.ok(COPY_TYPES.every((type) => MorAdblock.typeParts(type).anon), "every copy is asked logged out");
});

test("a token ask carries Twitch's web client id and a device id, nothing else", () => {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(MorAdblock.tokenHeaders("mine"))), { "Client-ID": "kimne78kx3ncx6brgo4mv6wki5h1ko",
    "X-Device-Id": "mine", "Content-Type": "text/plain;charset=UTF-8" });
});

test("a token's view of the ask is said without the user's id, address or device", () => {
  const value = JSON.stringify({ user_id: 123456, user_ip: "1.2.3.4", device_id: "dev", show_ads: true, server_ads: true,
    hide_ads: false, turbo: false, subscriber: false, player_type: "site", platform: "android" });
  const said = MorAdblock.describeToken(value);
  assert.strictEqual(said, "logged in, show_ads true, server_ads true, hide_ads false, turbo false, subscriber false, as site/android");
  assert.ok(!said.includes("123456") && !said.includes("1.2.3.4") && !said.includes("dev,"));
  assert.match(MorAdblock.describeToken(JSON.stringify({ user_id: null, player_type: "embed", platform: "web" })), /^logged out, show_ads -/);
  assert.strictEqual(MorAdblock.describeToken("{"), "unreadable");
});

// breaks: the ad goes to Twitch's player (covered on the page) unless a copy proved free of it

// The stream's copies asked for (as the stream loads), each answering with the playlist the test sets.
async function warm(c) {
  const session = c.blocker.sessionsByVariant.get(NATIVE_1080);
  for (const type of COPY_TYPES) c.blocker.askCopy(session, type, c.now);
  await Promise.all([...session.copies.values()].map((copy) => copy.asking));
  return session;
}

// A copy's playlist at the stream's moment: sequence first, kinds as in Playlists.media.
function copyIs(c, type, first, kinds) {
  c.http.getResponses.set(slug(type) + "-1080.m3u8", media(slug(type), first, kinds, kinds.includes("a")));
}

// Polls every 2 s from sequence first on, the stream's playlist made by kinds(i) (i: polls so far); -> the outputs.
async function polls(c, first, count, kinds, beforeEach = () => {}) {
  const outs = [];
  for (let i = 0; i < count; i++) {
    beforeEach(i);
    outs.push(await c.poll(NATIVE_1080, media("n", first + i, kinds(i), kinds(i).includes("a"))));
    await pause(0); // (the copies' reads started by the poll come in)
    c.now += 2000;
  }
  return outs;
}

test("a stitched ad with no copy goes to Twitch's player as Twitch sent it, its markers kept, and the hub says why", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  const text = media("n", 101, "llla", true);
  const out = await c.poll(NATIVE_1080, text);
  assert.strictEqual(out, text, "untouched: Twitch's player knows it plays an ad, and the page covers it");
  assert.strictEqual(c.status().activity, MorAdblock.AD_PLAYED);
  assert.match(c.status().problem, /^No ad-free feed \| .*no other feed of the stream could be had/);
  assert.strictEqual(c.status().banner, null, "nothing on the player but the page's cover");
  assert.ok(c.lines.some((line) => /^Ad break on somechannel/.test(line)));
});

test("an ad behind the stream's newest segment is no break: played or passed by, it goes as Twitch sent it", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  // (a player loaded into a pre-roll whose stream has gone on after it, or ad segments its player skipped)
  const text = media("n", 101, "aall", true);
  assert.strictEqual(await c.poll(NATIVE_1080, text), text, "its markers kept: they are what its player goes by");
  assert.strictEqual(c.status().activity, MorAdblock.WATCHING);
  assert.ok(!c.lines.some((line) => line.startsWith("Ad break on")));
});

test("the copies are asked for logged out as the stream loads, then read every so often, every poll in a break", async () => {
  const c = await watching();
  await warm(c);
  for (const type of COPY_TYPES) {
    assert.strictEqual(c.http.count("POST") >= 1 && c.http.requests.some((r) => r.startsWith("POST") && r.includes(asked(type))), true, type);
    copyIs(c, type, 100, "llll");
  }
  const reads = () => c.http.requests.filter((r) => r.startsWith("GET") && r.includes("-1080.m3u8") && !r.includes("native")).length;
  await polls(c, 100, 5, () => "llll"); // 8 s: one read of each
  assert.strictEqual(reads(), COPY_TYPES.length);
  c.now += WARM_READ_MS;
  await polls(c, 105, 1, () => "llll");
  assert.strictEqual(reads(), 2 * COPY_TYPES.length, "read again after WARM_READ_MS");
  await polls(c, 106, 3, () => "llla");
  assert.strictEqual(reads(), 5 * COPY_TYPES.length, "every poll in a break");
});

test("a copy free of the ad for PROVEN_MS of the break plays in its place, telling Twitch's player the stream is back", async () => {
  const c = await watching();
  await warm(c);
  copyIs(c, "site@android~anon", 100, "llll");
  copyIs(c, "picture-by-picture@android~anon", 100, "llaa");
  copyIs(c, "autoplay~anon", 100, "llaa");
  const polled = PROVEN_MS / 2000 + 3; // (proven on a read of the poll before; its first new segment the poll after)
  // (its first read in the break has the ad: Twitch's player gets the ad first, so the copy has to tell it the stream is back)
  const outs = await polls(c, 100, polled, () => "llla", (i) => copyIs(c, "site@android~anon", 100 + i, i === 0 ? "llla" : "llll"));
  const first = outs.findIndex((out) => out.includes("/site-android~anon/"));
  assert.ok(first > 0, "a copy plays once proven: " + c.lines.join("\n"));
  for (const out of outs.slice(0, first)) assert.ok(out.includes("/ads/") && out.includes("twitch-stitched-ad"), "the ad before");
  const playing = outs[first];
  assert.ok(!playing.includes("twitch-stitched-ad"), "the ad's markers gone with it");
  assert.match(playing, /CLASS="twitch-stream-source",START-DATE="[^"]+",X-TV-TWITCH-STREAM-SOURCE="live"/,
    "its first segment marked as the stream back: Twitch's player ends its ad");
  assert.deepStrictEqual(c.notices.slice(-1), ["blocking 1080p"]);
  assert.ok(c.lines.some((line) => /^Copy site@android~anon of somechannel free of the ad \d+ s into the break/.test(line)));
  // the break ends: counted as blocked, Twitch's player paused and played so its sound is in step
  let restarts = 0;
  c.blocker.restart = () => { restarts += 1; };
  await polls(c, 100 + polled, 3, () => "llll");
  assert.strictEqual(c.status().breaks, 1);
  assert.strictEqual(restarts, 1);
});

test("a copy read clean in the break plays at once; when it gets the ad, Twitch's own ad goes on, covered", async () => {
  const c = await watching();
  await warm(c);
  for (const type of COPY_TYPES) copyIs(c, type, 100, "llll");
  // (as in the user's logs: clean for a few seconds into the break, then the ad as well)
  const outs = await polls(c, 100, 10, () => "llla", (i) => {
    for (const type of COPY_TYPES) copyIs(c, type, 100 + i, i > 0 && i < 4 ? "llll" : "llla");
  });
  assert.ok(!outs[0].includes("anon"), "the first poll: the copies have the ad");
  assert.ok(outs.slice(1, 3).some((out) => out.includes("anon")), "a copy read clean in the break plays at once");
  assert.ok(outs.slice(5).every((out) => !out.includes("anon")), "once the copies have the ad: Twitch's own, covered");
  assert.ok(c.lines.some((line) => /^Copy site@android~anon of somechannel has the ad as well, \d+ s into the break/.test(line)));
  assert.match(c.status().problem, /Twitch's other feeds of the stream have the ad as well/);
  await polls(c, 110, 2, () => "llll");
  assert.strictEqual(c.status().breaks, 0, "not counted as blocked: it ended covered");
  assert.strictEqual(c.status().activity, MorAdblock.LAST_COVERED, "said in the past once it's over");
});

test("a copy playing that gets the ad hands the player the ad numbered on, its markers kept", async () => {
  const c = await watching();
  await warm(c);
  for (const type of COPY_TYPES) copyIs(c, type, 100, "llll");
  const outs = await polls(c, 100, 12, () => "llla", (i) => {
    copyIs(c, "site@android~anon", 100 + i, i > 0 && i < 9 ? "llll" : "llla");
    copyIs(c, "picture-by-picture@android~anon", 100 + i, "llla");
    copyIs(c, "autoplay~anon", 100 + i, "llla");
  });
  const used = outs.findIndex((out) => out.includes("/site-android~anon/"));
  assert.ok(used > 0 && used < 9);
  const back = outs.findIndex((out) => out.includes('X-TV-TWITCH-STREAM-SOURCE="live"'));
  assert.ok(back >= used, "the player was told the stream is back on the copy");
  const again = outs.findIndex((out, i) => i > used && out.includes("/ads/"));
  assert.ok(again > used, "the ad goes to the player again");
  assert.match(outs[again], /ID="stitched-ad-1-mor-again-\d+",CLASS="twitch-stitched-ad"/, "announced again under a new id");
  assert.ok(!outs.slice(again).some((out) => out.includes('X-TV-TWITCH-STREAM-SOURCE="live"')), "no stream-back on the ad");
  assert.ok(!outs.slice(again).join("").includes('ID="stitched-ad-1"'), "its own markers, dated at the break's start, not carried on");
  const after = outs[outs.length - 1];
  assert.ok(after.includes("/ads/"));
  assert.ok(newest(after) > newest(outs[used]), "numbers go on");
  assert.ok(c.lines.some((line) => line.startsWith("The copy got the ad as well")));
});

test("a copy that can't be read twice is asked for afresh", async () => {
  const c = await watching();
  const session = await warm(c);
  const before = c.http.count("POST");
  await polls(c, 100, 1, () => "llll"); // (no answer set for the copies' playlists: their reads fail)
  c.now += WARM_READ_MS;
  await polls(c, 101, 1, () => "llll");
  assert.ok([...session.copies.values()].every((copy) => copy.master == null), "given up after two failed reads");
  assert.ok(c.lines.some((line) => /^Copy autoplay~anon of somechannel couldn't be read 2 times: asking for it afresh/.test(line)));
  c.now += MorAdblock.COPY_WAIT_MS + 30000;
  await polls(c, 102, 1, () => "llll");
  await pause(0);
  assert.strictEqual(c.http.count("POST"), before + COPY_TYPES.length, "asked for again");
});

test("a break ends after two polls without an ad ahead; a quality left mid-break doesn't hold it open", async () => {
  const c = await watching();
  await polls(c, 100, 2, () => "llla");
  await c.poll(NATIVE_720, media("m", 102, "llla", true)); // (the player switches quality and leaves it)
  c.now += 7000;
  await polls(c, 106, 2, () => "llll");
  assert.ok(c.lines.some((line) => line === "Ad break over on somechannel"));
  assert.strictEqual(c.status().activity, MorAdblock.LAST_COVERED, "its ad played, covered");
});

test("a break whose ad played covered ends without pausing Twitch's player", async () => {
  const c = await watching();
  let restarts = 0;
  c.blocker.restart = () => { restarts += 1; };
  await polls(c, 100, 3, () => "llla");
  await polls(c, 103, 3, () => "llll");
  assert.strictEqual(restarts, 0);
});

test("another player's ad goes as Twitch sent it, with no banner and no break", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  c.now += 400;
  const other = "https://euc11.playlist.ttvnw.net/v1/playlist/other.m3u8";
  const text = media("o", 300, "llaa", true);
  assert.strictEqual(await c.poll(other, text), text);
  assert.strictEqual(c.status().banner, null);
  assert.strictEqual(c.status().activity, MorAdblock.WATCHING);
  assert.ok(!(await c.poll(NATIVE_1080, media("n", 101, "llll", false))).includes("/o/"), "never mixed in");
});

test("a stream moved to another playlist server is followed, its break too", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  const moved = "https://video-weaver.other.hls.ttvnw.net/v1/playlist/moved.m3u8";
  assert.ok(c.blocker.shouldInspect(moved));
  c.now += 3000;
  await c.poll(moved, media("n", 102, "llla", true));
  assert.ok(c.knows(moved));
  assert.strictEqual(c.blocker.sessionsByVariant.get(moved), c.blocker.sessionsByVariant.get(NATIVE_1080));
  assert.ok(c.lines.some((line) => line.startsWith("Ad break on somechannel")));
});

test("a report's snapshot is plain data saying how each stream and its copies stand", async () => {
  const c = await watching();
  await warm(c);
  for (const type of COPY_TYPES) copyIs(c, type, 100, "llll");
  await polls(c, 100, 2, () => "llla");
  const snap = c.blocker.snapshot();
  assert.doesNotThrow(() => JSON.stringify(snap), "plain data");
  const stream = snap.sessions.find((s) => s.channel === "somechannel");
  assert.strictEqual(stream.copies.length, COPY_TYPES.length);
  assert.ok(stream.copies.every((copy) => copy.master && copy.reads[0].cleanForMs >= 0));
  assert.ok(stream.breakAgoMs >= 0);
});

test("the stream-back tag is a DATERANGE Twitch's player reads as the stream being back", () => {
  const tag = MorAdblock.streamBackTag(Date.parse("2026-12-12T10:00:00Z"));
  assert.match(tag, /^#EXT-X-DATERANGE:ID="mor-stream-back-\d+",CLASS="twitch-stream-source",START-DATE="2026-12-12T10:00:00.000Z",X-TV-TWITCH-STREAM-SOURCE="live"$/);
  assert.notStrictEqual(MorAdblock.streamBackTag(0), MorAdblock.streamBackTag(0), "each one its own ID");
});

test("a stream whose player hadn't played when the copies were due has them asked at its next poll, not before", async () => {
  const c = await watching();
  c.blocker.prewarm = true;
  const session = c.blocker.sessionsByVariant.get(NATIVE_1080);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false)); // (at once: flicking through channels asks nothing)
  assert.strictEqual(session.copies.size, 0);
  c.now += 5000; // (a tab opened in the background: its player polls once it's shown)
  await c.poll(NATIVE_1080, media("n", 101, "llll", false));
  assert.deepStrictEqual([...session.copies.keys()].sort(), [...COPY_TYPES].sort());
  assert.ok(c.lines.some((line) => line.startsWith("Asking for copies of somechannel: ")));
});

test("an ad announced again on one quality is announced on another stitched one polled after it, once", async () => {
  const c = await watching();
  await warm(c);
  const both = (first, kinds) => {
    for (const type of COPY_TYPES) {
      copyIs(c, type, first, kinds);
      c.http.getResponses.set(slug(type) + "-720.m3u8", media(slug(type), first, kinds, kinds.includes("a")));
    }
  };
  const poll = async (first, kinds) => {
    const outs = [await c.poll(NATIVE_1080, media("n", first, kinds, kinds.includes("a"))),
      await c.poll(NATIVE_720, media("m", first, kinds, kinds.includes("a")))];
    await pause(0);
    c.now += 2000;
    return outs;
  };
  both(100, "llll");
  for (let i = 0; i < 3; i++) {
    both(100 + i, "llll");
    await poll(100 + i, "llla");
  }
  both(103, "llla"); // (the copies get the ad as well)
  const [first, second] = await poll(103, "llla");
  assert.match(first, /-mor-again-\d+"/, "announced again on the quality polled first");
  assert.match(second, /-mor-again-\d+"/, "and on the other, stitched as well");
  const [, later] = await poll(104, "llla");
  assert.ok(!/-mor-again-/.test(later.split("\n").slice(-6).join("\n")), "not again on its next poll");
});

test("a copy reached by a quality change in the break still tells the player the stream is back", async () => {
  const c = await watching();
  const session = await warm(c);
  const both = (first, kinds) => {
    for (const type of COPY_TYPES) {
      copyIs(c, type, first, kinds);
      c.http.getResponses.set(slug(type) + "-720.m3u8", media(slug(type), first, kinds, kinds.includes("a")));
    }
  };
  both(100, "llll");
  await c.poll(NATIVE_720, media("m", 100, "llll", false)); // (720p played before: its copies are read)
  await pause(0);
  c.now += 2000;
  for (const type of COPY_TYPES) copyIs(c, type, 101, "llla"); // (1080p's copies have it too, then)
  await c.poll(NATIVE_1080, media("n", 101, "llla", true)); // the ad goes to the player on 1080p
  await pause(0);
  both(102, "llll");
  c.now += 2000;
  for (const copy of session.copies.values()) for (const read of copy.reads.values()) read.cleanSince = c.now - 30000;
  session.breakStartedAt = c.now - 20000;
  await c.poll(NATIVE_720, media("m", 102, "llla", true)); // Auto moves the player to 720p
  await pause(0);
  both(104, "llll");
  c.now += 2000;
  const out = await c.poll(NATIVE_720, media("m", 103, "llla", true)); // (the copy's newer pieces come in)
  assert.ok(out.includes("/site-android~anon/"), out);
  assert.ok(out.includes('X-TV-TWITCH-STREAM-SOURCE="live"'), "its ad state, from 1080p, ends");
});

test("an ad announced again: the playlist's newest ad markers under new ids, dated at the moment given", () => {
  const text = media("n", 100, "llla", true)
    + '#EXT-X-DATERANGE:ID="source-1",CLASS="twitch-stream-source",START-DATE="2026-10-28T12:00:00.000Z",X-TV-TWITCH-STREAM-SOURCE="Amazon|123"\n';
  const again = MorAdblock.adAgainTags(text, Date.parse("2026-10-28T12:03:20Z"));
  const [ad, source] = again.split("\n");
  assert.match(ad, /^#EXT-X-DATERANGE:ID="stitched-ad-1-mor-again-\d+",CLASS="twitch-stitched-ad",START-DATE="2026-10-28T12:03:20.000Z",DURATION=30/);
  assert.match(source, /ID="source-1-mor-again-\d+",CLASS="twitch-stream-source",START-DATE="2026-10-28T12:03:20.000Z",X-TV-TWITCH-STREAM-SOURCE="Amazon\|123"/);
  assert.strictEqual(MorAdblock.adAgainTags(media("n", 100, "llll", false), 0), null, "no ad marker: nothing");
  const left = MorAdblock.adAgainTags(text.replace('DURATION=30', 'DURATION=30,X-TV-TWITCH-AD-POD-FILLED-DURATION="62"'), 0, 20.4);
  assert.match(left, /X-TV-TWITCH-AD-POD-FILLED-DURATION="42"/, "what's left of the break");
  assert.match(MorAdblock.adAgainTags(text, 0, 20.4, 62), /CLASS="twitch-stitched-ad".*X-TV-TWITCH-AD-POD-FILLED-DURATION="42"/,
    "a newest marker without the break's length gets the one seen earlier, less what has gone by");
  assert.ok(!/FILLED-DURATION/.test(MorAdblock.adAgainTags(text, 0, 20.4)), "none known: none made up");
  assert.strictEqual(MorAdblock.withTagsAtFirstSegment("#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:2,live\nx.ts\n", "#T"),
    "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#T\n#EXTINF:2,live\nx.ts\n");
});

test("a page that can't follow Twitch's player says so in the hub until a cover works", () => {
  const c = tab();
  c.blocker.report("cover", "no player of Twitch's in its page");
  assert.match(c.status().problem, /^Ads not covered \| Twitch's player couldn't be followed on this page.*: no player of Twitch's in its page$/);
  c.now += 10 * 60000;
  assert.ok(c.status().problem, "it lasts while its cause does");
  c.blocker.coverWorks();
  assert.strictEqual(c.status().problem, null);
});

test("while a copy may still take over, the hub says the ad is covered, not that something failed", async () => {
  const c = await watching();
  await warm(c);
  for (const type of COPY_TYPES) copyIs(c, type, 100, "llll");
  c.http.delays.set("-1080.m3u8", 1200); // (the copies' reads in the break take longer than a poll waits)
  await polls(c, 100, 1, () => "llla", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 100 + i, "llll"); });
  const status = c.status();
  assert.strictEqual(status.problem, null, "a copy being read in the break is no problem");
  assert.strictEqual(status.activity, MorAdblock.AD_PLAYED);
  assert.strictEqual(status.covering, true);
});

test("a covered ad the player restarted away from: the hub stops saying it covers, and the break ends", async () => {
  const c = await watching();
  await polls(c, 100, 2, () => "llla");
  assert.strictEqual(c.status().covering, true);
  // (the player reloads at once: the same stream's list of qualities, new playlists without the ad)
  await c.poll(MASTER_URL, Playlists.master("https://weaver.example/again-1080.m3u8", "https://weaver.example/again-720.m3u8"));
  for (let i = 0; i < 4; i++) {
    c.now += 2000;
    await c.poll("https://weaver.example/again-1080.m3u8", media("r", 110 + i, "llll", false));
  }
  assert.strictEqual(c.status().covering, false, "nothing covered now");
  assert.ok(c.lines.some((line) => line === "Ad break over on somechannel (the player started the stream again)"));
  assert.strictEqual(c.status().activity, MorAdblock.LAST_COVERED);
});

test("the hub says what the cover says: 'No ad-free feed' goes when a feed is being checked, after the line's hold", async () => {
  const c = await watching();
  await polls(c, 100, 1, () => "llla"); // (no copies at all: said)
  assert.match(c.status().problem, /^No ad-free feed/);
  await warm(c);
  for (const type of COPY_TYPES) copyIs(c, type, 101, "llll");
  await polls(c, 101, 1, () => "llla", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 101 + i, "llll"); });
  assert.match(c.status().problem, /^No ad-free feed/, "held: the cover's line hasn't moved yet");
  await polls(c, 102, 2, () => "llla", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 102 + i, "llll"); });
  assert.strictEqual(c.status().problem, null, "a feed plays");
  assert.strictEqual(c.status().cover, MorAdblock.SWITCHING);
});

test("a covered ad on a stream no longer asked for says the break was left", async () => {
  const c = await watching();
  await polls(c, 100, 2, () => "llla");
  c.now += 16000;
  assert.strictEqual(c.status().activity, MorAdblock.BREAK_LEFT);
});

test("an ad announced again in one break isn't carried into the next", () => {
  const session = new MorAdblock.Session("somechannel", MASTER_URL, [], 0);
  Object.assign(session, { markedBack: true, backAt: 5, againTags: "#EXT-X-DATERANGE:ID=\"a-mor-again-1\"" });
  session.resetAfterBreak(null, 1000);
  assert.strictEqual(session.againTags, null);
  assert.strictEqual(session.markedBack, false);
});

// The START-DATE of the marker matching (re), and the date of the segment it's put before.
function markerAndSegmentDate(text, re) {
  const lines = text.split("\n");
  const i = lines.findIndex((line) => re.test(line));
  if (i < 0) return null;
  const date = lines.slice(i + 1).find((line) => line.startsWith("#EXT-X-PROGRAM-DATE-TIME:"));
  return { marker: /START-DATE="([^"]+)"/.exec(lines[i])[1], segment: date && date.slice("#EXT-X-PROGRAM-DATE-TIME:".length) };
}

test("the stream-back and ad-again markers are dated at the segment they're put before, never at an ad before it", async () => {
  const c = await watching();
  await warm(c);
  for (const type of COPY_TYPES) copyIs(c, type, 100, "llll");
  const outs = await polls(c, 100, 8, () => "llla", (i) => {
    for (const type of COPY_TYPES) copyIs(c, type, 100 + i, i > 0 && i < 4 ? "llll" : "llla");
  });
  const back = outs.map((out) => markerAndSegmentDate(out, /ID="mor-stream-back-/)).find(Boolean);
  assert.ok(back, "a copy took over");
  assert.strictEqual(Date.parse(back.marker), Date.parse(back.segment), "the stream is back when the copy's segment plays");
  const again = outs.map((out) => markerAndSegmentDate(out, /-mor-again-\d+"/)).find(Boolean);
  assert.ok(again, "the ad was announced again");
  assert.strictEqual(Date.parse(again.marker), Date.parse(again.segment), "the cover comes back when the ad's segment plays");
  assert.ok(outs.every((out) => !out.includes("@mor-segment-date@")), "no marker left undated");
});

test("a copy that plays from the break's first poll on and then gets the ad: the ad is announced at its own segment", async () => {
  const c = await watching();
  await warm(c);
  for (const type of COPY_TYPES) copyIs(c, type, 100, "llll");
  await polls(c, 98, 2, () => "llll", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 98 + i, "llll"); });
  const outs = await polls(c, 100, 6, () => "llla", (i) => {
    for (const type of COPY_TYPES) copyIs(c, type, 100 + i, i < 3 ? "llll" : "llla");
  });
  assert.ok(outs[0].includes("anon"), "the copy plays from the first poll: Twitch's player never had the ad");
  const again = outs.map((out) => markerAndSegmentDate(out, /-mor-again-\d+"/)).find(Boolean);
  assert.ok(again, "the ad is announced when it reaches the player");
  assert.strictEqual(Date.parse(again.marker), Date.parse(again.segment), "dated at the segment it's on");
  assert.ok(!outs.join("").includes('ID="stitched-ad-1"'), "Twitch's own marker, dated at the break's start, never sent");
});

test("on a break's first poll a copy whose last read had an ad of its own is waited for too, and plays if clean now", async () => {
  const c = await watching();
  await warm(c);
  for (const type of COPY_TYPES) copyIs(c, type, 98, "llla");
  await polls(c, 98, 2, () => "llll", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 98 + i, "llla"); });
  const outs = await polls(c, 100, 1, () => "llla", () => { for (const type of COPY_TYPES) copyIs(c, type, 100, "llll"); });
  assert.ok(outs[0].includes("anon"), "no ad, not even for a poll");
});

test("an ad announced again that hasn't reached a segment yet is taken back when a copy is clean again", async () => {
  const c = await watching();
  await warm(c);
  // (the copies run two segments ahead of Twitch's own playlist: its ad segments are behind what was served)
  const kinds = ["llll", "llll", "llla", "llll", "llll"];
  for (const type of COPY_TYPES) copyIs(c, type, 100, "llll");
  await polls(c, 98, 2, () => "llll", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 100 + i, "llll"); });
  const outs = await polls(c, 100, 5, () => "llla", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 102 + i, kinds[i]); });
  const all = outs.join("\n");
  assert.ok(outs[0].includes("anon"), "a copy from the first poll");
  assert.ok(!all.includes("-mor-again-"), "the ad never reached the player: never announced");
  assert.ok(!all.includes("mor-stream-back"), "nor the stream said to be back");
});

// Twitch's playlist from first with a new ad's own marker on its newest segment.
function withNewAdOnNewest(first, kinds) {
  const text = media("n", first, kinds, true);
  const newest = new Date(Playlists.time(first + kinds.length - 1)).toISOString().replace(".000Z", "Z");
  const marker = '#EXT-X-DATERANGE:ID="stitched-ad-2",CLASS="twitch-stitched-ad",START-DATE="'
    + new Date(Playlists.time(first + kinds.length - 1)).toISOString() + '",DURATION=30';
  return text.replace("#EXT-X-PROGRAM-DATE-TIME:" + newest, marker + "\n#EXT-X-PROGRAM-DATE-TIME:" + newest);
}

test("a new ad whose own marker comes on a segment the player hasn't had is not announced a second time", async () => {
  const c = await watching();
  await warm(c);
  for (const type of COPY_TYPES) copyIs(c, type, 100, "llll");
  await polls(c, 98, 2, () => "llll", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 98 + i, "llll"); });
  await polls(c, 100, 3, () => "llla", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 100 + i, "llll"); });
  for (const type of COPY_TYPES) copyIs(c, type, 103, "llla");
  const out = await c.poll(NATIVE_1080, withNewAdOnNewest(103, "llla"));
  assert.ok(!out.includes("-mor-again-"), "not announced by Mor as well");
  const own = markerAndSegmentDate(out, /ID="stitched-ad-2"/);
  assert.ok(own && Date.parse(own.marker) === Date.parse(own.segment), "Twitch's own, on its own segment");
  assert.ok(!out.includes('ID="stitched-ad-1"'), "the old one, dated at the break's start, not carried on");
});

test("an ad's last segments that come before the next ad's own marker are announced, never left uncovered", async () => {
  const c = await watching();
  await warm(c);
  for (const type of COPY_TYPES) copyIs(c, type, 100, "llll");
  await polls(c, 98, 2, () => "llll", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 98 + i, "llll"); });
  await polls(c, 100, 3, () => "llla", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 100 + i, "llll"); });
  for (const type of COPY_TYPES) copyIs(c, type, 104, "llla");
  // (Twitch's playlist two segments past what was served: ad 1's last segment, then ad 2 with its own marker)
  const out = await c.poll(NATIVE_1080, withNewAdOnNewest(104, "aaaa"));
  const again = markerAndSegmentDate(out, /-mor-again-\d+"/);
  assert.ok(again, "ad 1's segment is announced");
  const lines = out.split("\n");
  const firstAd = lines.findIndex((line) => line.includes("/ads/"));
  assert.ok(lines.findIndex((line) => line.includes("-mor-again-")) < firstAd, "before the first ad segment the player gets");
  assert.match(lines.find((line) => line.includes("-mor-again-")), /ID="stitched-ad-1-mor-again-/, "as ad 1, not ad 2");
  assert.ok(out.includes('ID="stitched-ad-2"'), "ad 2 comes with its own marker");
});

test("an ad announced again still waiting for a segment when the break ends never lands on the live stream", async () => {
  const c = await watching();
  await warm(c);
  // (the copies run two segments ahead of Twitch's own playlist: an ad-again waits for a segment)
  for (const type of COPY_TYPES) copyIs(c, type, 102, "llll");
  await polls(c, 98, 2, () => "llll", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 100 + i, "llll"); });
  await polls(c, 100, 2, () => "llla", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 102 + i, "llll"); });
  const [last] = await polls(c, 102, 1, () => "llla", () => { for (const type of COPY_TYPES) copyIs(c, type, 104, "llla"); });
  assert.ok(!last.includes("-mor-again-"), "waiting: Twitch's playlist has nothing new yet");
  const after = await polls(c, 103, 3, () => "llll");
  assert.ok(after.every((out) => !out.includes("-mor-again-")), "the break is over: never put on the stream");
});

test("an ad announced again after its markers left the window is built from the break's markers seen before", async () => {
  const c = await watching();
  await warm(c);
  for (const type of COPY_TYPES) copyIs(c, type, 100, "llll");
  await polls(c, 98, 2, () => "llll", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 98 + i, "llll"); });
  await polls(c, 100, 3, () => "llla", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 100 + i, "llll"); });
  for (const type of COPY_TYPES) copyIs(c, type, 103, "llla");
  // (Mor knows an ad without a marker only by Twitch's ad server's address)
  const out = await c.poll(NATIVE_1080, media("n", 103, "llla", true).replace(Playlists.AD_DATERANGE + "\n", "")
    .replace("/ads/", "/adsquared/"));
  assert.match(out, /ID="stitched-ad-1-mor-again-\d+",CLASS="twitch-stitched-ad"/);
});

test("the break's length comes from its newest marker at its start, not an older break's still in the window", async () => {
  const c = await watching();
  await warm(c);
  const old = Playlists.AD_DATERANGE.replace('ID="stitched-ad-1"', 'ID="old-ad"') + ',X-TV-TWITCH-AD-POD-FILLED-DURATION="90"';
  // (this break's pod began at its first ad segment, 103)
  const now = Playlists.AD_DATERANGE.replace("2026-10-28T12:00:00.000Z", new Date(Playlists.time(103)).toISOString())
    + ',X-TV-TWITCH-AD-POD-FILLED-DURATION="40"';
  for (const type of COPY_TYPES) copyIs(c, type, 100, "llll");
  await polls(c, 98, 2, () => "llll", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 98 + i, "llll"); });
  const body = (first) => media("n", first, "llla", true).replace(Playlists.AD_DATERANGE, old + "\n" + now);
  for (let i = 0; i < 3; i++) {
    for (const type of COPY_TYPES) copyIs(c, type, 100 + i, "llll");
    await c.poll(NATIVE_1080, body(100 + i));
    await pause(0);
    c.now += 2000;
  }
  for (const type of COPY_TYPES) copyIs(c, type, 103, "llla");
  // (the newest marker in the window now carries no length)
  const out = await c.poll(NATIVE_1080, media("n", 103, "llla", true).replace(Playlists.AD_DATERANGE, old + "\n" + now)
    .replace(',X-TV-TWITCH-AD-POD-FILLED-DURATION="40"', ""));
  assert.match(out, /stitched-ad-1-mor-again-\d+".*X-TV-TWITCH-AD-POD-FILLED-DURATION="34"/, "40 s less the 6 s of the pod gone by the segment it goes on");
});

test("an ad announced again that one quality has put on a segment isn't taken back by another's clean copy", async () => {
  const c = await watching();
  await warm(c);
  // (1080p's copies in step with Twitch's playlist; 720p's run two segments ahead, so its ad-again waits)
  const set = (i, kinds) => {
    for (const type of COPY_TYPES) {
      copyIs(c, type, 100 + i, kinds);
      c.http.getResponses.set(slug(type) + "-720.m3u8", media(slug(type), 102 + i, kinds, kinds.includes("a")));
    }
  };
  const poll = async (i, kinds, sdFirst = false) => {
    set(i, kinds);
    const hd = () => c.poll(NATIVE_1080, media("n", 100 + i, "llla", true));
    const sd = () => c.poll(NATIVE_720, media("m", 100 + i, "llla", true));
    const outs = sdFirst ? [await sd(), await hd()] : [await hd(), await sd()];
    await pause(0);
    c.now += 2000;
    return outs;
  };
  set(-2, "llll");
  await c.poll(NATIVE_1080, media("n", 98, "llll", false));
  await c.poll(NATIVE_720, media("m", 98, "llll", false));
  await pause(0);
  c.now += 2000;
  for (let i = 0; i < 3; i++) await poll(i, "llll");
  const [placed] = await poll(3, "llla");
  assert.match(placed, /-mor-again-\d+"/, "1080p puts it on a segment: the player has it");
  // (720p polled first: its waiting ad-again is taken back, but the player has it from 1080p)
  const outs = [...await poll(4, "llll", true), ...await poll(5, "llll", true)];
  assert.ok(outs.some((out) => out.includes("mor-stream-back")), "so a clean copy again tells it the stream is back");
});

test("a copy read clean before a break whose reads fail in it doesn't take over on its old playlist", async () => {
  const c = await watching();
  await warm(c);
  for (const type of COPY_TYPES) copyIs(c, type, 100, "llll");
  await polls(c, 96, 2, () => "llll", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 96 + i, "llll"); });
  for (const type of COPY_TYPES) c.http.crashes.push(slug(type) + "-1080.m3u8");
  const outs = await polls(c, 98, 2, () => "llla");
  assert.ok(outs.every((out) => !out.includes("anon")), "the ad, covered: nothing read in the break");
});

test("the cover's second line follows the search for an ad-free feed, through to the switch and the break's end", async () => {
  const c = await watching();
  await warm(c);
  for (const type of COPY_TYPES) copyIs(c, type, 100, "llll");
  c.http.delays.set("-1080.m3u8", 1200); // (the copies' reads in the break take longer than a poll waits)
  await polls(c, 100, 1, () => "llla", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 100 + i, "llll"); });
  assert.strictEqual(c.status().cover, "Looking for an ad-free feed", "the copies being read in the break");
  c.http.delays.clear();
  await pause(400); // (the slow reads come in)
  await polls(c, 101, 1, () => "llla", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 101 + i, "llll"); });
  assert.strictEqual(c.status().cover, MorAdblock.SWITCHING, "a copy took over: said until Twitch's player ends its ad");
  await polls(c, 108, 3, () => "llll");
  assert.strictEqual(c.status().cover, null, "the break is over");
});

test("the cover says when no ad-free feed can be had, and why in a few words", async () => {
  const c = await watching();
  await polls(c, 100, 1, () => "llla");
  assert.strictEqual(c.status().cover, "Couldn't get an ad-free feed from Twitch");
  assert.strictEqual(MorAdblock.coverLine("Twitch's other feeds of the stream have the ad as well"),
    "No ad-free feed yet: Twitch's other feeds have the ad too");
  assert.strictEqual(MorAdblock.coverLine("Twitch's other feeds of the stream are still being checked"), "Looking for an ad-free feed");
  assert.strictEqual(MorAdblock.coverLine("something else"), "No ad-free feed: reload the page to look for one");
  c.now += 16000;
  assert.strictEqual(c.status().cover, null, "a stream no longer asked for: nothing said");
});

test("while the copies are still to be asked for (a pre-roll at a stream's start), the cover says it's looking", async () => {
  const c = await watching();
  c.blocker.prewarm = true; // (as in the browser: the copies are asked 4 s after the stream loads)
  await polls(c, 100, 1, () => "llla");
  assert.strictEqual(c.status().cover, "Looking for an ad-free feed");
  assert.strictEqual(c.status().problem, null, "the search has only begun");
});

test("a switch called off is said at once, and a copy asked again doesn't take back 'no ad-free feed yet'", async () => {
  const c = await watching();
  const b = c.blocker;
  b.setCoverLine(MorAdblock.SWITCHING, null);
  b.setCoverLine(MorAdblock.coverLine("Twitch's other feeds of the stream have the ad as well"), "Twitch's other feeds of the stream have the ad as well");
  assert.strictEqual(b.coverLine, "No ad-free feed yet: Twitch's other feeds have the ad too", "not held behind 'switching'");
  await warm(c);
  for (const type of COPY_TYPES) copyIs(c, type, 100, "llla");
  await polls(c, 100, 4, () => "llla", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 100 + i, "llla"); });
  const session = [...new Set(b.sessionsByVariant.values())].find((s) => !s.standalone);
  Object.assign([...session.copies.values()][0], { master: null, asking: new Promise(() => {}) }); // (asked again)
  [...session.copies.values()][0].reads.clear();
  await polls(c, 104, 3, () => "llla", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 104 + i, "llla"); });
  assert.strictEqual(c.status().cover, "No ad-free feed yet: Twitch's other feeds have the ad too");
});

test("one feed answered with the ad while the others are still on their first ask: still looking", async () => {
  const c = await watching();
  await warm(c);
  const session = [...new Set(c.blocker.sessionsByVariant.values())].find((s) => !s.standalone);
  for (const type of COPY_TYPES) copyIs(c, type, 100, "llla");
  Object.assign(session.copies.get(COPY_TYPES[1]), { master: null, answered: false, asking: new Promise(() => {}) });
  session.copies.get(COPY_TYPES[1]).reads.clear();
  await polls(c, 100, 2, () => "llla", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 100 + i, "llla"); });
  assert.strictEqual(c.status().cover, "Looking for an ad-free feed");
  assert.strictEqual(c.status().problem, null);
});

test("every feed refused, then asked again: 'Couldn't get' stays", async () => {
  const c = await watching();
  const b = c.blocker;
  await polls(c, 100, 1, () => "llla");
  const session = [...new Set(b.sessionsByVariant.values())].find((s) => !s.standalone);
  for (const type of COPY_TYPES) {
    session.copies.set(type, { master: null, asking: null, askedAt: c.now, reads: new Map(), answered: true });
  }
  await polls(c, 101, 3, () => "llla");
  assert.strictEqual(c.status().cover, "Couldn't get an ad-free feed from Twitch");
  for (const copy of session.copies.values()) copy.asking = new Promise(() => {});
  await polls(c, 104, 3, () => "llla");
  assert.strictEqual(c.status().cover, "Couldn't get an ad-free feed from Twitch", "asked again: not 'looking'");
  assert.match(c.status().problem, /^No ad-free feed/);
});

test("a copy playing that fails twice while its read is waited on: dropped, no ad blocker failure", async () => {
  const c = await watching();
  await warm(c);
  for (const type of COPY_TYPES) copyIs(c, type, 100, "llll");
  await polls(c, 100, 7, () => "llla", (i) => { for (const type of COPY_TYPES) copyIs(c, type, 100 + i, "llll"); });
  const session = [...new Set(c.blocker.sessionsByVariant.values())].find((s) => !s.standalone);
  const [type] = [...session.serving.values()];
  assert.ok(type, "a copy plays");
  const copy = session.copies.get(type);
  const key = [...copy.reads.keys()][0];
  let finish;
  copy.reads.get(key).work = { done: false, promise: new Promise((resolve) => { finish = resolve; }) };
  setTimeout(() => { copy.master = null; copy.reads.clear(); finish(); }, 0); // (its second failure, meanwhile)
  copy.reads.get(key).at = c.now; // (not due again: this poll only waits on it)
  await c.poll(NATIVE_1080, media("n", 107, "llla", true));
  assert.ok(!c.lines.some((line) => /failed/i.test(line) && /TypeError|Cannot read/.test(line)), c.lines.join("\n"));
  assert.notStrictEqual(session.serving.get(key), type, "the copy that failed isn't served (another proven one may be)");
});
