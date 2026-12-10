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
const { PLAYER_TYPES, PROBLEMS, BANNER_MS, PROBLEM_KEPT_MS } = MorAdblock;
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
    prewarm: false, // (asked for at a break, unless a test is about asking ahead)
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
  for (const type of PLAYER_TYPES) {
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

// which requests it looks at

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

// previews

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

// a stream without ads, and markers alone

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

// a stitched ad: the ad-free stream of another player type

test("a stitched ad is replaced with the first ad-free stream", async () => {
  const c = await watching();
  c.backupHasAds("site", true);
  c.backupHasAds("popout", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));

  const out = await c.poll(NATIVE_1080, media("n", 102, "llaa", true));

  assert.ok(out.includes(segment("popout", 104)));
  assert.ok(!out.includes("/ads/"));
  assert.ok(c.http.requests.includes("GET https://weaver.example/site-1080.m3u8"));
  // The player's own token is swapped out, its other parameters stay.
  const usher = c.http.requests.find((request) => request.includes("sig-popout")) || "";
  assert.ok(usher.includes("/api/v2/channel/hls/SomeChannel.m3u8?allow_source=true&player_backend=mediaplayer&sig=sig-popout&token="));
  assert.ok(!usher.includes("app-token"));
});

test("later polls reuse the ad-free stream chosen", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  const tokenRequests = c.http.count("POST");

  c.http.getResponses.set("site-1080.m3u8", media("site", 102, "llll", false));
  const out = await c.poll(NATIVE_1080, media("n", 103, "laaa", true));

  assert.strictEqual(c.http.count("POST"), tokenRequests);
  assert.ok(out.includes(segment("site", 105)));
});

test("the source quality is preferred over the autoplay stream when both are ad-free", async () => {
  const c = await watching();
  c.backupHasAds("site", true);
  c.backupHasAds("popout", true);
  c.http.getResponses.set("embed-1080.m3u8", media("embed", 101, "llll", false));
  c.http.getResponses.set("autoplay-1080.m3u8", media("autoplay", 101, "llll", false));
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));

  const out = await c.poll(NATIVE_1080, media("n", 102, "llaa", true));

  assert.ok(out.includes(segment("embed", 104)));
});

test("the ad-free stream matches the quality the player is on", async () => {
  const c = await watching();
  c.http.getResponses.set("site-720.m3u8", media("site720", 101, "llll", false));
  await c.poll(NATIVE_720, media("n", 100, "llll", false));

  const out = await c.poll(NATIVE_720, media("n", 102, "llaa", true));

  assert.ok(out.includes(segment("site720", 104)));
});

test("an ad-free source quality doesn't wait for slower player types", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  c.http.delays.set('"playerType":"autoplay"', 4000);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));

  const start = performance.now();
  const out = await c.poll(NATIVE_1080, media("n", 102, "llaa", true));

  assert.ok(out.includes(segment("site", 104)));
  assert.ok(performance.now() - start < 1500);
});

test("a slow search doesn't hold the player and is used on the next poll", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  c.http.delays.set("site-1080.m3u8", 2500);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));

  const start = performance.now();
  const first = await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  const waited = performance.now() - start;

  assert.ok(waited < 2200, "the player waited " + waited + "ms");
  assert.ok(!first.includes("/site/"));
  assert.ok(!first.includes("/ads/"));

  await pause(2000);
  c.http.delays.clear();
  const second = await c.poll(NATIVE_1080, media("n", 103, "laaa", true));
  assert.ok(second.includes(segment("site", 104)));
});

test("a lower quality ad-free stream is used while a better one is still loading", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  c.http.getResponses.set("autoplay-1080.m3u8", media("autoplay", 101, "llll", false));
  c.http.delays.set("site-1080.m3u8", 3000);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));

  const first = await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.ok(first.includes(segment("autoplay", 104)));

  // The better (source quality) stream arrives later and takes over from its next new segment; moments already
  // shown from the other stream are not repeated.
  await pause(3500);
  c.http.delays.clear();
  c.http.getResponses.set("site-1080.m3u8", media("site", 103, "llll", false));
  const later = await c.poll(NATIVE_1080, media("n", 103, "laaa", true));
  assert.ok(later.includes(segment("site", 105)));
  assert.ok(!later.includes(segment("site", 104)));
});

test("a slow refresh keeps the ad-free stream in use", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));

  c.http.delays.set("site-1080.m3u8", 2500);
  const out = await c.poll(NATIVE_1080, media("n", 103, "laaa", true));

  assert.ok(out.includes(segment("site", 104)));
  assert.ok(!out.includes("/ads/"));
});

test("an ad-free stream that keeps failing to refresh is replaced", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  c.http.getResponses.set("popout-1080.m3u8", media("popout", 103, "llll", false));
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  assert.ok((await c.poll(NATIVE_1080, media("n", 102, "llaa", true))).includes("/site/"));

  // The site stream dies: its last playlist is served once, then another ad-free stream is found.
  c.http.getResponses.delete("site-1080.m3u8");
  const bridged = await c.poll(NATIVE_1080, media("n", 103, "laaa", true));
  assert.ok(bridged.includes(segment("site", 104)));

  const replaced = await c.poll(NATIVE_1080, media("n", 104, "aaaa", true));
  assert.ok(replaced.includes(segment("popout", 106)));
  assert.ok(!replaced.includes("/ads/"));
});

test("slow failing refreshes still count, and the dead ad-free stream is left", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  assert.ok((await c.poll(NATIVE_1080, media("n", 102, "llaa", true))).includes("/site"));
  // From here every refresh of that stream fails, and takes longer than a poll waits for it.
  c.http.getResponses.delete("site-1080.m3u8");
  c.http.delays.set("site-1080.m3u8", 500);
  let out = "";
  for (let poll = 0; (poll < 8 && out.includes("/site")) || poll === 0; poll++) {
    await pause(700);
    c.now += 2000;
    out = await c.poll(NATIVE_1080, media("n", 103 + poll, "llaa", true));
  }
  assert.ok(!out.includes("/site"), "the dead stream is given up, not served for the whole break");
});

test("a player type that failed is skipped for a while", async () => {
  const c = await watching();
  const site = (request) => request.includes('"playerType":"site"') && !request.includes("anon-"); // (asked logged in)
  c.http.postResponses.set('"playerType":"site"', '{"errors":[{"message":"server error"}]}');
  c.backupHasAds("popout", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  c.backupHasAds("popout", true);
  const siteRequests = c.http.requests.filter(site).length;

  await c.poll(NATIVE_1080, media("n", 103, "laaa", true));

  assert.strictEqual(c.http.requests.filter(site).length, siteRequests);
});

// a stitched ad no player type is free of: cut out, the player waits (as Twitch Morphed)

test("when every player type has the ad, it plays covered black with its sound off: the stream doesn't stand still", async () => {
  const c = await watching();
  for (const type of PLAYER_TYPES) c.backupHasAds(type, true);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));

  const out = await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.ok(out.includes("/ads/") && out.includes(segment("n", 103)), out);
  const cover = c.status().cover;
  assert.ok(cover && !cover.held, "covered as an ad that plays (muted), not as a stream that waits");
  assert.strictEqual(c.status().activity, MorAdblock.AD_PLAYED);
  assert.match(c.status().problem, /other players had the ad as well/, "the hub says why the ad plays");
  c.now += 2000;
  const next = await c.poll(NATIVE_1080, media("n", 104, "aaaa", true));
  assert.ok(next.includes("/ads/"), "the ad plays on: the player is never left without anything new");
});

test("the player's label shows from the first poll the picture waits on, and goes with the first that it doesn't", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  c.http.delays.set("PlaybackAccessToken", 3000); // (a search still on its way: the ad held back meanwhile)
  const changes = c.changes;
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.strictEqual(c.status().onPlayer, true, "on the very poll the ad is held back");
  assert.strictEqual(c.status().bannerUntil, c.now + 5000, "paused, the label goes 5 s after the last poll");
  assert.ok(c.changes > changes, "the tab is told at once");
  // a copy turns up: the label goes on that poll, the hub says the copy plays
  c.http.delays.delete("PlaybackAccessToken");
  c.backupHasAds("site@android", false);
  await new Promise((resolve) => setTimeout(resolve, 3200)); // (the slow search over)
  c.now += 5000; // (past the wait between searches)
  await c.poll(NATIVE_1080, media("n", 104, "llaa", true));
  assert.strictEqual(c.status().onPlayer, true, "a copy plays: the player says it blocks the ad");
  assert.match(c.status().banner, /^Blocking ads \(/);
});

