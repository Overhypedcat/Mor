// The ad blocker (background/adblock.js), a port of vaft: which playlists it looks at, the feed it hands the player
// in a break (another player type's, free of the ad), the empty clips its ads are served as when none is, the time
// the ad has left, how a break ends, and what it says it is doing. Playlists are laid out as Twitch's real ones are
// (docs/twitch-ads.md): each ad's marker sits before its first segment, every ad's marker carries the break's length.
const { test } = require("node:test");
const assert = require("node:assert");
const MorAdblock = require("../background/adblock.js");

const { Blocker, BLANK_SEGMENT, HELD, SEARCHING, BREAK_OVER, LAST_HELD, BREAK_LEFT, WATCHING, PREWARM_DELAY_MS,
  SEARCH_MS, PLAYER_LAG_MS, END_CORRECTION_MS, BREAK_LEFT_MS } = MorAdblock;

const T0 = Date.parse("2026-12-14T12:00:00Z");
const MASTER_URL = "https://usher.ttvnw.net/api/channel/hls/somechannel.m3u8"
  + "?allow_source=true&sig=page-sig&token=%7B%22player_type%22%3A%22popout%22%7D&player_backend=mediaplayer";
const OWN_1080 = "https://video-weaver.fra05.hls.ttvnw.net/v1/playlist/own-1080.m3u8";
const OWN_720 = "https://video-weaver.fra05.hls.ttvnw.net/v1/playlist/own-720.m3u8";

function master(prefix) {
  return "#EXTM3U\n"
    + '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2",FRAME-RATE=60.000\n'
    + `https://video-weaver.fra05.hls.ttvnw.net/v1/playlist/${prefix}-1080.m3u8\n`
    + '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,CODECS="avc1.4D401F,mp4a.40.2",FRAME-RATE=30.000\n'
    + `https://video-weaver.fra05.hls.ttvnw.net/v1/playlist/${prefix}-720.m3u8\n`;
}

const when = (sequence) => new Date(T0 + sequence * 2000).toISOString();

// A media playlist from segment number first on: kinds has one character per segment, 'l' live, 'a' ad. The
// break (podS seconds, starting at segment podAt) has its marker before each ad's first segment (an ad every
// adLength segments), as Twitch's do.
function media(prefix, first, kinds, { podAt = null, podS = 30, adLength = 15, roll = "MIDROLL", prefetch = true } = {}) {
  let out = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:" + first + "\n"
    + '#EXT-X-DATERANGE:ID="playlist-session",CLASS="twitch-session",START-DATE="2026-12-14T11:00:00.000Z"\n';
  for (let i = 0; i < kinds.length; i++) {
    const sequence = first + i;
    if (kinds[i] === "a" && podAt != null && (sequence - podAt) % adLength === 0) {
      const position = (sequence - podAt) / adLength;
      out += `#EXT-X-DATERANGE:ID="stitched-ad-${podAt}-${position}",CLASS="twitch-stitched-ad",START-DATE="${when(sequence)}",`
        + `DURATION=${adLength * 2},X-TV-TWITCH-AD-POD-LENGTH="2",X-TV-TWITCH-AD-POD-POSITION="${position}",`
        + `X-TV-TWITCH-AD-POD-FILLED-DURATION="${podS}",X-TV-TWITCH-AD-ROLL-TYPE="${roll}",`
        + 'X-TV-TWITCH-AD-URL="https://ad.example/click",X-TV-TWITCH-AD-CLICK-TRACKING-URL="https://ad.example/track"\n';
      out += `#EXT-X-DATERANGE:ID="source-${sequence}",CLASS="twitch-stream-source",START-DATE="${when(sequence)}",`
        + 'END-ON-NEXT=YES,X-TV-TWITCH-STREAM-SOURCE="Amazon|abc"\n';
    }
    out += `#EXT-X-PROGRAM-DATE-TIME:${when(sequence)}\n`;
    out += kinds[i] === "a" ? `#EXTINF:2.000,Amazon|abc\nhttps://ads.example/${prefix}/${sequence}.ts\n`
      : `#EXTINF:2.000,live\nhttps://edge.example/${prefix}/${sequence}.ts\n`;
  }
  if (prefetch) out += `#EXT-X-TWITCH-PREFETCH:https://edge.example/${prefix}/${first + kinds.length}.ts\n`;
  return out;
}

function token(playerType, platform) {
  const value = JSON.stringify({ player_type: playerType, platform, show_ads: true, server_ads: true, user_id: null });
  return JSON.stringify({ data: { streamPlaybackAccessToken: { value, signature: `sig-${playerType}-${platform}` } } });
}

// the feeds, by the names their lists give their playlists ("<player type>-<platform>-1080")
const SITE = "site-android", PBYP = "picture-by-picture-android", AUTO = "autoplay-android";

