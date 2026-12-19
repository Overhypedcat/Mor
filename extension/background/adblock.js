// The ad blocker, after vaft (pixeltris/TwitchAdSolutions and ryanbr's maintained fork) and Purple AdBlock's
// measurements (docs/twitch-ads.md): it looks at the live playlists a tab's player downloads.
//   - The list of qualities (usher): remembered, so each quality can be matched to another feed of the stream.
//   - The stream's other feeds (BACKUP_TYPES, each asked for as another player, with the viewer's login) are asked for
//     outside breaks only, a few seconds after the stream plays and again as they age: a feed asked for during a
//     break gets the ad too.
//   - A media playlist with an ad in it (a segment not titled "live"): the first of those feeds read free of the ad
//     is handed to the player in its place, and stays for the rest of the break (a switch back and forth threw the
//     player's picture thousands of seconds off: the user's log, 2026-12-13). With none free of it, the player's own
//     playlist (or the feed it is on) is handed on, and each of its ad segments is answered with an empty clip
//     (BLANK_SEGMENT, background/main.js; vaft's): the player holds the stream's last frame, silent, until the ad is
//     over. (Twitch's player fetches a data: address in a playlist as a path under the playlist's own, which fails:
//     Error #2000 after ~10 s, seen live 2026-12-14; so the ad segment's own address is kept and its answer replaced.) Its low-latency prefetch is taken out
//     meanwhile, so it can't load an ad segment ahead.
//   - Twitch's ad markers are taken out of every playlist, so its own ad overlay never comes up.
//   - At a break's end Twitch's player is paused and played (its sound back in step with the picture).
// The label at the top left of the player says what it does and, with the stream held, how long the ad has left
// (endsAt: by the clock, only ever down).
// One Blocker per tab. No browser APIs here: the requests, the clock and the timers are handed in.
"use strict";