test("the player says it blocks ads while a copy plays in the ad's place, and stops with the break", async () => {
  const c = await watching();
  c.backupHasAds("site@android", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  assert.strictEqual(c.status().onPlayer, false, "no label before a break");
  const changes = c.changes;
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.strictEqual(c.status().onPlayer, true);
  assert.match(c.status().banner, /^Blocking ads \(/);
  assert.strictEqual(c.status().bannerUntil, c.now + 5000, "paused, the label goes 5 s after the last poll");
  assert.ok(c.changes > changes, "the tab is told at once");
  c.now += 2000;
  await c.poll(NATIVE_1080, media("n", 104, "llll", false)); // the break over
  assert.strictEqual(c.status().onPlayer, false);
});

test("the player's label goes as soon as the stream plays on, before the break is counted over", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  c.http.delays.set("PlaybackAccessToken", 3000); // (a search still on its way: the ad held back meanwhile)
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.strictEqual(c.status().onPlayer, true);
  const changes = c.changes;
  c.now += 2000;
  await c.poll(NATIVE_1080, media("n", 104, "llll", false)); // the ad gone: the picture moves again
  assert.strictEqual(c.status().onPlayer, false);
  assert.ok(c.changes > changes, "the tab is told at once");
});

test("a pre-roll with no ad-free stream reaches the player, never an empty playlist", async () => {
  const c = await watching();
  for (const type of PLAYER_TYPES) c.backupHasAds(type, true);
  const out = await c.poll(NATIVE_1080, media("n", 0, "aaa", true)); // the stream's very first playlist
  assert.ok(out.includes("/ads/"), out);
  c.now += 2000;
  const next = await c.poll(NATIVE_1080, media("n", 1, "aal", true));
  assert.ok(next.includes(segment("n", 3)) && next.includes("/ads/"), next);
});

test("the ad is held back while a search runs, plays covered once it finds nothing, and a copy found later is played", async () => {
  const c = await watching();
  c.http.delays.set("PlaybackAccessToken", 3000); // every answer takes 3 s
  for (const type of PLAYER_TYPES) c.backupHasAds(type, true);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  const out = await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.ok(!out.includes("/ads/"), "still looking: held back");
  assert.deepStrictEqual(c.problems(), [], "a search running: no problem yet");
  await new Promise((resolve) => setTimeout(resolve, 3200)); // the search ends: nothing ad-free
  c.now += 2000;
  const later = await c.poll(NATIVE_1080, media("n", 104, "aaaa", true));
  assert.ok(later.includes("/ads/"), "nothing ad-free: the ad plays");
  assert.ok(c.status().cover && !c.status().cover.held, "covered, its sound off");
  // the next search (4 s on) finds a copy free of it
  c.backupHasAds("site", false);
  c.now += 4000;
  await c.poll(NATIVE_1080, media("n", 105, "aaaa", true));
  assert.ok(c.lines.includes("Serving site 1920x1080 instead (searched 0ms) on somechannel"));
  // (the copy's segments follow on from the ad the player already has: they come once it is past it)
  c.http.getResponses.set("site-1080.m3u8", media("site", 106, "llll", false));
  c.now += 2000;
  const found = await c.poll(NATIVE_1080, media("n", 107, "aaaa", true));
  assert.ok(found.includes("/site/"), found);
});

test("Twitch isn't flooded with requests while every player type has the ad", async () => {
  const c = await watching();
  for (const type of PLAYER_TYPES) c.backupHasAds(type, true);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  const tokens = c.http.count("POST");
  const requests = c.http.requests.length;

  // The next poll two seconds later: no new search at all.
  c.now += 2000;
  await c.poll(NATIVE_1080, media("n", 103, "laaa", true));
  assert.strictEqual(c.http.requests.length, requests);

  // After the pause (4 s) it searches again, with the tokens it already has.
  c.now += 4000;
  await c.poll(NATIVE_1080, media("n", 104, "aaaa", true));
  assert.strictEqual(c.http.count("POST"), tokens);
  assert.ok(c.http.requests.length > requests);
});

// how a break ends

test("the player gets Twitch's segments again after the break", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));

  const out = await c.poll(NATIVE_1080, media("n", 106, "llll", false));

  assert.ok(out.includes(segment("n", 109)));
  assert.ok(!out.includes("site"));
});

test("a break replaced by an ad-free stream is counted once when it ends", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.strictEqual(c.status().breaks, 0);

  await c.poll(NATIVE_1080, media("n", 106, "llll", false));
  await c.poll(NATIVE_1080, media("n", 107, "llll", false));

  assert.strictEqual(c.status().breaks, 1);
  assert.strictEqual(c.blocked, 1); // (told once, for the hub's count since install)
  assert.strictEqual(c.status().activity, MorAdblock.BREAK_OVER);
});

test("the banner names the ad-free stream's quality until the break ends", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));

  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.strictEqual(c.status().banner, "Blocking ads (1080p)");
  assert.strictEqual(c.status().activity, "Blocking ads (1080p)");
  await c.poll(NATIVE_1080, media("n", 106, "llll", false));
  await c.poll(NATIVE_1080, media("n", 107, "llll", false));

  assert.deepStrictEqual(c.notices, ["blocking 1080p", "over"]);
  assert.strictEqual(c.status().banner, null);
});

test("an ad that plays shows no banner, and the hub says it played", async () => {
  const c = await watching();
  for (const type of PLAYER_TYPES) c.backupHasAds(type, true);

  await c.poll(NATIVE_1080, media("n", 0, "aaa", true)); // a pre-roll: nothing to wait on, it plays

  assert.deepStrictEqual(c.notices, []);
  assert.strictEqual(c.status().banner, null);
  assert.strictEqual(c.status().activity, MorAdblock.AD_PLAYED);
});

test("the break ends when the ad segments are gone, even if the markers linger", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));

  const out = await c.poll(NATIVE_1080, media("n", 106, "llll", true));
  await c.poll(NATIVE_1080, media("n", 107, "llll", true));

  assert.deepStrictEqual(c.notices, ["blocking 1080p", "over"]);
  assert.ok(out.includes(segment("n", 109)));
  assert.ok(!out.includes("weaver.example/site"));
});

test("one clean poll between two ads doesn't end the break", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  await c.poll(NATIVE_1080, media("n", 106, "llll", false));
  await c.poll(NATIVE_1080, media("n", 108, "llaa", true));

  assert.strictEqual(c.status().breaks, 0);
  assert.ok(!c.notices.includes("over"));
});

test("a quality left during the break doesn't hold it open", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  c.http.getResponses.set("site-720.m3u8", media("site720", 101, "llll", false));
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));

  // The player switched to 720p during the break and never polls 1080p again.
  c.now += 7000;
  await c.poll(NATIVE_720, media("m", 106, "llll", false));
  await c.poll(NATIVE_720, media("m", 107, "llll", false));

  assert.strictEqual(c.status().breaks, 1);
});

test("the break isn't over while another polled quality is still in it", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  c.http.getResponses.set("site-720.m3u8", media("site720", 101, "llll", false));
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_720, media("m", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  await c.poll(NATIVE_720, media("m", 102, "llaa", true));

  // 720p is clean again, but 1080p was polled moments ago and is still in the break.
  await c.poll(NATIVE_720, media("m", 106, "llll", false));
  await c.poll(NATIVE_720, media("m", 107, "llll", false));
  assert.strictEqual(c.status().breaks, 0);
  assert.ok(!c.notices.includes("over"));

  // Once 1080p is left behind, the break ends, once.
  c.now += 7000;
  await c.poll(NATIVE_720, media("m", 108, "llll", false));
  assert.strictEqual(c.status().breaks, 1);
});

// the player's numbering across a break