// A test bed: the blocker with a fake clock, timers and Twitch. feeds: feed name -> () -> its media playlist (or
// null: the feed can't be read).
function bed({ feeds = {}, pageHeaders = {}, prewarm = true } = {}) {
  const t = { now: T0, timers: [], asked: [], logs: [], restarts: 0, blocked: 0, changed: 0, feeds };
  const timers = {
    setTimeout: (fn, ms) => { const timer = { at: t.now + ms, fn }; t.timers.push(timer); return timer; },
    clearTimeout: (timer) => { t.timers = t.timers.filter((x) => x !== timer); },
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  t.advance = async (ms) => {
    const end = t.now + ms;
    for (;;) {
      const due = t.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      t.timers = t.timers.filter((x) => x !== due);
      t.now = Math.max(t.now, due.at);
      due.fn();
      await settle();
    }
    t.now = end;
    await settle();
  };
  const http = {
    async post(url, headers, body) {
      const { playerType, platform } = JSON.parse(body).variables;
      t.asked.push({ kind: "token", playerType, platform, headers });
      return { status: 200, body: token(playerType, platform) };
    },
    async get(url) {
      t.asked.push({ kind: "get", url });
      if (url.includes("usher.ttvnw.net")) return { status: 200, body: master(/sig=sig-([a-z-]+)&/.exec(url)[1]) };
      const feed = /playlist\/([a-z-]+)-(\d+)\.m3u8/.exec(url);
      if (feed && t.feeds[feed[1]]) {
        const text = t.feeds[feed[1]](feed[2]);
        if (text == null) throw new Error("NetworkError");
        return { status: 200, body: text };
      }
      if (url.startsWith("https://ads.example/")) return { status: 200, body: "" };
      return { status: 404, body: "" };
    },
  };
  t.blocker = new Blocker({ http, clock: () => t.now, timers, log: (text) => t.logs.push(text),
    changed: () => { t.changed += 1; }, blocked: () => { t.blocked += 1; }, restart: () => { t.restarts += 1; },
    pageHeaders: () => pageHeaders, deviceId: "device", prewarm });
  t.load = async () => t.blocker.process(MASTER_URL, master("own"));
  t.poll = async (text, url = OWN_1080) => t.blocker.process(url, text);
  // the stream loaded and played a while: the other feeds' lists asked for and kept
  t.warm = async () => {
    await t.load();
    await t.poll(media("own", 90, "llll"));
    await t.advance(PREWARM_DELAY_MS);
    await t.poll(media("own", 92, "llll"));
    await settle();
    await settle();
  };
  t.tokens = () => t.asked.filter((a) => a.kind === "token");
  return t;
}

const liveFeed = (prefix) => () => media(prefix, 100, "lll");
const adFeed = (prefix) => () => media(prefix, 100, "laa", { podAt: 101 });
const none = { [SITE]: () => null, [PBYP]: () => null, [AUTO]: () => null };

test("a playlist without ads is handed on as Twitch sent it", async () => {
  const t = bed();
  await t.load();
  const text = media("own", 100, "llll");
  assert.strictEqual(await t.poll(text), text);
  assert.strictEqual(t.blocker.status().activity, WATCHING);
  assert.strictEqual(t.blocker.status().banner, null);
});

test("the other feeds are asked for once the stream has played a few seconds, as Android's types, with the login", async () => {
  const t = bed({ pageHeaders: { authorization: "OAuth secret", "client-version": "v1", cookie: "no", "x-device-id": "page" } });
  await t.load();
  await t.poll(media("own", 90, "llll"));
  assert.strictEqual(t.tokens().length, 0, "not at once");
  await t.advance(PREWARM_DELAY_MS);
  await t.poll(media("own", 92, "llll"));
  await t.advance(0);
  assert.deepStrictEqual(t.tokens().map((a) => `${a.playerType}/${a.platform}`),
    ["site/android", "picture-by-picture/android", "autoplay/android"]);
  const headers = t.tokens()[0].headers;
  assert.strictEqual(headers.Authorization, "OAuth secret");
  assert.strictEqual(headers["Client-Version"], "v1");
  assert.strictEqual(headers["X-Device-Id"], "device", "Mor's own device id");
  assert.strictEqual(headers.cookie, undefined);
  assert.ok(!t.logs.join("\n").includes("secret"), "header values never logged");
  // kept: not asked again at the next polls, but once they are old
  await t.poll(media("own", 93, "llll"));
  assert.strictEqual(t.tokens().length, 3);
  await t.advance(MorAdblock.LIST_REFRESH_MS);
  await t.poll(media("own", 94, "llll"));
  await t.advance(0);
  assert.strictEqual(t.tokens().length, 6);
  // a stream that never played asks for nothing
  const idle = bed();
  await idle.load();
  await idle.advance(PREWARM_DELAY_MS);
  assert.strictEqual(idle.asked.length, 0);
});

test("no feed is asked for during a break: one asked then gets the ad too", async () => {
  const t = bed({ feeds: { [SITE]: liveFeed(SITE) } });
  await t.load();
  await t.poll(media("own", 100, "laa", { podAt: 101, roll: "PREROLL" }));
  await t.advance(PREWARM_DELAY_MS);
  await t.poll(media("own", 102, "aaa", { podAt: 101, roll: "PREROLL" }));
  assert.strictEqual(t.tokens().length, 0);
  assert.match(t.blocker.status().problem, /no other feed was ready before the break/);
  // after the break, once the stream has played a few seconds
  await t.poll(media("own", 120, "llll"));
  await t.advance(PREWARM_DELAY_MS);
  await t.poll(media("own", 122, "llll"));
  await t.advance(0);
  assert.strictEqual(t.tokens().length, 3);
});

test("a feed that couldn't be had is asked for again after a while, not at every poll", async () => {
  const t = bed();
  await t.load();
  t.blocker.http.post = async () => { t.asked.push({ kind: "token" }); return { status: 500, body: "" }; };
  await t.poll(media("own", 90, "llll"));
  await t.advance(PREWARM_DELAY_MS);
  await t.poll(media("own", 92, "llll"));
  await t.advance(2000);
  await t.poll(media("own", 93, "llll"));
  assert.strictEqual(t.tokens().length, 3);
  await t.advance(MorAdblock.LIST_RETRY_MS);
  await t.poll(media("own", 94, "llll"));
  await t.advance(0);
  assert.strictEqual(t.tokens().length, 6);
});

test("in a break the first kept feed free of the ad plays in its place, in the player's quality", async () => {
  const t = bed({ feeds: { [SITE]: liveFeed(SITE) } });
  await t.warm();
  const out = await t.poll(media("own", 100, "llaa", { podAt: 102 }));
  assert.strictEqual(out, media(SITE, 100, "lll"));
  assert.ok(t.asked.some((a) => a.url && a.url.includes(`${SITE}-1080.m3u8`)));
  const s = t.blocker.status();
  assert.strictEqual(s.banner, "Blocking ads (1080p)");
  assert.strictEqual(s.endsAt, null, "no count while a clean feed plays");
  assert.ok(s.onPlayer);
  const out720 = await t.poll(media("own", 100, "llaa", { podAt: 102 }), OWN_720);
  assert.strictEqual(out720, media(SITE, 100, "lll"));
  assert.ok(t.asked.some((a) => a.url && a.url.includes(`${SITE}-720.m3u8`)), "the 720p feed for the 720p playlist");
  assert.strictEqual(t.tokens().length, 3, "nothing asked for in the break");
});

test("the kept feeds are read in order, the first free of the ad taken", async () => {
  const t = bed({ feeds: { [SITE]: adFeed(SITE), [PBYP]: () => null, [AUTO]: liveFeed(AUTO) } });
  await t.warm();
  const out = await t.poll(media("own", 100, "llaa", { podAt: 102 }));
  assert.strictEqual(out, media(AUTO, 100, "lll"));
});

test("the feed a break is on stays for the whole break: its ad is served empty, no switch back", async () => {
  let siteClean = true;
  const t = bed({ feeds: { [SITE]: () => (siteClean ? media(SITE, 100, "lll") : media(SITE, 101, "lla", { podAt: 103 })),
    [PBYP]: liveFeed(PBYP) } });
  await t.warm();
  await t.poll(media("own", 100, "llaa", { podAt: 102 }));
  siteClean = false;
  const out = await t.poll(media("own", 101, "laaa", { podAt: 102 }));
  assert.ok(out.includes(`https://edge.example/${SITE}/101.ts`), "still the site feed");
  assert.ok(t.blocker.isBlank(`https://ads.example/${SITE}/103.ts`), "its ad served empty");
  assert.ok(!out.includes(PBYP), "never another feed in the same break");
  assert.strictEqual(t.blocker.status().banner, HELD);
  assert.match(t.blocker.status().problem, /the ad-free feed got the ad too/);
  // the next break starts afresh
  await t.poll(media("own", 120, "llll"));
  siteClean = false;
  const next = await t.poll(media("own", 121, "llaa", { podAt: 123 }));
  assert.strictEqual(next, media(PBYP, 100, "lll"));
});

test("the break's feed that can't be read any more leaves the player's own, its ads served empty", async () => {
  let siteUp = true;
  const t = bed({ feeds: { [SITE]: () => (siteUp ? media(SITE, 100, "lll") : null) } });
  await t.warm();
  await t.poll(media("own", 100, "llaa", { podAt: 102 }));
  siteUp = false;
  const out = await t.poll(media("own", 101, "laaa", { podAt: 102 }));
  assert.ok(out.includes("https://edge.example/own/101.ts"));
  assert.ok(t.blocker.isBlank("https://ads.example/own/104.ts"));
});

test("with no feed free of the ad, the player's own playlist plays with its ads served as empty clips", async () => {
  const t = bed({ feeds: { [SITE]: adFeed(SITE), [PBYP]: adFeed(PBYP), [AUTO]: adFeed(AUTO) } });
  await t.warm();
  const out = await t.poll(media("own", 100, "llaa", { podAt: 102 }));
  assert.ok(out.includes("https://edge.example/own/100.ts"), "the player's own live segment");
  // each ad segment keeps its own address (Twitch's player can't fetch a data: one), and is answered with the clip
  assert.ok(out.includes("#EXTINF:2.000,Amazon|abc\nhttps://ads.example/own/102.ts\n"));
  assert.ok(t.blocker.isBlank("https://ads.example/own/102.ts") && t.blocker.isBlank("https://ads.example/own/103.ts"));
  assert.ok(!t.blocker.isBlank("https://edge.example/own/101.ts"), "never a live segment");
  assert.ok(!out.includes("#EXT-X-TWITCH-PREFETCH"), "no prefetch during the ad");
  assert.ok(!out.includes("twitch-stitched-ad") && !out.includes("Amazon|abc\"") && !out.includes("ad.example"),
    "Twitch's ad markers out");
  assert.ok(out.includes('CLASS="twitch-session"'), "other markers kept");
  const s = t.blocker.status();
  assert.strictEqual(s.banner, HELD);
  assert.match(s.problem, /^No ad-free feed \| .*every other feed of the stream had the ad as well/);
  const bytes = MorAdblock.blankBytes();
  assert.strictEqual(new TextDecoder().decode(bytes.slice(4, 8)), "ftyp", "an MP4");
  assert.strictEqual(bytes.length, Math.floor((BLANK_SEGMENT.length - BLANK_SEGMENT.indexOf(",") - 1) * 3 / 4));
});

test("an ad segment is answered empty while it can be in a playlist, then forgotten", async () => {
  const t = bed({ feeds: none });
  await t.warm();
  await t.poll(media("own", 100, "llaa", { podAt: 102 }));
  await t.advance(MorAdblock.BLANKS_KEPT_MS - 1000);
  await t.poll(media("own", 160, "laaa", { podAt: 161 }));
  assert.ok(t.blocker.isBlank("https://ads.example/own/102.ts"));
  await t.advance(2000);
  await t.poll(media("own", 161, "aaaa", { podAt: 161 }));
  assert.ok(!t.blocker.isBlank("https://ads.example/own/102.ts"), "gone from every playlist long since");
  assert.ok(t.blocker.isBlank("https://ads.example/own/164.ts"));
});

test("relative ad segment addresses are kept as they are, and known by their full address", async () => {
  const t = bed({ feeds: none });
  await t.warm();
  const out = await t.poll(media("own", 100, "llaa", { podAt: 102 }).replace(/https:\/\/ads\.example\/own\//g, ""));
  assert.ok(out.includes("#EXTINF:2.000,Amazon|abc\n102.ts\n"), out);
  assert.ok(t.blocker.isBlank("https://video-weaver.fra05.hls.ttvnw.net/v1/playlist/102.ts"));
});

test("the ad's end is counted from its markers: the break's start and length against the newest segment", async () => {
  const t = bed({ feeds: none });
  await t.load();
  // break of 30 s from segment 102; newest segment 103 ends at 104's time: 26 s of it are left at the live edge
  await t.poll(media("own", 100, "llaa", { podAt: 102 }));
  assert.strictEqual(t.blocker.status().endsAt, t.now + 26000 + PLAYER_LAG_MS);
});

test("the count only goes down: a later reckoning is ignored, a sooner one only when it is clearly sooner", async () => {
  const t = bed({ feeds: none });
  await t.load();
  await t.poll(media("own", 100, "llaa", { podAt: 102 }));
  const first = t.blocker.status().endsAt;
  await t.advance(2000);
  await t.poll(media("own", 101, "laaa", { podAt: 102 }));
  assert.strictEqual(t.blocker.status().endsAt, first, "two seconds on, one segment more: the same end");
  await t.poll(media("own", 102, "aaaa", { podAt: 102 }));
  assert.strictEqual(t.blocker.status().endsAt, first, "a playlist a second ahead of the clock: no jump");
  // the playlist further ahead than the clock (the player stalled): the end twelve seconds sooner, taken
  await t.poll(media("own", 107, "aaaa", { podAt: 102 }));
  assert.strictEqual(t.blocker.status().endsAt, first - 12000);
  await t.poll(media("own", 99, "llaa", { podAt: 101, podS: 40 }));
  assert.strictEqual(t.blocker.status().endsAt, first - 12000, "a later end: never up");
});

test("the first ad's marker gone from the window, the break's start is the one remembered", async () => {
  const t = bed({ feeds: none });
  await t.load();
  await t.poll(media("own", 100, "llaa", { podAt: 102, adLength: 10 }));
  const first = t.blocker.status().endsAt;
  await t.advance(20000);
  // ten segments on: only the second ad's marker (position 1, at 112) is in the window
  const later = media("own", 110, "aaaaa", { podAt: 102, adLength: 10 });
  assert.ok(!later.includes('POD-POSITION="0"') && later.includes('POD-POSITION="1"'));
  await t.poll(later);
  assert.strictEqual(t.blocker.status().endsAt, first);
});

test("joined in a break's second ad, the break's start is counted back from it", async () => {
  const t = bed({ feeds: none });
  await t.load();
  // a break of 60 s from segment 100, two ads of 30 s (the second's marker at 115): joined at 115-118
  await t.poll(media("own", 115, "aaaa", { podAt: 100, adLength: 15, podS: 60 }));
  // its end at segment 130's time, the newest segment ending at 119's: 22 s left at the live edge
  assert.strictEqual(t.blocker.status().endsAt, t.now + 22000 + PLAYER_LAG_MS);
});

test("a break whose markers give no length shows no count", async () => {
  const t = bed({ feeds: none });
  await t.load();
  const text = media("own", 100, "llaa", { podAt: 102 }).replace(/,X-TV-TWITCH-AD-POD-FILLED-DURATION="30"/g, "");
  await t.poll(text);
  assert.strictEqual(t.blocker.status().endsAt, null);
  assert.strictEqual(t.blocker.status().banner, HELD);
});

test("a break's end pauses and plays the player once, and counts as blocked when it ended on a clean feed", async () => {
  const t = bed({ feeds: { [SITE]: liveFeed(SITE) } });
  await t.warm();
  await t.poll(media("own", 100, "llaa", { podAt: 102 }));
  await t.poll(media("own", 101, "laaa", { podAt: 102 }));
  assert.strictEqual(t.restarts, 0);
  await t.poll(media("own", 120, "llll"));
  await t.poll(media("own", 121, "llll"));
  assert.strictEqual(t.restarts, 1);
  assert.strictEqual(t.blocked, 1);
  const s = t.blocker.status();
  assert.strictEqual(s.activity, BREAK_OVER);
  assert.strictEqual(s.banner, null);
});

test("a break waited out on the last picture is said so, not counted as blocked, and still pauses and plays", async () => {
  const t = bed({ feeds: none });
  await t.warm();
  await t.poll(media("own", 100, "llaa", { podAt: 102 }));
  await t.poll(media("own", 120, "llll"));
  assert.strictEqual(t.restarts, 1);
  assert.strictEqual(t.blocked, 0);
  assert.strictEqual(t.blocker.status().activity, LAST_HELD);
  assert.strictEqual(t.blocker.status().problem, null, "the break's problem goes with it");
});

test("old ad markers left in a playlist after the break are taken out, and no break is on", async () => {
  const t = bed();
  await t.load();
  const after = media("own", 100, "aall", { podAt: 100 })
    .replace(/#EXTINF:2.000,Amazon\|abc\nhttps:\/\/ads.example\/own\/10[01].ts\n/g, "#EXTINF:2.000,live\nhttps://edge.example/own/x.ts\n");
  const out = await t.poll(after);
  assert.ok(!out.includes("twitch-stitched-ad"));
  assert.strictEqual(t.blocker.status().banner, null);
});

test("a pre-roll's ad segments are each fetched once, a mid-roll's never", async () => {
  const t = bed({ feeds: none });
  await t.load();
  for (let i = 0; i < 3; i++) await t.poll(media("own", 100, "aa", { podAt: 100, roll: "PREROLL" }));
  const fetched = t.asked.filter((a) => a.url && a.url.startsWith("https://ads.example/")).map((a) => a.url);
  assert.deepStrictEqual(fetched, ["https://ads.example/own/100.ts", "https://ads.example/own/101.ts"]);
  const m = bed({ feeds: none });
  await m.load();
  await m.poll(media("own", 100, "laa", { podAt: 101 }));
  assert.ok(!m.asked.some((a) => a.url && a.url.startsWith("https://ads.example/")));
});

test("a playlist whose list of qualities wasn't seen has its ads served empty too, and says why there's no feed", async () => {
  const t = bed();
  await t.poll(media("own", 100, "llaa", { podAt: 102 }));
  assert.ok(t.blocker.isBlank("https://ads.example/own/102.ts"));
  assert.strictEqual(t.tokens().length, 0);
  assert.match(t.blocker.status().problem, /list of qualities wasn't seen/);
});

test("previews are left alone", async () => {
  const t = bed();
  await t.blocker.process(MASTER_URL.replace("popout", "frontpage"), master("prev"));
  assert.strictEqual(t.blocker.shouldInspect("https://video-weaver.fra05.hls.ttvnw.net/v1/playlist/prev-1080.m3u8"), false);
});

test("Twitch's small player above the chat, with an ad of its own, never stands for the stream watched", async () => {
  const t = bed({ feeds: { [SITE]: liveFeed(SITE) } });
  await t.warm();
  await t.blocker.process(MASTER_URL.replace("popout", "picture-by-picture"), master("mini"));
  const mini = "https://video-weaver.fra05.hls.ttvnw.net/v1/playlist/mini-1080.m3u8";
  assert.strictEqual(t.blocker.shouldInspect(mini), false, "its playlists pass untouched");
  assert.strictEqual(MorAdblock.isPreview(MASTER_URL.replace("popout", "picture-by-picture")), true);
  await t.poll(media("own", 100, "llll"));
  assert.strictEqual(t.blocker.status().banner, null);
  assert.strictEqual(t.blocker.status().problem, null);
  assert.strictEqual(t.restarts, 0);
});

// A break of ads of different lengths (seconds each), the first at segment podAt, every segment 2 s; the playlist
// from segment first, kinds as media()'s.
function unevenBreak(first, kinds, podAt, lengths, podS) {
  const starts = [];
  let at = podAt;
  for (const length of lengths) { starts.push(at); at += length / 2; }
  let out = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:" + first + "\n";
  for (let i = 0; i < kinds.length; i++) {
    const sequence = first + i;
    const position = starts.indexOf(sequence);
    if (kinds[i] === "a" && position >= 0) {
      out += `#EXT-X-DATERANGE:ID="stitched-ad-${position}",CLASS="twitch-stitched-ad",START-DATE="${when(sequence)}",`
        + `DURATION=${lengths[position]},X-TV-TWITCH-AD-POD-POSITION="${position}",X-TV-TWITCH-AD-POD-FILLED-DURATION="${podS}"\n`;
    }
    out += `#EXT-X-PROGRAM-DATE-TIME:${when(sequence)}\n`;
    out += kinds[i] === "a" ? `#EXTINF:2.000,Amazon|abc\nhttps://ads.example/own/${sequence}.ts\n`
      : `#EXTINF:2.000,live\nhttps://edge.example/own/${sequence}.ts\n`;
  }
  return out;
}

test("a later ad longer than the first doesn't move the break's start before the first ad's own", () => {
  // the user's break of 2026-12-12 in shape: a 6 s ad, then a 16 s one, 52 s filled
  const t = MorAdblock.adTiming(unevenBreak(98, "llaaaaa", 100, [6, 16, 30], 52));
  assert.strictEqual(t.podStart, T0 + 100 * 2000);
  assert.strictEqual(t.exact, true);
});

test("the count stays right when a longer second ad shows up in the playlist", async () => {
  const t = bed({ feeds: none });
  await t.warm();
  await t.poll(unevenBreak(98, "llaa", 100, [6, 16, 30], 52));
  const first = t.blocker.status().endsAt;
  await t.advance(4000);
  await t.poll(unevenBreak(100, "aaaa", 100, [6, 16, 30], 52));
  assert.strictEqual(t.blocker.status().endsAt, first, "the end stays where the first ad's marker put it");
});

test("a read that takes too long hands on the player's playlist with its ads served empty", async () => {
  const t = bed({ feeds: { [SITE]: liveFeed(SITE) } });
  await t.warm();
  t.blocker.http.get = () => new Promise(() => {}); // Twitch never answers
  const pending = t.poll(media("own", 100, "llaa", { podAt: 102 }));
  await t.advance(SEARCH_MS);
  const out = await pending;
  assert.ok(out.includes("https://edge.example/own/100.ts") && t.blocker.isBlank("https://ads.example/own/102.ts"));
  assert.ok(t.logs.some((line) => line.includes("took over")));
});

test("the label says it is looking while the first read runs", async () => {
  const t = bed({ feeds: { [SITE]: liveFeed(SITE) } });
  await t.warm();
  let release;
  t.blocker.http.get = () => new Promise((resolve) => { release = resolve; });
  const pending = t.poll(media("own", 100, "llaa", { podAt: 102 }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(t.blocker.status().banner, SEARCHING);
  release({ status: 500, body: "" });
  await t.advance(SEARCH_MS); // (the other feeds' reads never answer: the search gives up)
  await pending;
});

test("a break whose stream stops polling is over for the viewer: no label left", async () => {
  const t = bed({ feeds: none });
  await t.load();
  await t.poll(media("own", 100, "llaa", { podAt: 102 }));
  assert.ok(t.blocker.status().until > t.now);
  await t.advance(BREAK_LEFT_MS);
  const s = t.blocker.status();
  assert.strictEqual(s.banner, null);
  assert.strictEqual(s.activity, BREAK_LEFT);
  assert.strictEqual(t.blocker.inBreak(), false);
});

test("pausing and playing that failed is tried again a few times, and its problem goes when it works", async () => {
  const t = bed();
  await t.load();
  t.blocker.restarted(false, "no player");
  assert.match(t.blocker.status().problem, /^Sound may lag/);
  for (let i = 0; i < 3; i++) {
    await t.advance(10000);
    t.blocker.restarted(false, "no player"); // (each try answered: it failed again)
  }
  await t.advance(60000);
  assert.strictEqual(t.restarts, 3, "three more tries, then it stops");
  t.blocker.restarted(true, null, "pause/play");
  assert.strictEqual(t.blocker.status().problem, null);
});

test("the same stream's list asked again while it plays keeps its feeds and its break", async () => {
  const t = bed({ feeds: { [SITE]: liveFeed(SITE) } });
  await t.warm();
  await t.poll(media("own", 100, "llaa", { podAt: 102 }));
  await t.load();
  assert.strictEqual(t.blocker.status().banner, "Blocking ads (1080p)");
  await t.poll(media("own", 101, "laaa", { podAt: 102 }));
  assert.strictEqual(t.tokens().length, 3, "the kept lists read again");
});

test("withoutAds keeps the stream's own source marker and its live segments", () => {
  const text = '#EXTM3U\n#EXT-X-DATERANGE:ID="s",CLASS="twitch-stream-source",START-DATE="2026-12-14T12:00:00Z",X-TV-TWITCH-STREAM-SOURCE="live"\n'
    + "#EXTINF:2.000,live\nhttps://edge.example/1.ts\n#EXT-X-TWITCH-PREFETCH:https://edge.example/2.ts\n";
  assert.strictEqual(MorAdblock.withoutAds(text, () => "x"), text);
});

test("adTiming reads the break's start, length and the newest segment's end", () => {
  const t = MorAdblock.adTiming(media("own", 100, "llaa", { podAt: 102 }));
  assert.strictEqual(t.podStart, T0 + 102 * 2000);
  assert.strictEqual(t.podS, 30);
  assert.strictEqual(t.edge, T0 + 104 * 2000);
});

test("a backup type names its player type and platform", () => {
  assert.deepStrictEqual(MorAdblock.typeParts("site@android"), { playerType: "site", platform: "android" });
  assert.deepStrictEqual(MorAdblock.typeParts("autoplay"), { playerType: "autoplay", platform: "android" });
  assert.deepStrictEqual(MorAdblock.typeParts("embed"), { playerType: "embed", platform: "web" });
});

test("usher addresses keep the player's own parameters with another token", () => {
  const url = MorAdblock.usherUrl(MASTER_URL, { value: '{"a":1}', signature: "s" });
  assert.ok(url.startsWith("https://usher.ttvnw.net/api/channel/hls/somechannel.m3u8?allow_source=true&player_backend=mediaplayer&"));
  assert.ok(url.endsWith(`sig=s&token=${encodeURIComponent('{"a":1}')}`));
});

test("only Twitch's own ad server is refused", () => {
  assert.ok(MorAdblock.isBlockedHost("ads.twitch.tv"));
  assert.ok(!MorAdblock.isBlockedHost("gql.twitch.tv"));
  assert.ok(!MorAdblock.isBlockedHost("spade.twitch.tv"));
});

test("END_CORRECTION_MS and SEARCH_MS are what the label and the player can live with", () => {
  assert.ok(END_CORRECTION_MS >= 2000, "more than one segment's length: no jump at every poll");
  assert.ok(SEARCH_MS < 10000, "the player's playlist request isn't held past its own patience");
});

test("a playlist read with nothing new past its step is the streamer's stall, per channel, over the window", async () => {
  const MorAdblock = require("../background/adblock.js");
  let now = 1000;
  const b = new MorAdblock.Blocker({ http: { get: async () => { throw new Error("no"); }, post: async () => { throw new Error("no"); } },
    clock: () => now, timers: { setTimeout, clearTimeout }, log: () => {}, changed: () => {}, blocked: () => {}, say: () => {} });
  const url = "https://euc1.playlist.ttvnw.net/v1/playlist/abc.m3u8";
  const list = (n) => `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.000,live\nhttps://x/${n}.ts\n`;
  const poll = async (n, step = 1000) => { now += step; await b.process(url, list(n)); };
  assert.strictEqual(b.sourceStallMs("a stream on euc1.playlist.ttvnw.net", 30000), 0, "nothing read yet");
  // read every second, a new segment every 2 s: the usual step, no stall
  for (let n = 1; n <= 10; n++) { await poll(n); await poll(n); }
  const name = [...b.streams.values()][0].channel;
  assert.strictEqual(b.sourceStallMs(name, 30000), 0);
  assert.strictEqual(b.sourceStallMs("another_channel", 30000), 0);
  // a slow connection: read late, every 5 s, but new segments each time: no stall
  for (let n = 11; n <= 20; n += 2) await poll(n, 5000);
  assert.strictEqual(b.sourceStallMs(name, 30000), 0);
  // two short stalls 15 s apart, each 4 s with nothing new (1.5 s past the step): added up over the window
  let n = 21;
  for (const _ of [1, 2]) {
    await poll(++n);
    for (let i = 0; i < 4; i++) await poll(n); // (read each second, nothing new)
    await poll(++n);
    for (let i = 0; i < 5; i++) { await poll(n); await poll(++n); } // (the usual step again)
  }
  assert.strictEqual(b.sourceStallMs(name, 30000), 3000);
  // past the window it's forgotten
  for (let m = n + 1; m < n + 40; m++) await poll(m, 2000);
  assert.strictEqual(b.sourceStallMs(name, 30000), 0);
});

// A playlist whose ad is announced (its markers) but not listed yet: every segment still the stream's own.
const announced = (prefix) => media(prefix, 100, "llla", { podAt: 103 })
  .replace(/#EXTINF:2.000,Amazon\|abc\nhttps:\/\/ads.example\/[^\n]+\n/, "");

test("an ad announced before its segments are listed: no prefetch reaches the player (it fetched the ad that way)", async () => {
  const t = bed();
  await t.load();
  const text = announced("own");
  assert.ok(text.includes("twitch-stitched-ad") && text.includes("#EXT-X-TWITCH-PREFETCH"));
  const out = await t.poll(text);
  assert.ok(!out.includes("#EXT-X-TWITCH-PREFETCH"), "no prefetch");
  assert.ok(!out.includes("twitch-stitched-ad"), "no ad marker");
  assert.ok(out.includes("https://edge.example/own/102.ts"), "the stream's own segments kept");
});

test("a feed that announces the ad isn't taken as free of it: the next one is", async () => {
  const t = bed({ feeds: { [SITE]: () => announced(SITE), [PBYP]: () => null, [AUTO]: liveFeed(AUTO) } });
  await t.warm();
  const out = await t.poll(media("own", 100, "llaa", { podAt: 102 }));
  assert.strictEqual(out, media(AUTO, 100, "lll"));
});

test("Twitch's maf-ad marker alone, which sits on playlists with no ad near, keeps prefetch and a clean feed", async () => {
  const maf = (text) => text.replace("#EXT-X-VERSION:3\n", '#EXT-X-VERSION:3\n#EXT-X-DATERANGE:ID="maf-1",CLASS="twitch-maf-ad",'
    + 'START-DATE="2026-12-14T11:00:00.000Z",PLANNED-DURATION=30\n');
  const t = bed({ feeds: { [SITE]: () => maf(media(SITE, 100, "lll")), [PBYP]: () => null, [AUTO]: liveFeed(AUTO) } });
  await t.warm();
  const own = await t.poll(maf(media("own", 100, "lll")));
  assert.ok(own.includes("#EXT-X-TWITCH-PREFETCH"), "prefetch kept");
  const out = await t.poll(media("own", 100, "llaa", { podAt: 102 }));
  assert.ok(out.includes(`https://edge.example/${SITE}/`), "the site feed taken as free of the ad");
});

test("the break is over once the newest segment is the stream's own, though the ad's are still in the window", async () => {
  const t = bed();
  await t.load();
  await t.poll(media("own", 100, "llaa", { podAt: 102 }));
  assert.ok(t.blocker.status().banner, "a break: the label is up");
  const out = await t.poll(media("own", 100, "llaal", { podAt: 102 }));
  const s = t.blocker.status();
  assert.strictEqual(s.banner, null, "the stream is back: no label");
  assert.strictEqual(s.onPlayer, false);
  assert.ok(t.blocker.isBlank("https://ads.example/own/103.ts"), "the ad's segments left in the window still answered empty");
  assert.ok(out.includes("https://edge.example/own/104.ts"));
});

test("the stream moved onto the VPN (the unlock's switch): its feeds asked directly are dropped and asked again", async () => {
  const t = bed();
  await t.warm();
  const before = t.tokens().length;
  assert.ok(before > 0);
  t.blocker.routeChanged("somechannel");
  assert.strictEqual(t.blocker.snapshot().streams[0].backups.length, 0, "the direct lists are gone");
  await t.poll(media("own", 94, "llll"));
  await t.advance(0);
  assert.ok(t.tokens().length > before, "asked again at the next poll outside a break");
  t.blocker.routeChanged("other"); // (another channel's switch leaves this stream's lists alone)
  assert.ok(t.blocker.snapshot().streams[0].backups.length > 0);
});

test("a feed's list asked before the stream moved onto the VPN isn't kept when its answer comes after", async () => {
  const t = bed();
  await t.load();
  await t.poll(media("own", 90, "llll"));
  await t.advance(PREWARM_DELAY_MS);
  const asking = t.poll(media("own", 92, "llll")); // (the asks go out, their answers not yet in)
  t.blocker.routeChanged("somechannel");
  await asking;
  await t.advance(0);
  assert.strictEqual(t.blocker.snapshot().streams[0].backups.length, 0);
  const before = t.tokens().length;
  await t.poll(media("own", 94, "llll")); // (no failure counted: asked again through the tunnel at once)
  await t.advance(0);
  assert.ok(t.tokens().length > before);
});

test("the stream moved onto the VPN in a break played on a feed: the break stays on that feed", async () => {
  const t = bed({ feeds: { [SITE]: liveFeed(SITE) } });
  await t.warm();
  await t.poll(media("own", 100, "laa", { podAt: 101 }));
  const feed = t.blocker.snapshot().streams[0].servedType;
  assert.ok(feed, "the break is on a feed");
  t.blocker.routeChanged("somechannel");
  await t.poll(media("own", 101, "aaa", { podAt: 101 }));
  assert.strictEqual(t.blocker.snapshot().streams[0].servedType, feed, "still on it, not held");
});