const MorAdblock = (() => {
  const H = typeof MorHls !== "undefined" ? MorHls : require("../lib/hls.js");
  const { urlKey } = H;

  // The other feeds, the most wanted first: "type@platform" (autoplay is always Android's, 360p). Asked with the
  // viewer's login, Android's types and picture-by-picture were free of the ad at 26 of 27 mid-rolls, embed and site
  // on the web at none (Purple AdBlock's census, 2026-12-11).
  const BACKUP_TYPES = ["site@android", "picture-by-picture@android", "autoplay"];
  const SOURCE_STEP_MS = 2500; // a playlist read with nothing new longer than this (segments come every 2 s) stalled
  const STALLS_KEPT_MS = 60000; // its stalls are remembered this long
  const SEARCH_MS = 6000; // the longest a playlist is held while the feeds are read (the player asks again after)
  const PREWARM_DELAY_MS = 4000; // the feeds are asked for once the stream has played this long outside a break
  const LIST_REFRESH_MS = 10 * 60 * 1000; // ...and again when their list is this old (a token says ~20 minutes)
  const LIST_RETRY_MS = 30000; // a feed that couldn't be had is asked for again after this long
  const WATCHING_MS = 6000; // a watched stream polls every ~2 seconds; quiet this long means none is open
  const BREAK_LEFT_MS = 15000; // a break whose stream hasn't polled this long is over for the viewer (paused, left)
  const SESSION_MAX_IDLE_MS = 30 * 60 * 1000;
  const MAX_PREVIEW_VARIANTS = 500;
  const BLANKS_KEPT_MS = 2 * 60 * 1000; // an ad segment's empty clip is remembered this long (vaft: 120 s)
  // The time left is counted to the end of the break in the playlist, plus this much: Twitch's player plays a few
  // seconds behind the newest segment.
  const PLAYER_LAG_MS = 2000;
  // A new reckoning of the end replaces the running count only when it is this much sooner (the count never goes up,
  // and doesn't jump by a segment's length at every poll).
  const END_CORRECTION_MS = 3000;
  const RESTART_RETRY_MS = [2000, 4000, 8000];
  const PROBLEM_KEPT_MS = 30000; // a problem is shown this long after it last happened

  const GQL_URL = "https://gql.twitch.tv/gql";
  const CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko"; // Twitch's public web client id
  const TOKEN_QUERY_HASH = "ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9";
  // The headers of the page's own asks to Twitch's GQL sent with Mor's token asks too, as vaft sends them
  // (lowercase name -> as sent): logged in, a viewer with Turbo or a subscription gets feeds without ads.
  const PAGE_HEADERS = { "authorization": "Authorization", "client-integrity": "Client-Integrity",
    "client-version": "Client-Version", "client-session-id": "Client-Session-Id" };

  // An empty MP4 (vaft's AdSegmentCache answer): what the player gets for an ad segment.
  const BLANK_SEGMENT = "data:video/mp4;base64,AAAAKGZ0eXBtcDQyAAAAAWlzb21tcDQyZGFzaGF2YzFpc282aGxzZgAABEltb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAYagAAAAAAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAAABqHRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAURtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAALuAAAAAAFXEAAAAAAAtaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAADvbWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAACzc3RibAAAAGdzdHNkAAAAAAAAAAEAAABXbXA0YQAAAAAAAAABAAAAAAAAAAAAAgAQAAAAALuAAAAAAAAzZXNkcwAAAAADgICAIgABAASAgIAUQBUAAAAAAAAAAAAAAAWAgIACEZAGgICAAQIAAAAQc3R0cwAAAAAAAAAAAAAAEHN0c2MAAAAAAAAAAAAAABRzdHN6AAAAAAAAAAAAAAAAAAAAEHN0Y28AAAAAAAAAAAAAAeV0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAoAAAAFoAAAAAAGBbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAA9CQAAAAABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABLG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAOxzdGJsAAAAoHN0c2QAAAAAAAAAAQAAAJBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAoABaABIAAAASAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAOmF2Y0MBTUAe/+EAI2dNQB6WUoFAX/LgLUBAQFAAAD6AAA6mDgAAHoQAA9CW7y4KAQAEaOuPIAAAABBzdHRzAAAAAAAAAAAAAAAQc3RzYwAAAAAAAAAAAAAAFHN0c3oAAAAAAAAAAAAAAAAAAAAQc3RjbwAAAAAAAAAAAAAASG12ZXgAAAAgdHJleAAAAAAAAAABAAAAAQAAAC4AAAAAAoAAAAAAACB0cmV4AAAAAAAAAAIAAAABAACCNQAAAAACQAAA";

  // What can go wrong: a few words, then the whole story (lib/shared.js splitProblem).
  const PROBLEMS = {
    backups: ["No ad-free feed", "No feed of the stream without the ad could be had, so the stream waits on its last picture until the ad is over"],
    failed: ["Ad blocker failed", "A playlist couldn't be worked on, ads may play"],
    playlist: ["Needs an update", "A live stream's playlist Mor doesn't know, ads may play"],
    restart: ["Sound may lag", "Twitch's player couldn't be paused and played again after the ad break, so its sound may be out of step with the picture; pausing and playing it puts it back"],
  };
  const LASTING = ["restart"]; // (until it works or a new stream starts, not PROBLEM_KEPT_MS)

  // What it says (the hub, and the label on the player while a break is on)
  const WATCHING = "No ads so far";
  const SEARCHING = "Looking for an ad-free feed";
  const BLOCKING = "Blocking ads"; // + the quality: a feed free of the ad plays
  const HELD = "No ad-free feed found"; // the stream holds its last picture; the page adds the time left
  const BREAK_OVER = "Ad break over";
  const LAST_HELD = "Last ad break waited out"; // (a break no feed free of the ad was found for, over)
  const BREAK_LEFT = "Stopped during an ad break"; // no playlist asked for any more: paused, or the stream left

  // Player types Twitch uses for previews and other players that aren't the stream being watched.
  const PREVIEW_PLAYER_TYPES = ["autoplay", "preview_theatre_mode", "creator_mode_preview", "clips",
    "creator_stories", "frontpage", "thunderdome", "channel_home_live", "squad_primary", "squad_secondary"];

  // the playlists

  const CHANNEL = /\/channel\/hls\/([^/?]+)\.m3u8/;

  function isMasterPlaylist(url) {
    return url.includes("usher.ttvnw.net") && CHANNEL.test(url);
  }

  // A live media playlist on Twitch's playlist servers, known or not.
  function isLiveMediaPlaylist(url) {
    const path = urlKey(url);
    if (!path.endsWith(".m3u8")) return false;
    return path.includes("video-weaver.") || path.includes(".playlist.ttvnw.net/") || path.includes("/v1/playlist/");
  }

  // A segment's title line that isn't the stream's own ("live"): an ad (vaft's test).
  const isAdTitle = (line) => line.startsWith("#EXTINF") && !line.includes(",live");

  // The addresses of a media playlist's ad segments, oldest first.
  function adSegments(text) {
    const lines = H.lines(text);
    const out = [];
    for (let i = 0; i < lines.length - 1; i++) {
      if (!isAdTitle(lines[i])) continue;
      const next = lines.slice(i + 1).find((line) => line.trim() !== "" && !line.startsWith("#"));
      if (next) out.push(next.trim());
    }
    return out;
  }

  // Twitch's ad markers: they put its player into its ad state (its overlay, its count, its link to the ad).
  function isAdMarker(line) {
    if (!line.startsWith("#EXT-X-DATERANGE")) return false;
    if (line.includes('CLASS="twitch-stitched-ad"') || line.includes('CLASS="twitch-maf-ad"')
      || line.includes('CLASS="twitch-ad-quartile"')) return true;
    return line.includes('CLASS="twitch-stream-source"') && !line.includes('X-TV-TWITCH-STREAM-SOURCE="live"');
  }

  // Whether a playlist has an ad in it or announced: an ad segment, or Twitch's stitched-ad marker, which comes before
  // the ad's segments are listed (its next segments, prefetched, can be the ad already: seen 2026-12-14, two 4 s
  // stretches of ad played that way; vaft's "stitched" test). Not its maf-ad marker: that one sits on playlists with
  // no ad near for a minute and more (his logs, 2026-12-13: a quarter of one channel's polls).
  function hasAdIn(lines) {
    return lines.some(isAdTitle) || lines.some((line) => line.startsWith("#EXT-X-DATERANGE")
      && line.includes('CLASS="twitch-stitched-ad"'));
  }

  // The playlist as the player gets it: ad markers out, and with an ad in it or announced no prefetch, and each ad
  // segment's address handed to blankFor (address -> the address to put in its place).
  function withoutAds(text, blankFor) {
    const lines = H.lines(text);
    const hasAds = hasAdIn(lines);
    const out = [];
    let adNext = false;
    for (const line of lines) {
      if (isAdMarker(line)) continue;
      if (hasAds && line.startsWith("#EXT-X-TWITCH-PREFETCH:")) continue;
      if (isAdTitle(line)) {
        adNext = true;
        out.push(line);
        continue;
      }
      if (adNext && line.trim() !== "" && !line.startsWith("#")) {
        adNext = false;
        out.push(blankFor(line.trim()));
        continue;
      }
      out.push(line);
    }
    return out.join("\n") + (text.endsWith("\n") ? "\n" : "");
  }

  // What a playlist says of its break: {podStart (ms, the playlist's clock: when the break began: the first ad's
  // marker's start; with that marker gone, the earliest later one's start less the ads before it, taken as long as
  // it), exact (podStart is the first ad's own), podS (its whole length, s), edge (ms: the end of the newest
  // segment)}, each null when it can't be read.
  function adTiming(text) {
    let podStart = null;
    let exact = false;
    let podS = null;
    let edge = null;
    let time = null;
    let pendingDuration = null;
    for (const line of H.lines(text)) {
      if (line.startsWith("#EXT-X-DATERANGE") && line.includes('CLASS="twitch-stitched-ad"')) {
        const a = H.attributes(line);
        const start = a["START-DATE"] ? Date.parse(a["START-DATE"]) : NaN;
        const position = Number(a["X-TV-TWITCH-AD-POD-POSITION"]) || 0;
        const duration = Number(a.DURATION) || 0;
        if (!Number.isNaN(start) && position === 0) {
          podStart = exact ? Math.min(podStart, start) : start;
          exact = true;
        } else if (!Number.isNaN(start) && !exact) {
          // (a later ad's length says little of the ones before it: only the earliest such marker is counted back)
          const began = start - position * duration * 1000;
          if (podStart == null || began < podStart) podStart = began;
        }
        const filled = Number(a["X-TV-TWITCH-AD-POD-FILLED-DURATION"]);
        if (filled > 0) podS = Math.max(podS || 0, filled);
      } else if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) {
        const at = Date.parse(line.slice("#EXT-X-PROGRAM-DATE-TIME:".length).trim());
        time = Number.isNaN(at) ? null : at;
      } else if (line.startsWith("#EXTINF:")) {
        pendingDuration = parseFloat(line.slice("#EXTINF:".length));
      } else if (pendingDuration != null && line.trim() !== "" && !line.startsWith("#")) {
        if (time != null && pendingDuration > 0) {
          edge = time + pendingDuration * 1000;
          time = edge; // (the next segment follows, unless its own date says otherwise)
        }
        pendingDuration = null;
      }
    }
    return { podStart, exact, podS, edge };
  }

  // the tokens and feeds

  // "site@android" -> {playerType: "site", platform: "android"}; with no platform given, autoplay is Android's (360p),
  // every other the web's.
  function typeParts(type) {
    const at = type.indexOf("@");
    const playerType = at < 0 ? type : type.slice(0, at);
    return { playerType, platform: at >= 0 ? type.slice(at + 1) : playerType === "autoplay" ? "android" : "web" };
  }

  function tokenRequestBody(channel, type) {
    const { playerType, platform } = typeParts(type);
    return JSON.stringify({
      operationName: "PlaybackAccessToken",
      variables: { isLive: true, login: channel, isVod: false, vodID: "", playerType, platform },
      extensions: { persistedQuery: { version: 1, sha256Hash: TOKEN_QUERY_HASH } },
    });
  }

  // -> {value, signature}, or null when Twitch handed none out.
  function parseToken(body) {
    let data;
    try {
      data = JSON.parse(body);
    } catch (error) {
      return null;
    }
    if (Array.isArray(data)) data = data[0];
    const token = data && data.data && data.data.streamPlaybackAccessToken;
    if (!token || typeof token.value !== "string" || typeof token.signature !== "string") return null;
    return { value: token.value, signature: token.signature };
  }

  // What a token says of how Twitch sees its ask, for the log: logged in or not, and its ad flags. (Never the user's
  // id, address or device: only whether there is one.)
  function describeToken(value) {
    let token;
    try {
      token = JSON.parse(value);
    } catch (error) {
      return "unreadable";
    }
    if (!token || typeof token !== "object") return "unreadable";
    const flag = (name) => `${name} ${token[name] === undefined ? "-" : token[name]}`;
    return [token.user_id ? "logged in" : "logged out", flag("show_ads"), flag("server_ads"), flag("hide_ads"),
      flag("turbo"), flag("subscriber"), `as ${token.player_type || "?"}/${token.platform || "?"}`].join(", ");
  }

  // The player's own usher address with the token and signature swapped for another player type's.
  function usherUrl(masterUrl, token) {
    const queryStart = masterUrl.indexOf("?");
    const base = queryStart >= 0 ? masterUrl.slice(0, queryStart) : masterUrl;
    let query = "";
    if (queryStart >= 0) {
      for (const parameter of masterUrl.slice(queryStart + 1).split("&")) {
        if (parameter === "" || parameter.startsWith("token=") || parameter.startsWith("sig=")) continue;
        query += parameter + "&";
      }
    }
    return `${base}?${query}sig=${encodeURIComponent(token.signature)}&token=${encodeURIComponent(token.value)}`;
  }

  // The player type in the access token of an usher address, such as 'site', or null.
  function tokenPlayerType(url) {
    const token = /[?&]token=([^&]+)/.exec(url);
    if (!token) return null;
    let json;
    try {
      json = decodeURIComponent(token[1].replace(/\+/g, " "));
    } catch (error) {
      return null;
    }
    const playerType = /"player_type"\s*:\s*"([^"]+)"/.exec(json);
    return playerType ? playerType[1] : null;
  }

  // Previews (the front page's player, the ones that play on hover) ask for their token as another player type.
  // Twitch's small player above the chat counts as one: it opens around a break, often with an ad (or a pre-roll) of
  // its own, and is hidden and muted (content/mini-player.js); its playlists must never stand for the stream watched.
  function isPreview(url) {
    if (url.includes("picture-by-picture")) return true;
    const playerType = tokenPlayerType(url);
    return playerType != null && (playerType.includes("feed") || playerType.includes("preview")
      || PREVIEW_PLAYER_TYPES.includes(playerType));
  }

  // 640x360 -> 360p; sound only (no size) gives null.
  function qualityLabel(resolution) {
    if (resolution == null) return null;
    const x = resolution.indexOf("x");
    return x < 0 ? resolution : resolution.slice(x + 1) + "p";
  }

  // The headers of a token ask: Twitch's web client id, a device id of Mor's own, and the page's own (pageHeaders).
  function tokenHeaders(page, deviceId) {
    const headers = { "Client-ID": CLIENT_ID, "X-Device-Id": deviceId, "Content-Type": "text/plain;charset=UTF-8" };
    for (const [name, value] of Object.entries(page || {})) {
      const known = PAGE_HEADERS[name.toLowerCase()];
      if (known && typeof value === "string" && value !== "" && value !== "undefined") headers[known] = value;
    }
    return headers;
  }

  // A device id as Twitch's web player makes one: 32 letters and digits.
  function newDeviceId() {
    const letters = "abcdefghijklmnopqrstuvwxyz0123456789";
    const bytes = new Uint8Array(32);
    if (typeof crypto !== "undefined" && crypto.getRandomValues) crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return Array.from(bytes, (b) => letters[b % letters.length]).join("");
  }

  // A playlist's address in a few characters, to tell the playlists in the log apart.
  function shortUrl(url) {
    const key = urlKey(url);
    const name = key.slice(key.lastIndexOf("/") + 1).replace(/\.m3u8$/, "");
    let host = "";
    try { host = new URL(key).host.split(".")[0]; } catch (error) { /* an address that can't be read */ }
    return `${host}/${name.length > 16 ? `${name.slice(0, 6)}..${name.slice(-8)}` : name}`;
  }

  // one loaded live stream

  class Stream {
    constructor(channel, masterUrl, variants, now) {
      this.channel = channel;
      this.masterUrl = masterUrl; // the usher address the player asked (null: its list of qualities wasn't seen)
      this.variants = variants;
      this.createdAt = now;
      this.lastSeen = Number.NEGATIVE_INFINITY;
      this.backups = new Map(); // backup type -> {variants, at}: its list of qualities
      this.asking = new Map(); // backup type -> the ask for its list on its way
      this.failedAt = new Map(); // backup type -> when its list last couldn't be had
      this.route = 0; // counts the tab's way to Twitch changing (onto the VPN): lists asked the old way are dropped
      this.firstPoll = null; // when the stream's playlist was first polled outside a break
      this.inAd = false;
      this.breakFeed = null; // the backup type played in this break: it stays until the break is over
      this.midroll = false;
      this.breakStart = 0;
      this.served = null; // what played in the break's last poll: "clean" (a feed free of the ad) or "held"
      this.servedType = null;
      this.podStart = null; // (ms, the playlist's clock) the break's start and length, as its markers say
      this.podExact = false; // (podStart is the first ad's own marker's)
      this.podS = null;
      this.endsAt = null; // (ms, the PC's clock) when the ad is over, as the label counts it
      this.requestedAds = new Set(); // pre-roll ad segments fetched (vaft)
      // The streamer's side stalling: its playlist read and nothing new in it, longer than the segments' own step.
      this.newest = null; // the newest segment its playlist listed
      this.newestAt = Number.NEGATIVE_INFINITY; // when that changed
      this.sameAt = Number.NEGATIVE_INFINITY; // the last read that still had it as the newest
      this.stalls = []; // [{at, ms}] each stretch the playlist had nothing new past SOURCE_STEP_MS, once it ended
    }
  }

  class Blocker {
    // http: {get(url, signal) -> Promise<{status, body}>, post(url, headers, body, signal) -> the same}, each
    //   ending by itself (a timeout) and rejecting when the request failed
    // clock: () -> ms; timers: {setTimeout, clearTimeout}; log: (text) -> void
    // changed: () -> void, called when what status() says may have changed
    // blocked: () -> void, called once for each ad break a feed free of the ad played through (the hub's count)
    // restart: () -> void, pauses and plays Twitch's player in the tab (its sound back in step)
    // pageHeaders: () -> the headers of the page's own asks to Twitch's GQL
    // prewarm: the other feeds are asked for while the stream plays outside breaks (off: never, for tests)
    constructor({ http, clock = () => Date.now(), log = () => {}, changed = () => {}, blocked = () => {},
      // (a browser's timers only work called as its own, not as this object's)
      timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (timer) => clearTimeout(timer) },
      detailed = () => false, deviceId = newDeviceId(), restart = () => {}, pageHeaders = () => ({}),
      prewarm = true }) {
      this.http = http;
      this.clock = clock;
      this.timers = timers;
      this.log = log;
      this.changed = changed;
      this.blocked = blocked;
      this.detailed = detailed;
      this.deviceId = deviceId;
      this.restart = restart;
      this.pageHeaders = pageHeaders;
      this.prewarm = prewarm;
      this.streams = new Map(); // a quality's playlist (urlKey) -> its Stream
      this.previewVariants = new Set();
      this.blanks = new Map(); // ad segment address -> {uri, at}
      this.activity = null;
      this.breakStream = null; // the stream whose break the label speaks of
      this.problems = new Map(); // kind -> {detail, at}
      this.restartRetry = null; // {timer, tries}
      this.breaks = 0;
    }

    // what it's doing, for the hub and the player's label

    // -> {activity, problem ('few words | whole story' or null), banner (the label's words or null), endsAt (ms or
    // null: the ad's end, with the stream held), until (ms: the label goes then unless told again), onPlayer, breaks}
    status(now = this.clock()) {
      let problem = null;
      let latest = Number.NEGATIVE_INFINITY;
      for (const [kind, told] of this.problems) {
        if (now - told.at >= PROBLEM_KEPT_MS && !LASTING.includes(kind)) {
          this.problems.delete(kind);
        } else if (told.at >= latest) {
          latest = told.at;
          const [short, story] = PROBLEMS[kind];
          problem = `${short} | ${story}${told.detail ? `: ${told.detail}` : ""}`;
        }
      }
      const s = this.breakStream;
      if (s && s.inAd && now - s.lastSeen >= BREAK_LEFT_MS) {
        s.inAd = false;
        this.breakStream = null;
        this.activity = BREAK_LEFT;
      }
      const on = Boolean(this.breakStream && this.breakStream.inAd);
      return { activity: this.activity, problem, banner: on ? this.activity : null,
        endsAt: on && this.breakStream.served === "held" ? this.breakStream.endsAt : null,
        until: on ? this.breakStream.lastSeen + BREAK_LEFT_MS : 0, onPlayer: on, breaks: this.breaks };
    }

    report(kind, detail) {
      const now = this.clock();
      let before = this.problems.get(kind);
      if (before && now - before.at >= PROBLEM_KEPT_MS) before = null; // (it had cleared: this is it coming back)
      this.problems.delete(kind); // (set again as the newest)
      this.problems.set(kind, { detail: detail || "", at: now });
      if (!before || before.detail !== (detail || "")) {
        this.log(`Problem (${kind}): ${PROBLEMS[kind][1]}${detail ? `: ${detail}` : ""}`);
        this.changed();
      }
    }

    say(activity) {
      if (this.activity === activity) return;
      this.activity = activity;
      this.changed();
    }

    // How it stands now, for a report: plain data.
    snapshot() {
      const now = this.clock();
      const streams = [...new Set(this.streams.values())].map((s) => ({
        channel: s.channel, listSeen: s.masterUrl != null, inAd: s.inAd, midroll: s.midroll,
        seenAgoMs: now - s.lastSeen, served: s.served, servedType: s.servedType,
        breakAgoMs: s.inAd ? now - s.breakStart : null, podS: s.podS,
        endsInMs: s.endsAt == null ? null : s.endsAt - now,
        variants: s.variants.map((v) => `${v.resolution || "audio"} ${v.codecs || ""}`.trim()),
        backups: [...s.backups.entries()].map(([type, b]) => ({ type, qualities: b.variants.length, agoMs: now - b.at })),
      }));
      return { activity: this.activity, breaks: this.breaks, blanks: this.blanks.size,
        problems: [...this.problems.entries()].map(([kind, p]) => ({ kind, detail: p.detail, agoMs: now - p.at })),
        streams };
    }

    // which requests are its own to look at

    // Called for playlist requests that aren't looked at, to notice the ones that slip past (Twitch changed its
    // addresses).
    checkRequest(url) {
      if (url == null || !url.includes(".m3u8") || this.shouldInspect(url)) return;
      const path = urlKey(url);
      if (path.includes("usher.") && path.endsWith(".m3u8") && !path.includes("/vod/")
        && !url.includes("picture-by-picture")) this.report("playlist", path);
    }

    // Whether a stream is being watched right now.
    isWatching() {
      const now = this.clock();
      for (const s of this.streams.values()) if (s.masterUrl && now - s.lastSeen < WATCHING_MS) return true;
      return false;
    }

    // Whether a stream in the tab is in a break now (its player plays another feed, or empty clips).
    inBreak() {
      const now = this.clock();
      for (const s of this.streams.values()) if (s.inAd && now - s.lastSeen < WATCHING_MS) return true;
      return false;
    }

    // How long, within the last windowMs, the channel's watched playlist was read with nothing new in it, past the
    // segments' own step: its streamer's side stalling (the video waiting then isn't the connection's doing). A slow
    // connection reads it late, but with new segments each time, so this stays near 0 then.
    sourceStallMs(channel, windowMs) {
      const now = this.clock();
      let most = 0;
      for (const s of this.streams.values()) {
        if (s.channel !== channel || now - s.lastSeen >= WATCHING_MS || s.newest === null) continue;
        let ms = s.stalls.filter((g) => g.at > now - windowMs).reduce((sum, g) => sum + g.ms, 0);
        ms += Math.max(0, s.sameAt - s.newestAt - SOURCE_STEP_MS); // (the stretch still going on)
        most = Math.max(most, ms);
      }
      return most;
    }

    shouldInspect(url) {
      if (url == null || !url.includes(".m3u8") || this.previewVariants.has(urlKey(url))) return false;
      return isMasterPlaylist(url) || this.streams.has(urlKey(url)) || isLiveMediaPlaylist(url);
    }

    // The playlist to hand to the player in place of body.
    async process(url, body) {
      if (isMasterPlaylist(url)) {
        this.onMasterPlaylist(url, body);
        return body;
      }
      return this.onMediaPlaylist(url, body);
    }

    onMasterPlaylist(url, body) {
      const m = CHANNEL.exec(url);
      if (!m) return;
      const now = this.clock();
      this.forgetIdle(now);
      const channel = m[1].toLowerCase();
      const variants = H.parseMaster(body);
      if (isPreview(url)) {
        // Previews have no ads to block; their qualities are remembered only to leave them alone.
        for (const variant of variants) {
          const key = urlKey(variant.url);
          this.previewVariants.delete(key); // moved to the newest end: one opened again is kept longest
          this.previewVariants.add(key);
        }
        for (const key of this.previewVariants) {
          if (this.previewVariants.size <= MAX_PREVIEW_VARIANTS) break;
          this.previewVariants.delete(key);
        }
        return;
      }
      if (variants.length === 0) return; // not a list of qualities (the stream is offline, Twitch said no)
      // The same stream asked for again while it plays (Twitch's player starting over): its feeds and its break go on.
      let stream = null;
      for (const s of this.streams.values()) {
        if (s.channel === channel && s.masterUrl && now - s.lastSeen < WATCHING_MS
          && (!stream || s.lastSeen > stream.lastSeen)) stream = s;
      }
      const again = stream != null;
      if (again) {
        stream.masterUrl = url;
        for (const v of variants) if (!H.variantByUrl(stream.variants, v.url)) stream.variants.push(v);
      } else {
        stream = new Stream(channel, url, variants, now);
      }
      for (const v of variants) this.streams.set(urlKey(v.url), stream);
      this.log(`Watching ${channel} as ${tokenPlayerType(url)}: `
        + variants.map((v) => `${v.resolution == null ? "audio" : v.resolution} ${v.codecs}`).join(", "));
      if (again) return;
      this.stopRestartRetry();
      for (const kind of [...this.problems.keys()]) this.problems.delete(kind);
      this.breakStream = null;
      this.activity = WATCHING;
      this.changed();
    }

    // The tab's stream of this channel now goes through the VPN (the 1440p unlock's switch after the start): its other
    // feeds, asked directly so far, have neither its qualities nor its codec (HEVC), so they're asked again, through
    // the tunnel, at the next poll outside a break.
    routeChanged(channel) {
      for (const stream of new Set(this.streams.values())) {
        if (stream.channel !== channel) continue;
        stream.route += 1;
        // (the feed a break plays on stays for that break (its addresses work from any route), stale: it's asked
        // again, through the tunnel, at the first poll after the break)
        const playing = stream.inAd && stream.breakFeed ? stream.backups.get(stream.breakFeed) : null;
        stream.backups.clear();
        if (playing) stream.backups.set(stream.breakFeed, { ...playing, at: Number.NEGATIVE_INFINITY });
        stream.failedAt.clear();
        stream.asking.clear();
      }
    }

    // The stream's other feeds asked for outside a break: once it has played PREWARM_DELAY_MS, and again when a
    // list is LIST_REFRESH_MS old (the old one kept until then) or LIST_RETRY_MS after it couldn't be had.
    keepLists(stream, now) {
      if (!this.prewarm || !stream.masterUrl) return;
      if (stream.firstPoll == null) stream.firstPoll = now;
      if (now - stream.firstPoll < PREWARM_DELAY_MS) return;
      for (const type of BACKUP_TYPES) {
        const list = stream.backups.get(type);
        if (list && now - list.at < LIST_REFRESH_MS) continue;
        const failed = stream.failedAt.get(type);
        if (stream.asking.has(type) || (failed != null && now - failed < LIST_RETRY_MS)) continue;
        this.backupList(stream, type).catch((error) => {
          if (error.moved) return; // (asked again through the tunnel at the next poll: no failure)
          stream.failedAt.set(type, this.clock());
          this.log(`The ${type} feed of ${stream.channel} couldn't be had: ${error.message}`);
        });
      }
    }

    async onMediaPlaylist(url, body) {
      const now = this.clock();
      let stream = this.streams.get(urlKey(url)) || null;
      const ads = adSegments(body);
      if (!stream) {
        if (ads.length === 0 && !isLiveMediaPlaylist(url)) return body;
        // Its list of qualities wasn't seen (a stream already playing when the ad blocker started): its ads are
        // served empty all the same, with no other feed to look for.
        stream = new Stream(`a stream on ${shortUrl(url).split("/")[0]}`, null, [], now);
        this.streams.set(urlKey(url), stream);
      }
      stream.lastSeen = now;
      const lines = H.lines(body);
      const newest = lines.filter((line) => line.trim() !== "" && !line.startsWith("#")).pop() || null;
      if (newest !== stream.newest) {
        const stalled = stream.sameAt - stream.newestAt - SOURCE_STEP_MS;
        // (not while an ad is on or announced: Twitch's playlist stands still a few seconds as it puts one in)
        if (stream.newest !== null && stalled > 0 && !stream.inAd && !hasAdIn(lines)) {
          stream.stalls.push({ at: now, ms: stalled });
        }
        while (stream.stalls.length && now - stream.stalls[0].at > STALLS_KEPT_MS) stream.stalls.shift();
        stream.newest = newest;
        stream.newestAt = now;
      }
      stream.sameAt = now;
      // The break is on while the newest segment is an ad: once the stream's own comes back, the player is on it
      // (the ad's segments stay in the playlist's window 10-20 s more: ending the break only when they were gone
      // kept the label up over the stream: his report, 2026-12-14). Those left over are still answered empty.
      if (ads.length === 0 || (newest !== null && !ads.includes(newest.trim()))) {
        if (stream.inAd) this.breakOver(stream, now);
        if (ads.length === 0) this.keepLists(stream, now); // (no feed asked while an ad is in the window)
        return withoutAds(body, ads.length ? (u) => this.blankFor(H.resolve(url, u), now) && u : (u) => u);
      }
      if (!stream.inAd) this.breakStarts(stream, body, now);
      this.reckonEnd(stream, body, now);
      // (a pre-roll's ad segments are fetched once each, as vaft does, so Twitch sees them loaded)
      if (!stream.midroll) {
        const next = ads.find((u) => !stream.requestedAds.has(u));
        if (next) {
          stream.requestedAds.add(next);
          this.http.get(next).catch(() => { /* only for Twitch's count */ });
        }
      }
      const variant = H.variantByUrl(stream.variants, url);
      const found = stream.masterUrl && variant ? await this.findFeed(stream, variant) : null;
      const base = found ? found.url : url;
      const clean = Boolean(found && found.clean);
      if (clean && !stream.breakFeed) stream.breakFeed = found.type;
      const served = withoutAds(found ? found.text : body, (u) => this.blankFor(H.resolve(base, u), now) && u);
      const was = `${stream.served}/${stream.servedType}`;
      stream.served = clean ? "clean" : "held";
      stream.servedType = found ? found.type : null;
      if (`${stream.served}/${stream.servedType}` !== was) {
        this.log(clean ? `Playing the ${found.type} feed (${found.resolution || "audio"}) in the ad's place on ${stream.channel}`
          : `No ad-free feed on ${stream.channel}${found ? ` (the ${found.type} feed got the ad too, its ads served empty)` : ""}: `
            + "the stream waits on its last picture");
      }
      this.breakStream = stream;
      if (clean) {
        const quality = qualityLabel(found.resolution);
        this.say(quality ? `${BLOCKING} (${quality})` : BLOCKING);
      } else {
        this.report("backups", !stream.masterUrl ? "the stream's list of qualities wasn't seen (loading the page again lets Mor look for one)"
          : !variant ? "the quality being watched isn't in the stream's list of qualities"
            : found ? "the ad-free feed got the ad too"
              : stream.backups.size === 0 ? "no other feed was ready before the break (one asked for during it gets the ad too)"
                : "every other feed of the stream had the ad as well");
        this.say(HELD);
      }
      this.changed(); // (the label's count)
      return served;
    }

    breakStarts(stream, body, now) {
      stream.inAd = true;
      stream.breakFeed = null;
      stream.breakStart = now;
      stream.midroll = /ROLL-TYPE="MIDROLL"/i.test(body);
      stream.served = null;
      stream.servedType = null;
      stream.podStart = null;
      stream.podExact = false;
      stream.podS = null;
      stream.endsAt = null;
      stream.requestedAds.clear();
      this.breakStream = stream;
      this.log(`Ad break (${stream.midroll ? "mid-roll" : "pre-roll"}) on ${stream.channel}`);
      this.say(SEARCHING);
    }

    // When the ad is over, by the PC's clock: the break's end in the playlist's clock, less the newest segment's end
    // there, from now, plus the player's lag. Only ever sooner (END_CORRECTION_MS), never later.
    reckonEnd(stream, body, now) {
      const t = adTiming(body);
      // (the first ad's own start, once seen, stands; a start counted back from a later ad only stands in for it)
      if (t.podStart != null && t.exact) {
        stream.podStart = stream.podExact ? Math.min(stream.podStart, t.podStart) : t.podStart;
        stream.podExact = true;
      } else if (t.podStart != null && !stream.podExact) {
        stream.podStart = stream.podStart == null ? t.podStart : Math.min(stream.podStart, t.podStart);
      }
      if (t.podS != null) stream.podS = Math.max(stream.podS || 0, t.podS);
      const start = stream.podStart;
      if (start == null || stream.podS == null || t.edge == null) return;
      const endsAt = now + (start + stream.podS * 1000 - t.edge) + PLAYER_LAG_MS;
      if (stream.endsAt == null || endsAt < stream.endsAt - END_CORRECTION_MS) stream.endsAt = endsAt;
    }

    breakOver(stream, now) {
      stream.inAd = false;
      const clean = stream.served === "clean";
      this.log(`Ad break over on ${stream.channel} after ${Math.round((now - stream.breakStart) / 1000)} s`
        + (clean ? `, ended on the ${stream.servedType} feed` : ", waited out"));
      if (clean) {
        this.breaks += 1;
        this.blocked();
      }
      if (this.breakStream === stream) this.breakStream = null;
      this.problems.delete("backups"); // (it was this break's)
      this.say(clean ? BREAK_OVER : LAST_HELD);
      this.changed();
      this.stopRestartRetry();
      this.log(`Pausing and playing Twitch's player on ${stream.channel}, so its sound is in step after the break`);
      this.restart();
    }

    // An ad segment (its full address) to be answered with the empty clip when the player fetches it (isBlank):
    // remembered while it can be in a playlist.
    blankFor(url, now) {
      for (const [key, at] of this.blanks) if (now - at >= BLANKS_KEPT_MS) this.blanks.delete(key);
      this.blanks.set(url, now);
      return url;
    }

    // Whether the player's request for this address is an ad segment to answer with the empty clip.
    isBlank(url) {
      return this.blanks.has(url);
    }

    // The feed to play in the break, in the player's quality: the one the break is on already (whatever it has now),
    // else the first of the kept feeds read free of the ad. Only lists asked for before the break are read (one
    // asked for during it gets the ad too). -> {type, text, resolution, clean}, or null (the player's own then).
    async findFeed(stream, variant) {
      const search = (async () => {
        for (const type of stream.breakFeed ? [stream.breakFeed] : BACKUP_TYPES) {
          const list = stream.backups.get(type);
          const pick = list ? H.closestVariant(list.variants, variant) : null;
          if (!pick) continue;
          const text = await this.fetchPlaylist(pick.url);
          if (text == null) {
            if (stream.breakFeed) this.log(`The ${type} feed of ${stream.channel} couldn't be read`);
            continue;
          }
          const found = { type, text, url: pick.url, resolution: pick.resolution, clean: !hasAdIn(H.lines(text)) };
          if (found.clean || stream.breakFeed) return found;
        }
        return null;
      })();
      let timer = null;
      const late = new Promise((resolve) => { timer = this.timers.setTimeout(() => resolve("late"), SEARCH_MS); });
      const found = await Promise.race([search, late]);
      this.timers.clearTimeout(timer);
      if (found === "late") {
        this.log(`The other feeds of ${stream.channel} took over ${SEARCH_MS / 1000} s to read`);
        return null;
      }
      return found;
    }

    // A backup type's list of qualities for the stream, asked for afresh (one ask at a time per type; the kept one
    // stays until the new one is had).
    backupList(stream, type) {
      if (stream.asking.has(type)) return stream.asking.get(type);
      const route = stream.route;
      const ask = (async () => {
        const token = await this.fetchToken(stream.channel, type);
        if (!token) throw new Error("no access token");
        const response = await this.http.get(usherUrl(stream.masterUrl, token));
        if (response.status < 200 || response.status >= 300) throw new Error(`usher returned ${response.status}`);
        const variants = H.parseMaster(response.body);
        if (variants.length === 0) throw new Error("no qualities in its list");
        const list = { variants, at: this.clock() };
        if (stream.route !== route) throw Object.assign(new Error("asked before the stream moved onto the VPN"), { moved: true });
        stream.backups.set(type, list);
        stream.failedAt.delete(type);
        return list;
      })();
      stream.asking.set(type, ask);
      const done = () => { if (stream.asking.get(type) === ask) stream.asking.delete(type); };
      ask.then(done, done);
      return ask;
    }

    // The media playlist, or null when it couldn't be loaded.
    async fetchPlaylist(url) {
      try {
        const response = await this.http.get(url);
        return response.status >= 200 && response.status < 300 ? response.body : null;
      } catch (error) {
        return null;
      }
    }

    async fetchToken(channel, playerType) {
      const headers = tokenHeaders(this.pageHeaders(), this.deviceId);
      const response = await this.http.post(GQL_URL, headers, tokenRequestBody(channel, playerType));
      // (what Twitch made of the ask; header names only, never their values)
      const sent = Object.keys(headers).filter((name) => name !== "Client-ID" && name !== "Content-Type").join(", ");
      if (response.status < 200 || response.status >= 300) {
        this.log(`Token ${playerType} for ${channel} refused: ${response.status} (sent ${sent})`);
        return null;
      }
      const token = parseToken(response.body);
      this.log(`Token ${playerType} for ${channel}: ${token ? describeToken(token.value) : "none in the answer"} (sent ${sent})`);
      return token;
    }

    // after a break: Twitch's player paused and played

    // How pausing and playing the player went (content/player-restart.js). One that didn't happen is tried again a
    // few times (its notice stays meanwhile).
    restarted(ok, why, how) {
      if (ok) {
        this.stopRestartRetry();
        this.log(`Twitch's player's sound put back in step${how ? ` (${how})` : ""}`);
        if (this.problems.delete("restart")) this.changed();
        return;
      }
      this.report("restart", why);
      const tries = this.restartRetry ? this.restartRetry.tries + 1 : 1;
      this.stopRestartRetry();
      if (tries > RESTART_RETRY_MS.length) return;
      const timer = this.timers.setTimeout(() => {
        this.log(`Pausing and playing Twitch's player, try ${tries + 1}`);
        this.restart();
      }, RESTART_RETRY_MS[tries - 1]);
      this.restartRetry = { timer, tries };
    }

    stopRestartRetry() {
      if (this.restartRetry) this.timers.clearTimeout(this.restartRetry.timer);
      this.restartRetry = null;
    }

    forgetIdle(now) {
      for (const [key, s] of this.streams) {
        if (now - Math.max(s.lastSeen, s.createdAt) > SESSION_MAX_IDLE_MS) this.streams.delete(key);
      }
    }
  }

  // Twitch's own ad server: its banner and display ads come from there. (Where Twitch counts what was watched is
  // left alone: channel points and drops go by it.)
  const BLOCKED_HOSTS = ["ads.twitch.tv"];

  function isBlockedHost(host) {
    if (!host) return false;
    let name = host.toLowerCase();
    if (name.endsWith(".")) name = name.slice(0, -1);
    return BLOCKED_HOSTS.some((domain) => name === domain || name.endsWith("." + domain));
  }

  // The empty clip's bytes, as the player gets them in an ad segment's place.
  function blankBytes() {
    return Uint8Array.from(atob(BLANK_SEGMENT.slice(BLANK_SEGMENT.indexOf(",") + 1)), (c) => c.charCodeAt(0));
  }

  return { Blocker, Stream, BACKUP_TYPES, LIST_REFRESH_MS, LIST_RETRY_MS, BLANKS_KEPT_MS, typeParts, BLANK_SEGMENT, blankBytes, PAGE_HEADERS, PROBLEMS, BLOCKED_HOSTS,
    PREWARM_DELAY_MS, SEARCH_MS, PLAYER_LAG_MS, END_CORRECTION_MS, BREAK_LEFT_MS, PROBLEM_KEPT_MS,
    WATCHING, SEARCHING, BLOCKING, HELD, BREAK_OVER, LAST_HELD, BREAK_LEFT,
    isBlockedHost, isMasterPlaylist, isLiveMediaPlaylist, isPreview, tokenPlayerType, tokenRequestBody, parseToken,
    usherUrl, qualityLabel, tokenHeaders, describeToken, adSegments, isAdMarker, withoutAds, adTiming };
})();

if (typeof module !== "undefined") module.exports = MorAdblock;