test("after a break the player gets Twitch's own playlist again", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 101, "llaa", true)); // the ad: from the ad-free stream
  await c.poll(NATIVE_1080, media("n", 103, "llll", false)); // clean once
  await c.poll(NATIVE_1080, media("n", 104, "llll", false)); // clean twice: the break is over
  assert.ok(c.notices.includes("over"));

  const stitched = await c.poll(NATIVE_1080, media("n", 105, "llll", false));
  const back = await c.poll(NATIVE_1080, media("n", 106, "llll", false));

  // Twitch's own playlist again: its low latency hint and every segment, in Twitch's order...
  assert.ok(back.includes("#EXT-X-TWITCH-PREFETCH:" + segment("n", 110)));
  for (let s = 106; s <= 109; s++) assert.ok(back.includes(segment("n", s)));
  // ...and each segment keeps the number the player knows it by: no jump, nothing played twice or skipped.
  assertSameNumbers(stitched, back);
  assertSameNumbers(back, await c.poll(NATIVE_1080, media("n", 107, "llll", false)));
});

test("after a break that was cut out the numbering goes on without a jump", async () => {
  // No ad-free stream: the ad is cut out, so Twitch's numbers end up ahead of the player's.
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 101, "llaa", true));
  await c.poll(NATIVE_1080, media("n", 103, "aall", true));
  await c.poll(NATIVE_1080, media("n", 105, "llll", false));
  const stitched = await c.poll(NATIVE_1080, media("n", 106, "llll", false));
  const back = await c.poll(NATIVE_1080, media("n", 107, "llll", false));

  assertSameNumbers(stitched, back);
  assert.ok(discontinuitySequence(back) >= discontinuitySequence(stitched), "never a smaller discontinuity sequence");
});

test("numbers never go back across a break with an ad-free stream and its end", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  const served = [];
  served.push(await c.poll(NATIVE_1080, media("n", 100, "llll", false)));
  served.push(await c.poll(NATIVE_1080, media("n", 101, "llaa", true)));
  served.push(await c.poll(NATIVE_1080, media("n", 103, "aall", true)));
  for (let first = 105; first <= 130; first++) {
    c.now += 2000;
    served.push(await c.poll(NATIVE_1080, media("n", first, "llll", false)));
  }
  const numberOf = new Map();
  let lastMedia = -Infinity;
  let lastDiscontinuity = -Infinity;
  for (const playlist of served) {
    const given = numbers(playlist);
    const first = given.size > 0 ? Math.min(...given.values()) : lastMedia;
    assert.ok(first >= lastMedia, "the media sequence never goes back:\n" + playlist);
    assert.ok(discontinuitySequence(playlist) >= lastDiscontinuity, "nor the discontinuity sequence:\n" + playlist);
    lastMedia = first;
    lastDiscontinuity = discontinuitySequence(playlist);
    for (const [uri, number] of given) {
      if (numberOf.has(uri)) assert.strictEqual(number, numberOf.get(uri), "a segment keeps its number: " + uri);
      numberOf.set(uri, number);
    }
  }
  assert.ok(served[served.length - 1].includes("#EXT-X-TWITCH-PREFETCH:" + segment("n", 134)),
    "Twitch's own playlist in the end, with its prefetch hint");
});

test("a quality switched to after a break goes on with the same numbers", async () => {
  // A break cut on 1080p (no ad-free stream) moves the stream's numbers; 720p, first polled after it, follows.
  const c = await watching();
  c.http.getResponses.clear();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  c.now += 2000;
  await c.poll(NATIVE_1080, media("n", 104, "aall", true));
  let on1080 = null;
  for (let first = 106; first <= 125; first++) {
    c.now += 2000;
    on1080 = await c.poll(NATIVE_1080, media("n", first, "llll", false));
  }
  c.now += 2000;
  const on720 = await c.poll(NATIVE_720, media("m", 126, "llll", false));
  assert.strictEqual(newest(on720), newest(on1080) + 1, "the next moment, one number on");
  assert.strictEqual(discontinuitySequence(on720), discontinuitySequence(on1080));
});

test("a quality polled during a break and left goes on with the stream's numbers later", async () => {
  // A break cut on 1080p; 720p polled once in it (cut too), then left; switched to minutes after the break.
  const c = await watching();
  c.http.getResponses.clear();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  c.now += 2000;
  await c.poll(NATIVE_720, media("m", 102, "llaa", true));
  c.now += 2000;
  await c.poll(NATIVE_1080, media("n", 104, "aall", true));
  let on1080 = null;
  for (let first = 106; first <= 200; first++) {
    c.now += 2000;
    on1080 = await c.poll(NATIVE_1080, media("n", first, "llll", false));
  }
  c.now += 2000;
  const on720 = await c.poll(NATIVE_720, media("m", 201, "llll", false));
  assert.strictEqual(newest(on720), newest(on1080) + 1, "the next moment, one number on: not where 720p was left");
});

// a stream moved to another playlist server, and other players' playlists

test("a stream moved to another playlist server is followed", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  const moved = "https://video-weaver.other.hls.ttvnw.net/v1/playlist/moved.m3u8";
  assert.ok(c.blocker.shouldInspect(moved));

  // The old address stopped being polled, so the new one is the same stream on another server.
  c.now += 3000;
  const out = await c.poll(moved, media("n", 102, "llaa", true));

  assert.ok(out.includes(segment("site", 104)));
  assert.ok(c.knows(moved));
  assert.deepStrictEqual(c.problems(), []);
});

test("a stream moved between two polls is followed at once", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  const moved = "https://euc11.playlist.ttvnw.net/v1/playlist/moved.m3u8";

  // The next poll, at the usual ~2 s, already comes from the new server: its ad is blocked too.
  c.now += 2000;
  const out = await c.poll(moved, media("n", 102, "llaa", true));

  assert.ok(out.includes(segment("site", 104)));
  assert.ok(!out.includes("/ads/"), "no ad segment reaches the player");
  assert.ok(c.knows(moved));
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

test("a playlist blocked on its own is taken back when the stream turns out to have moved", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  const moved = "https://euc12.playlist.ttvnw.net/v1/playlist/moved.m3u8";
  // its first poll comes within a second of the old address's last: taken for another player at first
  c.now += 500;
  await c.poll(moved, media("n", 100, "llll", false));
  // the old address is no longer polled: it was the stream moving, and an ad gets its ad-free stream again
  c.backupHasAds("site", false);
  c.now += 3000;
  const out = await c.poll(moved, media("n", 102, "llaa", true));
  assert.ok(out.includes(segment("site", 104)), "the stream's ad-free stream, not just a cut");
});

test("an unrelated playlist isn't taken for the stream moving servers", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  const other = "https://euc11.playlist.ttvnw.net/v1/playlist/pbp.m3u8";
  c.now += 3000;

  const out = await c.poll(other, media("pbp", 500, "llaa", true));

  assert.ok(!out.includes("/ads/"), "on its own: no ad-free stream for it, its ads cut out");
  assert.ok(out.includes(segment("pbp", 500)));
  // never mixed into the stream watched
  const watched = await c.poll(NATIVE_1080, media("n", 101, "llll", false));
  assert.ok(!watched.includes("pbp"));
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

test("another player's playlist is blocked on its own while the stream plays", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  const other = "https://euc11.playlist.ttvnw.net/v1/playlist/other.m3u8";

  c.now += 500;
  const out = await c.poll(other, media("o", 500, "llaa", true));

  assert.ok(!out.includes("/ads/") && out.includes(segment("o", 500)), "its ads cut out");
  assert.ok(!(await c.poll(NATIVE_1080, media("n", 101, "llll", false))).includes("/o/"),
    "not mixed into the stream watched");
  assert.deepStrictEqual(c.problems(), []);
});

test("another player's ad shows no banner and counts no break", async () => {
  const c = await watching();
  const other = "https://euc11.playlist.ttvnw.net/v1/playlist/other.m3u8";
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  c.now += 400;
  const out = await c.poll(other, media("o", 300, "llaa", true));
  assert.ok(!out.includes("/ads/"));
  assert.deepStrictEqual(c.notices, [], "not the stream on screen: no banner");
  assert.strictEqual(c.status().banner, null);

  await c.poll(other, media("o", 304, "llll", false));
  await c.poll(other, media("o", 305, "llll", false));
  assert.strictEqual(c.status().breaks, 0);
  assert.strictEqual(c.status().activity, MorAdblock.WATCHING);
});

test("a live playlist whose stream wasn't seen is blocked on its own", async () => {
  // A stream that was already playing, or loaded where its list of qualities wasn't seen.
  const c = await watching();
  c.now += 10 * 60 * 1000;
  const unknown = "https://video-weaver.other.hls.ttvnw.net/v1/playlist/unknown.m3u8";

  const out = await c.poll(unknown, media("n", 100, "llaa", true));

  assert.ok(!out.includes("/ads/"), "no ad-free stream for it: its ads cut out");
  assert.ok(c.knows(unknown));
  assert.match(c.status().problem, /list of qualities wasn't seen; loading the page again/, "the hub says why");
  assert.strictEqual(c.status().banner, "Waiting for ad-free feed", "likely the stream on screen: the hub says so");
});

// problems

test("a break handled as usual reports no problem", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  await c.poll(NATIVE_1080, media("n", 106, "llll", false));

  assert.deepStrictEqual(c.problems(), []);
  assert.strictEqual(c.status().problem, null);
});

test("ad markers it doesn't recognise are reported", async () => {
  const c = await watching();
  const changed = media("n", 100, "llll", false).replaceAll("#EXT-X-TWITCH-ELAPSED-SECS:100.0",
    '#EXT-X-DATERANGE:ID="x",CLASS="twitch-video-ad",START-DATE="2026-10-28T12:00:00Z"');

  await c.poll(NATIVE_1080, changed);

  assert.deepStrictEqual(c.problems(), ["markers"]);
  assert.strictEqual(c.status().problem, PROBLEMS.markers.join(" | ") + ': CLASS="twitch-video-ad"');
});

test("every player type failing is reported", async () => {
  const c = await watching();
  for (const type of PLAYER_TYPES) {
    c.http.postResponses.set(asked(type), '{"errors":[{"message":"PersistedQueryNotFound"}]}');
  }
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));

  assert.deepStrictEqual(c.problems(), ["backups"]);
  assert.ok(c.status().problem.startsWith(PROBLEMS.backups.join(" | ") + ": "));
  assert.ok(c.status().problem.endsWith(": no access token"), c.status().problem);
  assert.ok(!/@|~|site|autoplay|picture-by-picture/.test(c.status().problem.split(": ").slice(1).join(": ")),
    "no player type's own name in the hub: " + c.status().problem);
});

test("an ad that plays because the other players have it too is explained in the hub", async () => {
  const c = await watching();
  for (const type of PLAYER_TYPES) c.backupHasAds(type, true);
  await c.poll(NATIVE_1080, media("n", 0, "aaa", true)); // a pre-roll: it plays

  assert.deepStrictEqual(c.problems(), ["backups"]);
  assert.strictEqual(c.status().activity, MorAdblock.AD_PLAYED);
  assert.match(c.status().problem, /^No ad-free copy \| .*other players had the ad as well/);
});

test("a player type without any video quality is a failure, not an ad", async () => {
  const c = await watching();
  for (const type of PLAYER_TYPES) c.http.getResponses.set("sig=sig-" + slug(type) + "&", "#EXTM3U\n");
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));

  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));

  assert.ok(c.problems().includes("backups"));
});

test("requests that throw are reported like failing ones", async () => {
  const c = await watching();
  c.http.crashes.push("PlaybackAccessToken");
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));

  const out = await c.poll(NATIVE_1080, media("n", 102, "llaa", true));

  assert.ok(c.problems().includes("backups"));
  assert.ok(out.includes("/ads/"), "nothing ad-free: the ad plays, covered");
});

test("the problem of having no ad-free stream goes when the break ends", async () => {
  const c = await watching();
  c.http.crashes.push("PlaybackAccessToken");
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.deepStrictEqual(c.problems(), ["backups"]);

  await c.poll(NATIVE_1080, media("n", 104, "llll", false));
  await c.poll(NATIVE_1080, media("n", 105, "llll", false));

  assert.strictEqual(c.status().breaks, 0); // (its ad played, covered: not a break blocked)
  assert.deepStrictEqual(c.problems(), []);
  assert.strictEqual(c.status().problem, null);
});

test("the problem of having no ad-free stream goes when a search finds one", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  c.http.crashes.push("PlaybackAccessToken");
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.deepStrictEqual(c.problems(), ["backups"]);

  // Twitch answers again; the player types that failed are asked once more a while later. The ad the player
  // already has plays on, and the ad-free stream takes over from after it.
  c.http.crashes.length = 0;
  c.http.getResponses.set("site-1080.m3u8", media("site", 106, "llll", false));
  c.now += 16000;
  const out = await c.poll(NATIVE_1080, media("n", 103, "laaa", true));

  assert.ok(out.includes(segment("site", 106)), out);
  assert.deepStrictEqual(c.problems(), []);
  assert.strictEqual(c.status().problem, null);
});

test("only Twitch's changes are called updates", () => {
  assert.strictEqual(PROBLEMS.markers[0], "Needs an update");
  assert.strictEqual(PROBLEMS.playlist[0], "Needs an update");
  assert.ok(!PROBLEMS.backups[0].includes("update"), "the network or Twitch refusing");
  assert.ok(!PROBLEMS.failed[0].includes("update"));
  assert.ok(!PROBLEMS.restart[0].includes("update") && !PROBLEMS.restarts[0].includes("update"));
  assert.deepStrictEqual(Object.keys(PROBLEMS).sort(), ["backups", "failed", "markers", "playlist", "restart", "restarts"]);
  for (const [short, story] of Object.values(PROBLEMS)) {
    assert.ok(short.length > 0 && story.length > 0);
    assert.ok(!short.includes(" | ") && !story.includes(" | "), "the separator of the few words and the story");
  }
});

// what it says it is doing

test("the status follows the stream as it happens", async () => {
  const c = tab();
  assert.strictEqual(c.status().activity, null);
  await c.poll(MASTER_URL, Playlists.master(NATIVE_1080, NATIVE_720));
  assert.strictEqual(c.status().activity, "No ads so far");
  assert.strictEqual(c.changes, 1);

  c.blocker.blocking("480p");
  assert.strictEqual(c.status().activity, "Blocking ads (480p)");
  c.blocker.blocking("480p"); // every poll of the break
  assert.strictEqual(c.status().activity, "Blocking ads (480p)");
  c.blocker.blocking(null); // still looking for an ad-free stream
  assert.strictEqual(c.status().activity, "Blocking ads");
  c.blocker.breakOver();
  assert.strictEqual(c.status().activity, "Ad break over");
  assert.deepStrictEqual(c.notices, ["blocking 480p", "blocking", "over"]);
});

test("a problem stays shown while the ad is handled, a newer one replaces it, the next stream starts clean", async () => {
  const c = await watching();
  c.blocker.report("backups", "usher returned 403");
  assert.strictEqual(c.status().problem, PROBLEMS.backups.join(" | ") + ": usher returned 403");
  c.blocker.blocking(null);
  assert.strictEqual(c.status().problem, PROBLEMS.backups.join(" | ") + ": usher returned 403");
  c.now += 1;
  c.blocker.report("markers", "");
  assert.strictEqual(c.status().problem, PROBLEMS.markers.join(" | "), "a newer one replaces it");

  await c.poll(MASTER_URL, Playlists.master(NATIVE_1080, NATIVE_720));
  assert.strictEqual(c.status().problem, null, "another stream starts clean");
  assert.strictEqual(c.status().activity, "No ads so far");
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

test("the banner ends a while after the last poll that had an ad in it", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  assert.deepStrictEqual([c.status().banner, c.status().bannerUntil], [null, 0]);

  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.deepStrictEqual([c.status().banner, c.status().bannerUntil], ["Blocking ads (1080p)", c.now + 5000]); // (on the player: 5 s past the last poll)

  // every poll of the break moves its end on
  c.now += 2000;
  const told = c.changes;
  await c.poll(NATIVE_1080, media("n", 103, "laaa", true));
  assert.deepStrictEqual([c.status().banner, c.status().bannerUntil], ["Blocking ads (1080p)", c.now + 5000]); // (on the player: 5 s past the last poll)
  assert.ok(c.changes > told, "the banner's new end is told");

  // the stream is left during the break: no poll any more
  c.now += BANNER_MS - 1;
  assert.strictEqual(c.status().banner, "Blocking ads (1080p)");
  c.now += 1;
  assert.deepStrictEqual([c.status().banner, c.status().bannerUntil], [null, 0]);
  assert.deepStrictEqual(c.notices, ["blocking 1080p"]);
});

test("the breaks blocked in a stream are counted", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  assert.strictEqual(c.status().breaks, 0);

  // one replaced by the ad-free stream
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  await c.poll(NATIVE_1080, media("n", 106, "llll", false));
  assert.strictEqual(c.status().breaks, 0);
  await c.poll(NATIVE_1080, media("n", 107, "llll", false));
  assert.strictEqual(c.status().breaks, 1);
  assert.strictEqual(c.status().activity, MorAdblock.BREAK_OVER);

  // clean polls after it count nothing
  c.now += 2000;
  await c.poll(NATIVE_1080, media("n", 108, "llll", false));
  assert.strictEqual(c.status().breaks, 1);

  // one with nothing ad-free (its ad played under the cover): not counted as blocked
  for (const type of PLAYER_TYPES) c.backupHasAds(type, true);
  c.now += 2000;
  await c.poll(NATIVE_1080, media("n", 110, "llaa", true));
  c.now += 2000;
  await c.poll(NATIVE_1080, media("n", 114, "llll", false));
  c.now += 2000;
  await c.poll(NATIVE_1080, media("n", 115, "llll", false));
  assert.strictEqual(c.status().breaks, 1);
  assert.strictEqual(c.status().activity, MorAdblock.AD_PLAYED);
});

test("a new stream's list of qualities starts the status afresh", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  await c.poll(NATIVE_1080, media("n", 106, "llll", false));
  await c.poll(NATIVE_1080, media("n", 107, "llll", false));
  await c.poll(NATIVE_1080, media("n", 109, "llaa", true));
  c.blocker.checkRequest("https://usher.ttvnw.net/api/v3/live/somechannel.m3u8");
  let status = c.status();
  assert.strictEqual(status.breaks, 1);
  assert.strictEqual(status.banner, "Blocking ads (1080p)");
  assert.notStrictEqual(status.problem, null);
  const told = c.changes;

  await c.poll("https://usher.ttvnw.net/api/v2/channel/hls/another.m3u8?token=t&sig=s",
    Playlists.master("https://weaver.example/another-1080.m3u8"));

  status = c.status();
  assert.deepStrictEqual(status, { activity: MorAdblock.WATCHING, problem: null, banner: null, bannerUntil: 0,
    onPlayer: false, cover: null, breaks: 0 });
  assert.deepStrictEqual(c.problems(), []);
  assert.strictEqual(c.changes, told + 1);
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

test("the log names the stream and what was served, without a line for every poll", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));

  assert.ok(c.lines.some((line) => line.startsWith("Watching somechannel")));
  assert.ok(c.lines.some((line) => line.startsWith("Serving site")));
  assert.ok(!c.lines.some((line) => line.startsWith("Playlist ") || line.startsWith("Served ") || line.startsWith("HTTP ")));
  const lines = c.lines.length;
  await c.poll(NATIVE_1080, media("n", 103, "laaa", true));
  assert.strictEqual(c.lines.length, lines, "a poll that changes nothing adds no line");
});

test("the detailed log has a line for every playlist asked for and handed out", async () => {
  const c = await watching();
  c.detailed = true;
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  await c.poll(NATIVE_1080, media("n", 103, "laaa", true));

  const asked = c.lines.filter((line) => line.startsWith("Playlist somechannel 1920x1080 "));
  assert.strictEqual(asked.length, 3);
  assert.ok(asked[0].includes("sequence 100, 4 segments, 0 ads"));
  assert.ok(asked[1].includes("sequence 102, 4 segments, 2 ads") && asked[1].includes("ad markers"));
  assert.ok(asked[2].includes("sequence 103, 4 segments, 3 ads") && asked[2].endsWith(", in break"));
  assert.strictEqual(c.lines.filter((line) => line.startsWith("Served somechannel: ")).length, 3);
  assert.strictEqual(c.lines.filter((line) => line.startsWith("Serving site")).length, 2, "said with every poll then");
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

// the access token of another player type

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

test("the token goes out with the client id and the device id, without a login", async () => {
  const c = await watching();
  const sent = [];
  const post = c.http.post.bind(c.http);
  c.http.post = (url, headers, body, signal) => {
    sent.push({ url, headers });
    return post(url, headers, body, signal);
  };
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));

  assert.ok(sent.length > 0);
  for (const { url, headers } of sent) {
    assert.strictEqual(url, "https://gql.twitch.tv/gql");
    assert.ok(headers["Client-ID"].length > 0);
    assert.ok(!Object.keys(headers).some((name) => name.toLowerCase() === "authorization"));
  }
  assert.ok(sent.some(({ headers }) => headers["X-Device-Id"] === "device"));
});

test("the logged-out copies go out without the page's login or details, as a device of their own", async () => {
  const c = await watching();
  c.blocker.pageHeaders = () => ({ authorization: "OAuth secret", "client-integrity": "integrity", "client-session-id": "session",
    "x-device-id": "device" });
  const sent = [];
  const post = c.http.post.bind(c.http);
  c.http.post = (url, headers, body, signal) => {
    sent.push({ headers, body });
    return post(url, headers, body, signal);
  };
  await c.blocker.fetchToken("somechannel", "autoplay~anon");
  await c.blocker.fetchToken("somechannel", "autoplay");
  const [anon, page] = sent.map((s) => s.headers);
  assert.deepStrictEqual(Object.keys(anon).sort(), ["Client-ID", "Content-Type", "X-Device-Id"]);
  assert.match(anon["X-Device-Id"], /^[a-z0-9]{32}$/);
  assert.notStrictEqual(anon["X-Device-Id"], "device");
  assert.strictEqual(page.Authorization, "OAuth secret");
  assert.strictEqual(sent[0].body, sent[1].body, "the same ask, only who asks differs");
  assert.ok(MorAdblock.PLAYER_TYPES.indexOf("autoplay~anon") > MorAdblock.PLAYER_TYPES.indexOf("autoplay"),
    "logged out comes after every logged-in ask");
});

test("the usher address gets the other token and keeps its other parameters", () => {
  const token = MorAdblock.parseToken(tokenResponse("site"));
  const url = MorAdblock.usherUrl("https://usher.ttvnw.net/api/v2/channel/hls/x.m3u8?token=old&a=1&sig=old", token);

  assert.strictEqual(url, "https://usher.ttvnw.net/api/v2/channel/hls/x.m3u8?a=1&sig=sig-site"
    + "&token=%7B%22player_type%22%3A%22site%22%7D");
});

test("the player starting the stream again mid-break onto a playlist without the ad ends the break", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.strictEqual(c.status().banner, "Blocking ads (1080p)");

  const again = "https://weaver.example/again-1080.m3u8";
  c.now += 2000;
  await c.poll(MASTER_URL, Playlists.master(again));
  await c.poll(again, media("r", 300, "llll", false));
  assert.strictEqual(c.status().banner, "Blocking ads (1080p)"); // the playlist left may still be the one played
  c.now += 6000;
  await c.poll(again, media("r", 303, "llll", false));

  assert.strictEqual(c.status().banner, null);
  assert.strictEqual(c.status().activity, "Ad break over");
  assert.strictEqual(c.status().breaks, 1);
});

test("a stream that stops asking mid-break (paused, or left) is not said to have had its break end", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  c.now += 16000;
  assert.strictEqual(c.status().banner, null);
  assert.strictEqual(c.status().activity, "Stopped during an ad break");
  assert.strictEqual(c.status().breaks, 0);
  await c.poll(NATIVE_1080, media("n", 110, "llaa", true)); // played again: the break goes on
  assert.strictEqual(c.status().banner, "Blocking ads (1080p)");
});

test("why no ad-free stream could be had is said without the player type it was asked as", async () => {
  const c = await watching();
  c.http.postResponses.clear(); // every token request fails
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  const problem = c.status().problem;
  assert.ok(problem.startsWith("No ad-free copy | "), problem);
  assert.ok(!/(site|popout|mobile_web|embed|autoplay): /.test(problem), problem);
});

test("a break ended by the player starting the stream again drops what its search was still fetching", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  const left = c.blocker.sessionsByVariant.get(NATIVE_1080);
  const generation = left.breakGeneration;
  const again = "https://weaver.example/again-1080.m3u8";
  await c.poll(MASTER_URL, Playlists.master(again));
  c.now += 6000;
  await c.poll(again, media("r", 303, "llll", false));
  assert.strictEqual(left.breakGeneration, generation + 1); // searches of the break left are stale now
  assert.strictEqual(left.backupResults.size, 0);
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

// the review of 2.0.1

test("a pre-roll is never held back into an empty playlist, even while the search is slow", async () => {
  const c = await watching();
  c.http.delays.set("PlaybackAccessToken", 3000);
  const out = await c.poll(NATIVE_1080, media("n", 0, "aaa", true)); // the stream's first playlist, all ad
  assert.ok(out.includes("/ads/"), "plays meanwhile: " + out);
  assert.strictEqual(c.status().activity, MorAdblock.AD_PLAYED);
});

test("a break an ad of which played ends saying so, even when the rest of it was replaced", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  c.http.crashes.push("PlaybackAccessToken");
  await c.poll(NATIVE_1080, media("n", 100, "aaaa", true)); // a pre-roll: plays
  c.http.crashes.length = 0;
  c.http.getResponses.set("site-1080.m3u8", media("site", 106, "llll", false));
  c.now += 16000;
  await c.poll(NATIVE_1080, media("n", 103, "laaa", true)); // replaced from here
  await c.poll(NATIVE_1080, media("n", 110, "llll", false));
  await c.poll(NATIVE_1080, media("n", 111, "llll", false));
  assert.strictEqual(c.status().activity, MorAdblock.AD_PLAYED);
  assert.strictEqual(c.status().breaks, 0);
});

test("an ad that played in a stream left mid-break doesn't count against the next stream", async () => {
  const c = await watching();
  for (const type of PLAYER_TYPES) c.backupHasAds(type, true);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true)); // plays, and the stream is left
  for (const type of PLAYER_TYPES) c.backupHasAds(type, false);
  c.now += 10 * 60 * 1000;
  await c.poll(MASTER_URL, Playlists.master(NATIVE_1080, NATIVE_720)); // the next stream
  await c.poll(NATIVE_1080, media("n", 500, "llll", false));
  await c.poll(NATIVE_1080, media("n", 502, "llaa", true)); // replaced
  await c.poll(NATIVE_1080, media("n", 506, "llll", false));
  await c.poll(NATIVE_1080, media("n", 507, "llll", false));
  assert.strictEqual(c.status().breaks, 1);
  assert.strictEqual(c.status().activity, MorAdblock.BREAK_OVER);
});

test("another quality's search finishing doesn't let this quality's ad through", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  c.http.delays.set("PlaybackAccessToken", 2000);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true)); // 1080p's search, held back
  const out = await c.poll(NATIVE_720, media("m", 102, "llaa", true)); // 720p while it ends
  assert.ok(!out.includes("/ads/"), out);
  assert.notStrictEqual(c.status().activity, MorAdblock.AD_PLAYED);
});

test("once an ad of the break has played, a later slow search doesn't hold the rest of it back", async () => {
  const c = await watching();
  for (const type of PLAYER_TYPES) c.backupHasAds(type, true);
  await c.poll(NATIVE_1080, media("n", 100, "aaaa", true)); // a pre-roll: plays
  c.http.delays.set("PlaybackAccessToken", 3000);
  c.http.delays.set("m3u8", 3000);
  c.now += 16000; // past the pause between searches
  const out = await c.poll(NATIVE_1080, media("n", 104, "aaaa", true));
  assert.ok(out.includes("/ads/n107"), out);
});

test("a report's snapshot of the ad blocker is plain data saying how each stream stands", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  const snap = JSON.parse(JSON.stringify(c.blocker.snapshot()));
  assert.strictEqual(snap.sessions.length, 1);
  const s = snap.sessions[0];
  assert.strictEqual(s.inAdBreak, true);
  assert.deepStrictEqual(s.backups.map((b) => b.playerType), ["site"]);
  assert.strictEqual(s.stitchers[0].rewriting, true);
  assert.strictEqual(snap.activity, "Blocking ads (1080p)");
});

test("an ad that plays because Twitch's other players didn't answer in time says so, not that they had the ad",
  async () => {
    const c = await watching();
    for (const type of PLAYER_TYPES) c.http.delays.set(asked(type), 20000);
    await c.poll(NATIVE_1080, media("n", 100, "llll", false));
    await c.poll(NATIVE_1080, media("n", 102, "llaa", true)); // held back while the search runs
    await pause(8300); // (the search's 8 s run out)
    await c.poll(NATIVE_1080, media("n", 104, "llaa", true));
    assert.match(c.status().problem, /^No ad-free copy \| .*didn't answer in time$/);
  });

test("an ad that plays because the search itself failed says why it failed", async () => {
  const c = await watching();
  c.blocker.search = async () => { throw new Error("boom"); };
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.match(c.status().problem, /search for an ad-free stream.*boom/);
  assert.ok(!/had the ad as well/.test(c.status().problem), c.status().problem);
});

test("an ad that plays because every player type failed moments ago says so", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  const session = [...c.blocker.sessionsByVariant.values()][0];
  for (const type of PLAYER_TYPES) session.failedPlayerTypes.set(type, c.now);
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.match(c.status().problem, /failed moments ago/);
});

test("a search that fails after the poll stopped waiting for it is logged, and is why the ad played", async () => {
  const c = await watching();
  let calls = 0;
  c.blocker.search = async () => {
    calls += 1;
    if (calls === 1) {
      await pause(2500); // (longer than a poll waits)
      throw new Error("late boom");
    }
    return null;
  };
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  await pause(2700);
  await c.poll(NATIVE_1080, media("n", 104, "llaa", true));
  assert.ok(c.lines.some((line) => line.includes("Backup search failed: late boom")));
  assert.match(c.status().problem, /late boom/);
});

// Polls Twitch's own clean playlist until the stitcher hands it back (at most 12 polls).
async function untilHandedBack(c, from) {
  for (let n = from; n < from + 12 && !c.lines.some((l) => l.startsWith("Back to Twitch's own playlist")); n++) {
    await c.poll(NATIVE_1080, media("n", n, "llll", false));
  }
}

test("Twitch's player starts again once when a break answered with an ad-free copy is over, so its sound is in step",
  async () => {
    const c = await watching();
    let restarts = 0;
    c.blocker.restart = () => { restarts += 1; };
    c.backupHasAds("site", false);
    await c.poll(NATIVE_1080, media("n", 100, "llll", false));
    await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
    assert.strictEqual(restarts, 0, "not while the ad-free copy plays");
    await c.poll(NATIVE_1080, media("n", 106, "llll", false));
    await c.poll(NATIVE_1080, media("n", 107, "llll", false));
    assert.strictEqual(c.status().activity, MorAdblock.BREAK_OVER);
    assert.strictEqual(restarts, 1, "as soon as the break is over, not when the stitched part has left the playlist");
    await untilHandedBack(c, 108);
    for (let n = 120; n < 125; n++) await c.poll(NATIVE_1080, media("n", n, "llll", false));
    assert.strictEqual(restarts, 1, "once");
  });

test("a break whose ad played under the cover ends with the player's sound put back in step, once", async () => {
  const c = await watching();
  let restarts = 0;
  c.blocker.restart = () => { restarts += 1; };
  for (const type of PLAYER_TYPES) c.backupHasAds(type, true);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  await untilHandedBack(c, 106);
  assert.strictEqual(restarts, 1, "an ad's own sound and picture leave the player out of step (2.0.7)");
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

test("a break that ends on another quality starts Twitch's player again too", async () => {
  const c = await watching();
  let restarts = 0;
  c.blocker.restart = () => { restarts += 1; };
  c.backupHasAds("site", false);
  c.http.getResponses.set("site-720.m3u8", media("site720", 101, "llll", false));
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  c.now += 7000; // the player switched to 720p at the ad's end
  await c.poll(NATIVE_720, media("m", 106, "llll", false));
  assert.ok(c.lines.some((l) => l.endsWith("(quality changed)")));
  assert.strictEqual(restarts, 1);
});

test("every break an ad-free copy played in ends with a restart, however close; past 3 in 10 minutes Mor stops",
  async () => {
    const c = await watching();
    let restarts = 0;
    c.blocker.restart = () => { restarts += 1; };
    c.backupHasAds("site", false);
    await copiedBreak(c, 100);
    assert.strictEqual(restarts, 1);
    c.now += 16000;
    await copiedBreak(c, 120);
    assert.strictEqual(restarts, 2, "a second break 16 s later");
    c.now += 16000;
    await copiedBreak(c, 140);
    assert.strictEqual(restarts, 3);
    assert.strictEqual(c.status().problem, null);
    c.now += 16000;
    await copiedBreak(c, 160);
    assert.strictEqual(restarts, 3, "no fourth in 10 minutes");
    assert.match(c.status().problem, /^Sound may lag \| .*3 times in 10 minutes/);
    c.now += 60000;
    assert.match(c.status().problem, /3 times in 10 minutes/, "kept while the limit holds");
    c.now += 9 * 60 * 1000;
    assert.strictEqual(c.status().problem, null, "gone once restarts are free again, without another break");
    await copiedBreak(c, 400);
    assert.strictEqual(restarts, 4, "ten minutes on, again");
  });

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

// where the ad-free copies come from: player types asked as Android too, the page's own headers, asked ahead

test("a backup type names its player type and platform; autoplay is always asked as Android", () => {
  const body = (type) => JSON.parse(MorAdblock.tokenRequestBody("chan", type)).variables;
  assert.deepStrictEqual([body("site@android").playerType, body("site@android").platform], ["site", "android"]);
  assert.deepStrictEqual([body("picture-by-picture@android").playerType, body("picture-by-picture@android").platform],
    ["picture-by-picture", "android"]);
  assert.strictEqual(body("site").platform, "web");
  assert.strictEqual(body("autoplay").platform, "android");
  assert.strictEqual(PLAYER_TYPES[0], "site@android", "the full-quality Android copy is the one wanted most");
});

test("a token ask carries the page's own headers, and nothing else of it", () => {
  const headers = MorAdblock.tokenHeaders({ "authorization": "OAuth abc", "x-device-id": "pagedevice",
    "client-version": "v1", "client-session-id": "s1", "client-integrity": "i1", "cookie": "secret", "client-id": "other" },
  "mine");
  assert.deepStrictEqual(JSON.parse(JSON.stringify(headers)), { "Client-ID": "kimne78kx3ncx6brgo4mv6wki5h1ko",
    "X-Device-Id": "pagedevice", "Content-Type": "text/plain;charset=UTF-8", "Authorization": "OAuth abc",
    "Client-Version": "v1", "Client-Session-Id": "s1", "Client-Integrity": "i1" });
  // the page's not seen yet, or a header it sent empty: Mor's own device id, nothing made up
  assert.deepStrictEqual(Object.keys(MorAdblock.tokenHeaders({ "authorization": "undefined", "client-version": "" }, "mine")),
    ["Client-ID", "X-Device-Id", "Content-Type"]);
});

test("the blocker's token asks carry the headers the page sends at the time", async () => {
  const c = await watching();
  const seen = [];
  const post = c.http.post.bind(c.http);
  c.http.post = (url, headers, body, signal) => { seen.push(headers); return post(url, headers, body, signal); };
  c.blocker.pageHeaders = () => ({ "client-version": "v9", "x-device-id": "pagedevice" });
  c.backupHasAds("site", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.ok(seen.length > 0);
  const asPage = seen.filter((h) => h["X-Device-Id"] !== c.blocker.anonDeviceId);
  assert.ok(asPage.length > 0);
  assert.ok(asPage.every((h) => h["Client-Version"] === "v9" && h["X-Device-Id"] === "pagedevice")); // (the logged-out ones: their own)
});

test("the Android copy at full quality is preferred when it is clean", async () => {
  const c = await watching();
  c.backupHasAds("site", false);
  c.backupHasAds("site@android", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  const out = await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.ok(out.includes("/site-android/"), out);
});

// A tab whose stream loads with asking ahead on; c.ahead() runs the delayed ask now.
async function loadedAhead() {
  const c = tab();
  c.blocker.prewarm = true;
  for (const type of PLAYER_TYPES) {
    c.http.postResponses.set(asked(type), tokenResponse(slug(type)));
    c.http.getResponses.set("sig=sig-" + slug(type) + "&", Playlists.master(
      "https://weaver.example/" + slug(type) + "-1080.m3u8", "https://weaver.example/" + slug(type) + "-720.m3u8"));
  }
  let delayed = null;
  c.blocker.timers = { setTimeout: (fn) => { delayed = fn; return 0; }, clearTimeout: () => {} };
  await c.poll(MASTER_URL, Playlists.master(NATIVE_1080, NATIVE_720));
  c.blocker.timers = timers;
  c.ahead = async () => { assert.ok(delayed, "asking ahead was scheduled"); delayed(); await pause(20); };
  return c;
}

test("every other player's list of qualities is asked for once the stream plays, and its first break uses them", async () => {
  const c = await loadedAhead();
  assert.strictEqual(c.http.count("POST"), 0, "nothing asked at the load itself");
  c.now += 2000;
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.ahead();
  assert.strictEqual(c.http.count("POST"), PLAYER_TYPES.length, "one token per type");
  const session = [...c.blocker.sessionsByVariant.values()][0];
  assert.deepStrictEqual([...session.backupMasters.keys()].sort(), [...PLAYER_TYPES].sort());
  // the break: no new token, the lists asked ahead are used
  for (const type of PLAYER_TYPES) c.backupHasAds(type, type !== "site@android");
  const out = await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.ok(out.includes("/site-android/"), out);
  assert.strictEqual(c.http.count("POST"), PLAYER_TYPES.length);
});

test("a channel left before its stream played asks nothing ahead (flicking through channels)", async () => {
  const c = await loadedAhead();
  c.now += 4000; // no playlist polled since the load
  await c.ahead();
  assert.strictEqual(c.http.count("POST"), 0);
});

test("a break while the lists asked ahead are on their way waits for them instead of asking again", async () => {
  const c = await loadedAhead();
  for (const type of PLAYER_TYPES) c.http.delays.set(asked(type), 50);
  c.now += 2000;
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.ahead();
  for (const type of PLAYER_TYPES) c.backupHasAds(type, type !== "site@android");
  const out = await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.ok(out.includes("/site-android/"), out);
  await pause(100);
  assert.strictEqual(c.http.count("POST"), PLAYER_TYPES.length, "each token asked once");
});

test("Twitch's player started again (new playlists) keeps the other players' lists asked ahead", async () => {
  const c = await loadedAhead();
  c.now += 2000;
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.ahead();
  const asked = c.http.count("POST");
  // the player's new ask: the same channel, playlists at new addresses
  const NEW_1080 = NATIVE_1080.replace(".m3u8", "-new.m3u8");
  c.now += 1000;
  await c.poll(MASTER_URL, Playlists.master(NEW_1080, NATIVE_720.replace(".m3u8", "-new.m3u8")));
  await c.poll(NEW_1080, media("n", 100, "llll", false));
  for (const type of PLAYER_TYPES) c.backupHasAds(type, type !== "site@android");
  const out = await c.poll(NEW_1080, media("n", 102, "llaa", true));
  assert.ok(out.includes("/site-android/"), c.lines.join(" / "));
  assert.strictEqual(c.http.count("POST"), asked, "no token asked inside the break");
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

test("each token asked is logged with what Twitch made of it and which of the page's headers went with it", async () => {
  const c = await watching();
  c.blocker.pageHeaders = () => ({ "authorization": "OAuth secret", "client-version": "v9" });
  c.backupHasAds("site@android", false);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  const line = c.lines.find((l) => l.startsWith("Token site@android for "));
  assert.ok(line, c.lines.join(" / "));
  assert.match(line, /\(sent X-Device-Id, Authorization, Client-Version\)$/);
  assert.ok(!c.lines.some((l) => l.includes("OAuth secret")), "never the login itself");
});

test("the iOS copies are asked for too, the full-quality one right after the Android one", () => {
  assert.deepStrictEqual(PLAYER_TYPES.slice(0, 2), ["site@android", "site@ios"]);
  assert.ok(PLAYER_TYPES.includes("picture-by-picture@ios"));
  const body = JSON.parse(MorAdblock.tokenRequestBody("chan", "site@ios")).variables;
  assert.deepStrictEqual([body.playerType, body.platform], ["site", "ios"]);
});

// the fail-safe: an ad no copy could replace is covered on the player, its sound off, with the time it ends

test("an ad's end is read from its DATERANGE and its segments, as stream times", () => {
  const H = require("../lib/hls.js");
  const text = media("n", 0, "aaa", true); // the ad announced for 30 s from the stream's 0 s, 3 ad segments of 2 s
  const times = H.adTimes(H.parseMedia(text, null), text);
  assert.strictEqual(times.end - Playlists.START, 30000);
  assert.strictEqual(times.newest - Playlists.START, 6000);
  const plain = media("n", 0, "llll", false); // no ad: no end
  assert.strictEqual(H.adTimes(H.parseMedia(plain, null), plain).end, H.UNKNOWN_TIME);
});

test("an ad that plays (no ad-free copy, nothing to wait on) is covered until the stream is well past its end", async () => {
  const c = await watching();
  for (const type of PLAYER_TYPES) c.backupHasAds(type, true);
  assert.strictEqual(c.status().cover, null);
  await c.poll(NATIVE_1080, media("n", 0, "aaa", true)); // a pre-roll
  const told = JSON.parse(JSON.stringify(c.status().cover));
  assert.deepStrictEqual({ ...told, endsAt: undefined }, { channel: "somechannel", endsInMs: 24000, at: c.now, held: false, endsAt: undefined });
  assert.ok(Number.isFinite(told.endsAt), "the ad's end on the stream's clock, for the page to tell a sooner end");
  assert.strictEqual(c.status().onPlayer, false, "no label under the cover");
  c.now += 24000;
  await c.poll(NATIVE_1080, media("n", 12, "aaal", true)); // the ad's last segments, to 30 s
  c.now += 6000;
  await c.poll(NATIVE_1080, media("n", 15, "llll", false)); // the ad over in the stream, 8 s ago
  assert.strictEqual(c.status().cover.endsInMs, -8000, "kept: the player plays some seconds behind");
  c.now += 30000;
  await c.poll(NATIVE_1080, media("n", 30, "llll", false));
  assert.strictEqual(c.status().cover, null);
});

test("an ad with no ad-free copy found is covered with its time left, as played; a copy found ends it", async () => {
  const c = await watching();
  for (const type of PLAYER_TYPES) c.backupHasAds(type, true);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  const cover = c.status().cover;
  assert.ok(cover && !cover.held, "the ad plays covered, told as played (muted)");
  assert.strictEqual(cover.channel, "somechannel");
  c.backupHasAds("site@android", false);
  c.now += 5000;
  await c.poll(NATIVE_1080, media("n", 103, "laaa", true));
  assert.strictEqual(c.status().cover.endsInMs, 0, "a copy plays: the cover ends with the ad already given to the player");
});

test("an ad held back is not covered while the first search for a copy is still on its way", async () => {
  const c = await watching();
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  c.http.delays.set("PlaybackAccessToken", 3000); // (the token asks take their time)
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true));
  assert.strictEqual(c.status().onPlayer, true);
  assert.strictEqual(c.status().cover, null);
});

test("a break of several ads is counted to its whole length, given on its first ad", () => {
  const H = require("../lib/hls.js");
  const first = '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-10-28T12:00:00.000Z",'
    + 'DURATION=15.217,X-TV-TWITCH-AD-POD-FILLED-DURATION="62",X-TV-TWITCH-AD-POD-POSITION="0"';
  const text = media("n", 0, "aaa", false).replace("#EXT-X-TWITCH-ELAPSED-SECS:100.0\n", "#EXT-X-TWITCH-ELAPSED-SECS:100.0\n" + first + "\n");
  assert.strictEqual(H.adTimes(H.parseMedia(text, null), text).end - Playlists.START, 62000);
  const later = text.replace('POD-POSITION="0"', 'POD-POSITION="1"'); // (a later ad's: its own length only)
  assert.strictEqual(H.adTimes(H.parseMedia(later, null), later).end - Playlists.START, 15217);
});

test("an ad-free copy found while a covered ad plays ends the cover with the ad the player already has", async () => {
  const c = await watching();
  for (const type of PLAYER_TYPES) c.backupHasAds(type, true);
  await c.poll(NATIVE_1080, media("n", 0, "aaa", true)); // a pre-roll, covered: 24 s past the newest segment
  assert.strictEqual(c.status().cover.endsInMs, 24000);
  const announced = c.status().cover.endsAt;
  c.backupHasAds("site@android", false);
  c.now += 5000;
  const out = await c.poll(NATIVE_1080, media("n", 1, "aaa", true));
  assert.ok(!out.includes("/ads/n3"), "the copy plays");
  assert.ok(c.status().cover.endsInMs <= 0, "only what the player has of the ad stays covered");
  assert.ok(c.status().cover.endsAt < announced, "told as an end that came sooner, for the page to take");
});

test("an announced end later than the stream's return is cut back once the stream is clearly back", async () => {
  const c = await watching();
  for (const type of PLAYER_TYPES) c.backupHasAds(type, true);
  await c.poll(NATIVE_1080, media("n", 0, "aaa", true)); // announced to 30 s, its segments end at 6 s
  assert.strictEqual(c.status().cover.endsAt - Playlists.START, 30000, "the ad's end on the stream's clock");
  c.now += 10000;
  await c.poll(NATIVE_1080, media("n", 5, "llll", false)); // the stream back from 10 s, newest 18 s
  assert.strictEqual(c.status().cover.endsInMs, 6000 - 18000);
  assert.strictEqual(c.status().cover.endsAt - Playlists.START, 6000, "told as an end that came sooner");
});

test("a covered ad is told to the page with every poll, so its count starts afresh each time", async () => {
  const c = await watching();
  for (const type of PLAYER_TYPES) c.backupHasAds(type, true);
  await c.poll(NATIVE_1080, media("n", 0, "aaa", true));
  const changes = c.changes;
  c.now += 2000;
  await c.poll(NATIVE_1080, media("n", 1, "aaa", true));
  assert.ok(c.changes > changes);
  assert.strictEqual(c.status().cover.at, c.now);
});

test("an ad that played starts Twitch's player again when its break is over, and its cover goes with it", async () => {
  const c = await watching();
  let restarts = 0;
  c.blocker.restart = () => { restarts += 1; };
  for (const type of PLAYER_TYPES) c.backupHasAds(type, true);
  await c.poll(NATIVE_1080, media("n", 0, "aaa", true)); // a pre-roll: it plays, covered
  assert.ok(c.status().cover);
  c.now += 30000;
  await c.poll(NATIVE_1080, media("n", 15, "llll", false));
  await c.poll(NATIVE_1080, media("n", 16, "llll", false));
  assert.strictEqual(restarts, 1, "so its sound is in step");
  assert.strictEqual(c.status().cover, null, "it starts live, past the ad");
});

test("once this break's ad played on one quality, a quality switched to mid-break isn't held back: it plays on covered", async () => {
  const c = await watching();
  for (const type of PLAYER_TYPES) c.backupHasAds(type, true);
  await c.poll(NATIVE_1080, media("n", 100, "llll", false));
  await c.poll(NATIVE_1080, media("n", 102, "llaa", true)); // nothing ad-free: the ad plays, covered
  assert.ok(c.status().cover && !c.status().cover.held);
  c.http.delays.set("PlaybackAccessToken", 3000); // (a search on its way for the other quality)
  c.now += 5000;
  const other = await c.poll(NATIVE_720, media("m", 104, "aaaa", true));
  assert.ok(other.includes("/ads/"), "not held back, though a search runs: the ad plays on");
  assert.ok(c.status().cover && !c.status().cover.held, "still covered");
});
