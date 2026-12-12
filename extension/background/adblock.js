// The ad blocker: looks at the live playlists a tab's player downloads.
//   - The list of qualities (usher): remembered, so each quality can be matched to a copy of the stream later.
//   - A media playlist without ads: handed on as Twitch sent it.
//   - Ad markers only (a slot Twitch's page fills itself): the markers are taken out, so the player shows no ad there.
//   - An ad stitched into the stream (a break: the playlist's newest segment is an ad): handed on as Twitch sent it,
//     its markers kept, so Twitch's own player knows it plays an ad (the page covers it while it says so:
//     content/ad-state.js, content/twitch.js), unless a copy of the stream, asked for as another player, was read free
//     of the ad during the break: then that copy plays in its place at once, stitched on with continuous numbering
//     and marked as the stream being back, while it stays free of it (user, 2026-12-12: 2.2.0 waited for 10 s clean
//     first, and as copies get the ad 4-8 s in, it never played one; "at least it felt like sometimes it did
//     something"). A copy that gets the ad is dropped: Twitch's own ad goes on, announced to its player again.
// Copies come from a few player types asked for logged out as the stream loads and read every WARM_READ_MS from then
// on, every poll during a break. Nothing is cut out, held back or frozen: a stream that stands still on a cut ad makes
// Twitch's player reload itself into a fresh pre-roll, and a copy that turns into an ad mid-break hands the player an
// ad on a clock thousands of seconds off the stream's (it stalls). (Measured in the user's logs, December 2026: copies
// were clean for 4-8 s into a break, then had the ad as well. Its ad is never used: Twitch's own goes on instead.)
// One Blocker per tab. No browser APIs here: the requests, the clock and the timers are handed in.
"use strict";

const MorAdblock = (() => {
  const H = typeof MorHls !== "undefined" ? MorHls : require("../lib/hls.js");
  const { urlKey } = H;

  // The copies of the stream kept, the most wanted first (asked as Twitch's Android app, logged out, each as a device
  // of its own: Purple AdBlock measured logged-out Android asks clean where every logged-in one had the ad; site is
  // the full quality, picture-by-picture and autoplay 360p).
  const COPY_TYPES = ["site@android~anon", "picture-by-picture@android~anon", "autoplay~anon"];
  // A copy read free of the ad this long into a break plays in its place: 0, a read made during the break (one from
  // before it says nothing of the break's ad). Was 10 s in 2.2.0 (see the top).
  const PROVEN_MS = 0;
  const WARM_READ_MS = 20000; // a copy is read this often outside breaks (its own pre-roll goes by unseen)
  const COPY_WAIT_MS = 1000; // how long a poll in a break waits for the copy it plays to be read afresh
  const COPY_READ_FAILURES = 2; // reads in a row a copy may fail before its token is asked for afresh
  const COPY_ASK_AGAIN_MS = 30000; // a copy whose token couldn't be had is asked for again after this long
  // Twitch's player is paused and played again once per break a copy played in, and at most RESTARTS_KEPT times
  // in RESTARTS_WINDOW_MS (a restart Twitch answered with an ad of its own can't lead to restart after restart).
  const RESTARTS_KEPT = 3;
  const RESTARTS_WINDOW_MS = 10 * 60 * 1000;
  // A restart that didn't happen is tried again after these waits, then every last one, until it does or a new
  // stream starts.
  const RESTART_RETRY_MS = [2000, 4000, 8000, 16000, 32000, 60000];

  const SESSION_MAX_IDLE_MS = 30 * 60 * 1000;
  const REASSIGNMENT_WINDOW_MS = 30 * 1000;
  // A stream moved to another playlist server polls there a poll's time (~2 s) after its last poll at the old
  // address; a playlist polled closer than this to the stream's own poll is another player's.
  const CONCURRENT_POLL_MS = 1000;
  const MOVED_AFTER_MS = 2500; // a stream's old address not polled this long has stopped: the stream moved
  const STANDALONE_MAX_IDLE_MS = 2 * 60 * 1000;
  const PREWARM_DELAY_MS = 4000; // the copies are asked for this long after a stream loads, if it plays
  const WATCHING_MS = 6000; // a watched stream polls every ~2 seconds; quiet this long means none is open
  const QUALITY_LEFT_MS = 6000; // how long a quality can go without a poll before it counts as left
  const MAX_PREVIEW_VARIANTS = 500;
  const HELD_LABEL_MS = 5000; // the player's label goes this long after the last poll served a copy (paused mid-break)
  const BANNER_MS = 15000; // the banner goes this long after the last poll that had an ad in it
  // A problem is shown this long after it last happened: one that goes on is said again with every poll, one whose
  // cause is gone clears by itself.
  const PROBLEM_KEPT_MS = 30000;

  const GQL_URL = "https://gql.twitch.tv/gql";
  const CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko"; // Twitch's public web client id
  const TOKEN_QUERY_HASH = "ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9";

  // What can go wrong: a few words, then the whole story (lib/shared.js splitProblem).
  const PROBLEMS = {
    markers: ["Needs an update", "Twitch marks ads in a way Mor doesn't know yet, ads may play"],
    backups: ["No ad-free feed", "No ad-free feed of the stream could be had, so the ad is covered"],
    cover: ["Ads not covered", "Twitch's player couldn't be followed on this page, so the ads it plays aren't covered"],
    failed: ["Ad blocker failed", "A playlist couldn't be worked on, ads may play"],
    playlist: ["Needs an update", "A live stream's playlist Mor doesn't know, ads may play"],
    restarts: ["Sound may lag", "Twitch's player wasn't paused and played again after this ad break, so its sound may be out of step with the picture; pausing and playing it puts it back"],
    restart: ["Sound may lag", "Twitch's player couldn't be paused and played again after the ad break, so its sound may be out of step with the picture; pausing and playing it puts it back"],
  };

  // Problems that stay until their cause is gone, not PROBLEM_KEPT_MS: the player out of step goes on until it
  // starts again (restarted, newStream).
  const LASTING = ["restart", "restarts", "cover"];

  const WATCHING = "No ads so far";
  const AD_PLAYED = "Ad covered"; // (an ad Twitch's player played, under Mor's cover: lib/shared.js says it so too)
  const BREAK_OVER = "Ad break over";
  // (the viewer's word for a copy of the stream is "feed": the cover, the hub and the problems say it so)
  const NOT_PROVEN_YET = "no feed has been read free of the ad in this break yet";
  const STILL_CHECKED = "Twitch's other feeds of the stream are still being checked";
  const COPY_WAITING = [NOT_PROVEN_YET, STILL_CHECKED];
  const NO_COPY_AT_ALL = "no other feed of the stream could be had from Twitch";
  const COPIES_HAVE_AD = "Twitch's other feeds of the stream have the ad as well";
  const NO_SUCH_QUALITY = "Twitch's other feeds of the stream don't have the quality being watched";
  const LISTS_UNSEEN = "the stream's list of qualities wasn't seen; loading the page again lets Mor look for an ad-free feed";
  const SWITCHING = "Ad-free feed found, switching to it";
  const LINE_HELD_MS = 4000; // the cover's second line stays at least this long (copies can turn clean and back)

  // The cover's second line: where the search for an ad-free feed stands, in a few words (why: copyFor's).
  function coverLine(why) {
    if (why === STILL_CHECKED) return "Looking for an ad-free feed";
    if (why === NOT_PROVEN_YET) return "Ad-free feed found, checking it";
    if (why === COPIES_HAVE_AD) return "No ad-free feed yet: Twitch's other feeds have the ad too";
    if (why === NO_COPY_AT_ALL) return "Couldn't get an ad-free feed from Twitch";
    if (why === NO_SUCH_QUALITY) return "No ad-free feed in this quality";
    return "No ad-free feed: reload the page to look for one";
  }
  const LAST_COVERED = "Last ad break covered"; // (a break no copy played in, over: the hub says so in the past)
  const BREAK_LEFT = "Stopped during an ad break"; // no playlist asked for any more: paused, or the stream left

  // Player types Twitch uses for previews and other players that aren't the stream being watched.
  const PREVIEW_PLAYER_TYPES = ["autoplay", "preview_theatre_mode", "creator_mode_preview", "clips",
    "creator_stories", "frontpage", "thunderdome", "channel_home_live", "squad_primary", "squad_secondary"];

  // A break is on in a playlist whose newest segment is an ad: an ad further back has been played (or passed by) and
  // the stream goes on after it.
  function adAtHead(playlist) {
    const segments = playlist.segments;
    return segments.length > 0 && segments[segments.length - 1].ad;
  }

  // The tag that tells Twitch's player the stream is back after its ad (it ends its ad state, as Twitch's own
  // playlist does at a break's end), put on a copy's first segment when it takes over from an ad the player had.
  let streamBackNumber = 0;
  // (at: ms, or H.SEGMENT_DATE: dated at the segment it is put before)
  function streamBackTag(at) {
    const date = at === H.SEGMENT_DATE ? at : new Date(Number.isFinite(at) ? at : Date.now()).toISOString();
    return `#EXT-X-DATERANGE:ID="mor-stream-back-${++streamBackNumber}",CLASS="twitch-stream-source",`
      + `START-DATE="${date}",X-TV-TWITCH-STREAM-SOURCE="live"`;
  }

  const isStreamBack = (tag) => tag.includes('CLASS="twitch-stream-source"') && tag.includes('X-TV-TWITCH-STREAM-SOURCE="live"');

  // The playlist's newest stitched-ad and ad-source markers under new ids, dated at (ms): an ad announced again to
  // Twitch's player. -> the lines, or null when it has none.
  let adAgainNumber = 0;
  // The tags put before a playlist's first segment.
  function withTagsAtFirstSegment(text, tags) {
    const lines = text.split("\n");
    const first = lines.findIndex((line) => line.startsWith("#EXTINF") || line.startsWith("#EXT-X-PROGRAM-DATE-TIME"));
    if (first < 0) return text;
    const segment = H.parseMedia(text).segments[0];
    lines.splice(first, 0, H.datedAt(tags, segment ? segment.programDateTime : H.UNKNOWN_TIME));
    return lines.join("\n");
  }

  // (elapsedS: how long the break has gone on: the length of the break left goes with it)
  // (at: ms, or H.SEGMENT_DATE: dated at the segment it is put before)
  // (podS: the break's length seen earlier, for a window whose newest stitched-ad marker doesn't carry it)
  function adAgainTags(text, at, elapsedS = 0, podS = null) {
    const time = at === H.SEGMENT_DATE ? at : new Date(Number.isFinite(at) ? at : Date.now()).toISOString();
    const lines = H.lines(text).filter((line) => line.startsWith("#EXT-X-DATERANGE"));
    const newest = (cls) => lines.filter((line) => line.includes(`CLASS="${cls}"`)
      && (cls !== "twitch-stream-source" || !line.includes('X-TV-TWITCH-STREAM-SOURCE="live"'))).at(-1);
    const n = ++adAgainNumber;
    const renamed = [newest("twitch-stitched-ad"), newest("twitch-stream-source")].filter(Boolean)
      .map((line) => line.replace(/ID="([^"]*)"/, `ID="$1-mor-again-${n}"`).replace(/START-DATE="[^"]*"/, `START-DATE="${time}"`)
        .replace(/X-TV-TWITCH-AD-POD-FILLED-DURATION="([\d.]+)"/, (all, filled) =>
          `X-TV-TWITCH-AD-POD-FILLED-DURATION="${Math.max(1, Math.round(Number(filled) - elapsedS))}"`))
      .map((line) => !line.includes('CLASS="twitch-stitched-ad"') || line.includes("X-TV-TWITCH-AD-POD-FILLED-DURATION")
        || !(podS > 0) ? line : `${line},X-TV-TWITCH-AD-POD-FILLED-DURATION="${Math.max(1, Math.round(podS - elapsedS))}"`);
    return renamed.length > 0 && renamed[0].includes("twitch-stitched-ad") ? renamed.join("\n") : null;
  }

  function randomDeviceId() {
    const characters = "abcdefghijklmnopqrstuvwxyz0123456789";
    let id = "";
    for (let i = 0; i < 32; i++) id += characters[Math.floor(Math.random() * characters.length)];
    return id;
  }

  // the access token of a player type, asked for as the page asks for its own (its headers: tokenHeaders)

  // "site@android" -> {playerType: "site", platform: "android", anon: false}; autoplay is always asked as Android
  // (360p); "~anon" at the end: asked logged out.
  function typeParts(type) {
    const anon = type.endsWith("~anon");
    const name = anon ? type.slice(0, -"~anon".length) : type;
    const at = name.indexOf("@");
    const playerType = at < 0 ? name : name.slice(0, at);
    const platform = at < 0 ? (playerType === "autoplay" ? "android" : "web") : name.slice(at + 1);
    return { playerType, platform, anon };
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
  function isPreview(url) {
    const playerType = tokenPlayerType(url);
    return playerType != null && (playerType.includes("feed") || playerType.includes("preview")
      || PREVIEW_PLAYER_TYPES.includes(playerType));
  }

  const CHANNEL = /\/channel\/hls\/([^/?]+)\.m3u8/;

  function isMasterPlaylist(url) {
    return url.includes("usher.ttvnw.net") && CHANNEL.test(url) && !url.includes("picture-by-picture");
  }

  // A live media playlist on Twitch's playlist servers, known or not.
  function isLiveMediaPlaylist(url) {
    const path = urlKey(url);
    if (!path.endsWith(".m3u8")) return false;
    return path.includes("video-weaver.") || path.includes(".playlist.ttvnw.net/") || path.includes("/v1/playlist/");
  }

  // 640x360 -> 360p; sound only (no size) gives null.
  function qualityLabel(resolution) {
    if (resolution == null) return null;
    const x = resolution.indexOf("x");
    return x < 0 ? resolution : resolution.slice(x + 1) + "p";
  }

  function isClean(playlist) {
    if (playlist == null) return false;
    const parsed = H.parseMedia(playlist);
    return parsed.segments.length > 0 && !H.hasAdSegments(parsed);
  }

  // A playlist's address in a few characters, to tell the playlists in the log apart.
  function shortUrl(url) {
    const key = urlKey(url);
    const name = key.slice(key.lastIndexOf("/") + 1).replace(/\.m3u8$/, "");
    let host = "";
    try { host = new URL(key).host.split(".")[0]; } catch (error) { /* an address that can't be read */ }
    return `${host}/${name.length > 16 ? `${name.slice(0, 6)}..${name.slice(-8)}` : name}`;
  }

  // What the player was given, for the detailed log: its numbers, the newest segment's time, the discontinuities
  // and prefetch hints in it. Stalls and the end of a break are read from these lines.
  function servedSummary(served) {
    if (served.segments.length === 0) return "no segments";
    const first = served.segments[0], last = served.segments[served.segments.length - 1];
    const discontinuities = served.segments.filter((segment) => segment.discontinuity).length;
    const prefetch = served.trailer.filter(H.isPrefetchTag).length;
    const newest = last.programDateTime === H.UNKNOWN_TIME ? "unknown"
      : new Date(last.programDateTime).toISOString().slice(11, 23);
    return `numbers ${first.sequence}-${last.sequence}, newest from ${newest}`
      + `${discontinuities > 0 ? `, ${discontinuities} discontinuities` : ""}, ${prefetch} prefetch`;
  }

  // One line per playlist asked for, for the detailed log.
  function pollSummary(session, url, playlist, quality) {
    const variant = H.variantByUrl(session.variants, session.variantUrlFor(url));
    const ads = playlist.segments.filter((segment) => segment.ad).length;
    // (not titled "live" without a stitched ad marker: if these are ads, Twitch changed its markers)
    const untitled = playlist.segments.filter((segment) => !segment.ad && !segment.live).length;
    return `Playlist ${session.channel} ${variant ? variant.resolution || "audio" : "?"} ${shortUrl(url)}: `
      + `sequence ${playlist.mediaSequence}, ${playlist.segments.length} segments, ${ads} ads`
      + `${untitled > 0 ? `, ${untitled} not titled live` : ""}${playlist.hasAdTags ? ", ad markers" : ""}`
      + `${quality.swappingAds ? ", in break" : ""}`;
  }

  // A piece of work on its way, and how it ended.
  function track(promise) {
    const work = { done: false, value: null, error: null, promise: null };
    work.promise = promise.then((value) => { work.done = true; work.value = value; },
      (error) => { work.done = true; work.error = error; });
    return work;
  }

  // one loaded live stream: its qualities, the stitched playlists, its copies and the one playing in a break

  class Session {
    constructor(channel, masterUrl, variants, now) {
      this.channel = channel;
      this.masterUrl = masterUrl; // the usher address the player asked; the copies reuse its parameters
      this.variants = variants;
      this.stitchers = new Map();
      this.qualities = new Map(); // quality -> {swappingAds, cleanPolls, lastPoll}
      // player type -> {master (its list of qualities, or null), asking (on its way), askedAt, reads (quality -> how
      // its copy of that quality last read: {at, playlist, url, resolution, cleanSince, failures, work})}
      this.copies = new Map();
      this.serving = new Map(); // quality -> the copy's player type playing in its place in this break
      this.breakStartedAt = null; // when the break's first ad was seen
      // A playlist no stream it knows owns, blocked on its own (its stream's list of qualities wasn't seen, or
      // another player's): no copy for it, and it never stands for the stream watched.
      this.standalone = false;
      this.quiet = false; // standalone and not the stream watched: it shows no banner
      this.inAdBreak = false;
      this.copyServed = false; // a copy played in this break (Twitch's player is paused and played at its end)
      this.onCopy = false; // the break's newest poll went out as a copy (it ends blocked, not covered)
      // In this break, on any quality: an ad went to Twitch's player (its player is in its ad state), and the player
      // was told the stream is back on a copy since.
      this.adServed = false;
      this.markedBack = false;
      this.againTags = null; // the ad announced again, put on each playlist of a quality not stitched until the break ends
      this.podS = null; // the break's length (s) from Twitch's markers, once seen
      this.againDated = null; // {tags: againTags, dated: those tags dated, for a quality not stitched}
      this.againPlaced = false; // the ad announced again is on a segment given to the player (on some quality)
      this.adMarkers = null; // the break's newest ad marker lines
      this.podStart = null; // the break's pod marker's START-DATE (ms)
      this.lastSeen = now;
      this.loadedAt = now;
      this.lastVariantUrl = null; // the quality polled most recently
      this.aliases = new Map(); // addresses Twitch moved a quality to -> that quality's own address
      this.numbering = { sequenceOffset: 0, discontinuityOffset: 0 }; // shared by the stream's qualities
      this.said = null; // what the log last said its break is answered with
    }

    variantUrlFor(url) {
      const alias = this.aliases.get(urlKey(url));
      return alias != null ? alias : url;
    }

    stitcherFor(url) {
      const key = urlKey(this.variantUrlFor(url)); // a moved playlist continues the same stitched stream
      if (!this.stitchers.has(key)) this.stitchers.set(key, new H.Stitcher(this.numbering));
      return this.stitchers.get(key);
    }

    qualityFor(url) {
      const key = urlKey(this.variantUrlFor(url));
      if (!this.qualities.has(key)) {
        this.qualities.set(key, { swappingAds: false, cleanPolls: 0, lastPoll: 0 });
      }
      return this.qualities.get(key);
    }

    // Ends breaks of qualities the player has left (no poll for a while), for example when it switched quality
    // during an ad. True if that ended the break as a whole.
    endLeftBreaks(now, url) {
      let ended = false;
      let stillInBreak = false;
      for (const state of this.qualities.values()) {
        if (!state.swappingAds) continue;
        if (now - state.lastPoll >= QUALITY_LEFT_MS) {
          Object.assign(state, { swappingAds: false, cleanPolls: 0 });
          ended = true;
        } else {
          stillInBreak = true;
        }
      }
      if (!ended || stillInBreak) return false;
      this.resetAfterBreak(urlKey(this.variantUrlFor(url)), now);
      return true;
    }

    // The break of the quality url belongs to is over. True if that ended the break as a whole; false while
    // another quality the player still polls is in it.
    endAdSwap(url, now) {
      const key = urlKey(this.variantUrlFor(url));
      Object.assign(this.qualityFor(url), { swappingAds: false, cleanPolls: 0 });
      this.serving.delete(key);
      for (const other of this.qualities.values()) {
        // (a quality the player switched away from mid-break would otherwise hold it open for good)
        if (other.swappingAds && now - other.lastPoll < QUALITY_LEFT_MS) return false;
      }
      for (const other of this.qualities.values()) {
        Object.assign(other, { swappingAds: false });
      }
      this.resetAfterBreak(key, now);
      return true;
    }

    // polledKey: the quality being polled now; its stitcher hands back to Twitch's playlist itself.
    resetAfterBreak(polledKey, now) {
      // A quality left mid-break would keep the numbers it had then: switched back to later, it would answer far
      // behind the stream. Started afresh instead. (one the player still polls finishes its own hand-back)
      for (const [key, stitcher] of this.stitchers) {
        const polled = this.qualities.get(key);
        if (key !== polledKey && stitcher.rewriting && (!polled || now - polled.lastPoll >= QUALITY_LEFT_MS)) {
          this.stitchers.delete(key);
        }
      }
      this.said = null;
      this.serving.clear();
      this.breakStartedAt = null;
      this.onCopy = false;
      this.adServed = false;
      this.markedBack = false;
      this.againTags = null;
      this.podS = null;
      this.againDated = null;
      this.againPlaced = false;
      this.adMarkers = null;
      this.podStart = null;
    }
  }

  class Blocker {
    // http: {get(url, signal) -> Promise<{status, body}>, post(url, headers, body, signal) -> the same}, each
    //   ending by itself (a timeout) and rejecting when the request failed
    // clock: () -> ms; timers: {setTimeout, clearTimeout}; log: (text) -> void
    // changed: () -> void, called when what status() says may have changed
    // detailed: () -> whether every playlist asked for and handed out gets a line in the log (for problem reports)
    // blocked: () -> void, called once for each ad break blocked (the hub's count since Mor was installed)
    constructor({ http, clock = () => Date.now(), log = () => {}, changed = () => {}, blocked = () => {},
      // (a browser's timers only work called as its own, not as this object's)
      timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (timer) => clearTimeout(timer) },
      detailed = () => false, deviceId = randomDeviceId(), restart = () => {},
      prewarm = true }) {
      this.detailed = detailed;
      this.blocked = blocked;
      // prewarm: the copies are asked for as a stream loads (a token asked inside a break gets a pre-roll of its own)
      this.prewarm = prewarm;
      // restart: () -> void, pauses and plays Twitch's player in the tab (a break a copy played in is over: Twitch's
      // web player lines its sound up with the picture only when it starts)
      this.restart = restart;
      this.restarts = []; // when Twitch's player was started again, the newest last
      this.restartRetry = null; // {timer, tries} while a restart that failed is being tried again
      this.http = http;
      this.clock = clock;
      this.timers = timers;
      this.log = log;
      this.changed = changed;
      this.deviceId = deviceId;
      this.anonDeviceId = newDeviceId(); // (for the asks made logged out: not the page's device)
      this.sessionsByVariant = new Map();
      this.previewVariants = new Set(); // qualities of previews, oldest first
      this.activity = null;
      this.banner = null; // {text, until}
      this.labelled = false; // the stream on screen's last poll played a copy in its ad's place
      this.labelledAt = 0;
      this.bannerSession = null;
      this.adPlayed = false; // an ad of this break went to the player (covered on the page)
      this.coverLine = null; // the cover's second line: where the search for an ad-free feed stands
      this.coverWhy = null; // ...its reason (copyFor's)
      this.coverLineAt = Number.NEGATIVE_INFINITY;
      this.problems = new Map(); // kind -> {detail, at}
      this.breaks = 0; // ad breaks blocked in the stream watched
    }

    // what it's doing, for the hub and the player's banner

    // -> {activity, problem ('few words | whole story' or null), banner (text or null), bannerUntil, onPlayer, breaks}
    status(now = this.clock()) {
      let problem = null;
      let latest = Number.NEGATIVE_INFINITY;
      for (const [kind, told] of this.problems) {
        // (Mor's limit on restarts goes with the restarts it counts)
        const restartsFree = kind === "restarts" && this.restarts.filter((at) => now - at < RESTARTS_WINDOW_MS).length
          < RESTARTS_KEPT;
        if (restartsFree || (now - told.at >= PROBLEM_KEPT_MS && !LASTING.includes(kind))) {
          this.problems.delete(kind);
        } else if (told.at >= latest) {
          latest = told.at;
          const [short, story] = PROBLEMS[kind];
          problem = `${short} | ${story}${told.detail ? `: ${told.detail}` : ""}`;
        }
      }
      if (this.banner && now >= this.banner.until) {
        // No playlist with an ad in it since: the stream was left mid-break, or its break ended unseen.
        this.banner = null;
        this.bannerSession = null;
        this.activity = BREAK_LEFT;
      }
      if (this.activity === AD_PLAYED && this.adPlayed && this.coverSession
        && now - this.coverSession.lastSeen >= BANNER_MS) this.activity = BREAK_LEFT;
      const showing = this.banner !== null;
      // (on the player while a copy plays in the ad's place, and only a little while after the last poll that did:
      // paused, the label doesn't linger; the hub says every state)
      const onPlayer = showing && this.labelled;
      return { activity: this.activity, problem, banner: showing ? this.banner.text : null,
        bannerUntil: showing ? (onPlayer ? Math.min(this.banner.until, this.labelledAt + HELD_LABEL_MS) : this.banner.until) : 0,
        onPlayer, breaks: this.breaks, covering: this.activity === AD_PLAYED && this.coveringNow(now),
        cover: this.coverLine && this.coverSession && now - this.coverSession.lastSeen < BANNER_MS ? this.coverLine : null };
    }

    // An ad goes to Twitch's player now: its stream's playlist was polled moments ago.
    coveringNow(now = this.clock()) {
      return Boolean(this.adPlayed && this.coverSession && now - this.coverSession.lastSeen < QUALITY_LEFT_MS);
    }

    // The page covered an ad: following Twitch's player works.
    coverWorks() {
      if (this.problems.delete("cover")) this.changed();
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

    blocking(quality, session, text = "Blocking ads") {
      this.bannerSession = session; // whose break the banner is for
      this.banner = { text: quality == null ? text : `${text} (${quality})`, until: this.clock() + BANNER_MS };
      this.activity = this.banner.text; // (the hub says it in the banner's words)
      this.changed(); // (every poll of the break moves the banner's end on)
    }

    // No copy plays in this ad's place: it goes to Twitch's player, which the page covers. The hub says so and why.
    // waiting: a copy may yet take over in this break (one being checked, or not free of the ad for long enough yet):
    // what the ad blocker is doing, not a problem.
    adGotThrough(session, why) {
      this.adPlayed = true;
      this.coverSession = session;
      this.setCoverLine(coverLine(why), why);
      // (the hub says what the cover says: no problem while a feed may yet take over, "No ad-free feed" while none
      // can; both follow the held line, so they don't flicker; kept fresh each poll, logged only when new or changed)
      if (COPY_WAITING.includes(this.coverWhy)) {
        if (this.problems.delete("backups")) this.changed();
      } else if (this.coverWhy != null) {
        this.report("backups", this.coverWhy);
      }
      if (this.bannerSession === session) {
        this.banner = null;
        this.bannerSession = null;
      }
      if (this.activity === AD_PLAYED) return;
      this.activity = AD_PLAYED;
      this.changed();
    }

    // How it stands now, for a report: plain data (what a problem is read from afterwards).
    snapshot() {
      const now = this.clock();
      const sessions = [...new Set(this.sessionsByVariant.values())].map((s) => ({
        channel: s.channel, standalone: s.standalone, quiet: s.quiet, inAdBreak: s.inAdBreak,
        seenAgoMs: now - s.lastSeen, lastVariant: s.lastVariantUrl ? s.lastVariantUrl.slice(0, 160) : null,
        variants: s.variants.map((v) => `${v.resolution || "audio"} ${v.codecs || ""}`.trim()),
        breakAgoMs: s.breakStartedAt == null ? null : now - s.breakStartedAt,
        copies: [...s.copies.entries()].map(([type, c]) => ({ type, master: c.master != null, asking: Boolean(c.asking), answered: Boolean(c.answered),
          reads: [...c.reads.entries()].map(([quality, r]) => ({ quality: quality.slice(0, 160), resolution: r.resolution,
            readAgoMs: r.at == null ? null : now - r.at, cleanForMs: r.cleanSince == null ? null : now - r.cleanSince,
            failures: r.failures })) })),
        serving: [...s.serving.entries()].map(([quality, type]) => ({ quality: quality.slice(0, 160), type })),
        qualities: [...s.qualities.entries()].map(([quality, q]) => ({ quality: quality.slice(0, 160), ...q,
          lastPoll: undefined, polledAgoMs: now - q.lastPoll })),
        numbering: { ...s.numbering },
        stitchers: [...s.stitchers.entries()].map(([quality, t]) => ({ quality: quality.slice(0, 160),
          rewriting: t.rewriting, nextSequence: t.nextSequence, sequenceOffset: t.sequenceOffset,
          discontinuityOffset: t.discontinuityOffset, lastSource: t.lastSource, emptyPolls: t.emptyPolls,
          handBackWaits: t.handBackWaits, laggingSource: t.laggingSource, adsSeen: t.seenAdUris.size })),
      }));
      return { activity: this.activity, banner: this.banner, breaks: this.breaks, adPlayed: Boolean(this.adPlayed),
        problems: [...this.problems.entries()].map(([kind, p]) => ({ kind, detail: p.detail, agoMs: now - p.at })),
        sessions };
    }

    // copied: a copy played in the break's place (it counts as blocked); otherwise its ad played, covered.
    // The cover's second line now (null: none); told to the page when it changes.
    // why: the reason it says (copyFor's). A line stays LINE_HELD_MS before another replaces it, except the switch to a
    // feed and the end of the break, which are said at once.
    setCoverLine(line, why = null) {
      if (this.coverLine === line) return;
      const now = this.clock();
      // (a switch called off is said at once too: "switching to it" never stays when it won't happen)
      if (this.coverLine && line && line !== SWITCHING && this.coverLine !== SWITCHING
        && now - this.coverLineAt < LINE_HELD_MS) return;
      this.coverLine = line;
      this.coverWhy = why;
      this.coverLineAt = now;
      this.changed();
    }

    breakOver(copied) {
      this.setCoverLine(null);
      this.banner = null;
      this.bannerSession = null;
      if (copied) {
        this.activity = BREAK_OVER;
        this.breaks += 1;
        this.blocked();
      } else {
        this.activity = LAST_COVERED; // (the hub goes on saying so, in the past)
      }
      this.adPlayed = false;
      this.coverSession = null;
      this.problems.delete("backups"); // (it was this break's)
      this.changed();
    }

    // which requests are its own to look at

    // A live usher playlist it doesn't recognise, which means Twitch changed its addresses and streams go past
    // the ad blocker.
    isUnrecognizedLivePlaylist(url) {
      if (url == null || this.shouldInspect(url)) return false;
      const path = urlKey(url);
      return path.includes("usher.") && path.endsWith(".m3u8") && !path.includes("/vod/")
        && !url.includes("picture-by-picture");
    }

    // Called for playlist requests that aren't looked at, to notice the ones that slip past.
    checkRequest(url) {
      if (url == null || !url.includes(".m3u8")) return;
      if (this.isUnrecognizedLivePlaylist(url)) this.report("playlist", urlKey(url));
    }

    // Whether a stream is being watched right now (previews aren't streams here, and the front page has none).
    isWatching() {
      const now = this.clock();
      for (const session of this.sessionsByVariant.values()) {
        if (!session.quiet && session.lastVariantUrl != null && now - session.lastSeen < WATCHING_MS) return true;
      }
      return false;
    }

    shouldInspect(url) {
      if (url == null || !url.includes(".m3u8") || this.previewVariants.has(urlKey(url))) return false;
      return isMasterPlaylist(url) || this.sessionsByVariant.has(urlKey(url)) || isLiveMediaPlaylist(url);
    }

    // The playlist to hand to the player in place of body.
    async process(url, body) {
      if (isMasterPlaylist(url)) {
        this.onMasterPlaylist(url, body);
        return body;
      }
      const session = this.sessionsByVariant.get(urlKey(url)) || null;
      if (session && !session.standalone) return this.onMediaPlaylist(session, url, body);
      if (!session && !isLiveMediaPlaylist(url)) return body;
      const now = this.clock();
      const latest = this.latestSession(now);
      // The stream watched moving to another playlist server: its old address has stopped being polled, and only
      // the same stream shares segments with it. Anything else (picture-by-picture, another player, a preview
      // that wasn't recognised) must not mix its segments and ads into the stream watched.
      const quietFor = latest ? now - latest.lastSeen : 0;
      if (latest && quietFor >= (session ? MOVED_AFTER_MS : CONCURRENT_POLL_MS)) {
        if (latest.stitcherFor(latest.lastVariantUrl).recognises(H.parseMedia(body, url))) {
          return this.onMediaPlaylist(this.adoptMovedPlaylist(latest, url), url, body);
        }
      }
      if (session) return this.onMediaPlaylist(session, url, body);
      // Blocked on its own: no copy for it (that needs the list of qualities), so its ads play.
      if (!latest) {
        // Its stream's list of qualities wasn't seen: a stream that was already playing when the ad blocker
        // started. Likely the one on screen: it shows the banner.
        return this.onMediaPlaylist(this.standaloneSession(url, now, "its list of qualities wasn't seen", false),
          url, body);
      }
      return this.onMediaPlaylist(this.standaloneSession(url, now, quietFor < CONCURRENT_POLL_MS ? "another player"
        : "no segments shared with the stream watched", true), url, body);
    }

    standaloneSession(url, now, why, quiet) {
      this.forgetIdleSessions(now); // (the lists of qualities that would tidy up may never come here)
      const key = urlKey(url);
      let host = "a stream";
      try { host = `a stream on ${new URL(key).host}`; } catch (error) { /* an address that can't be read */ }
      const made = new Session(host, url, [], now);
      made.standalone = true;
      made.quiet = quiet;
      this.sessionsByVariant.set(key, made);
      this.log(`Following a playlist on its own (${why}): ${shortUrl(url)}`);
      return made;
    }

    // The stream polled most recently within the reassignment window, or null.
    latestSession(now) {
      let latest = null;
      for (const session of this.sessionsByVariant.values()) {
        if (session.standalone || session.lastVariantUrl == null || now - session.lastSeen > REASSIGNMENT_WINDOW_MS) continue;
        if (!latest || session.lastSeen > latest.lastSeen) latest = session;
      }
      return latest;
    }

    // Twitch can move a running stream to another playlist server. The new address isn't in the list of
    // qualities, so it's attached to the quality that was playing, once that one has stopped being polled.
    adoptMovedPlaylist(latest, url) {
      latest.aliases.set(urlKey(url), latest.lastVariantUrl);
      this.sessionsByVariant.set(urlKey(url), latest);
      this.log(`Playlist moved to ${shortUrl(url)}`);
      return latest;
    }

    onMasterPlaylist(url, body) {
      const m = CHANNEL.exec(url);
      if (!m) return;
      const now = this.clock();
      this.forgetIdleSessions(now);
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
        this.log(`Ignoring preview of ${channel} (${tokenPlayerType(url)})`);
        return;
      }
      if (variants.length === 0) return; // not a list of qualities (the stream is offline, Twitch said no)
      // The same stream's list asked for again while it plays (the player does at its start, and so does another
      // ad blocker for its own copies): what the hub says of the stream stays.
      let playing = null;
      for (const known of this.sessionsByVariant.values()) {
        if (!known.standalone && known.channel === channel && known.lastVariantUrl != null
          && now - known.lastSeen < WATCHING_MS && (!playing || known.lastSeen > playing.lastSeen)) playing = known;
      }
      // A list naming a playlist the player is on belongs to the stream it has: every quality in it goes on with
      // that stream's numbering, so a change of quality can't take the player's numbers back.
      let session = null;
      for (const variant of variants) {
        const held = this.sessionsByVariant.get(urlKey(variant.url));
        if (held && !held.standalone && held.channel === channel && now - held.lastSeen < WATCHING_MS
          && (!session || held.lastSeen > session.lastSeen)) session = held; // (of two, the one played last)
      }
      if (session) {
        for (const variant of variants) {
          if (!H.variantByUrl(session.variants, variant.url)) session.variants.push(variant);
        }
      } else {
        session = new Session(channel, url, variants, now);
      }
      for (const variant of variants) this.sessionsByVariant.set(urlKey(variant.url), session);
      const qualities = variants.map((v) => `${v.resolution == null ? "audio" : v.resolution} ${v.codecs}`).join(", ");
      this.log(`Watching ${channel} as ${tokenPlayerType(url)}: ${qualities}`);
      if (playing) {
        // (Twitch's player started again, by Mor after a break or by another ad blocker: the copies go on with the
        // stream, already past their own pre-rolls)
        if (playing !== session) {
          for (const [type, copy] of playing.copies) if (!session.copies.has(type)) session.copies.set(type, copy);
          if (this.prewarm) this.prewarmCopies(session);
        }
        return;
      }
      this.newStream();
      if (this.prewarm) this.prewarmCopies(session);
      // (what the hub says starts afresh for this stream)
      this.activity = WATCHING;
      this.banner = null;
      this.adPlayed = false; // (a break left before its end isn't this stream's)
      this.coverLine = null;
      this.coverWhy = null;
      this.coverSession = null;
      // (what was this stream's goes; the page not following Twitch's player is the page's, said until it does)
      for (const kind of [...this.problems.keys()]) if (kind !== "cover") this.problems.delete(kind);
      this.breaks = 0;
      this.changed();
    }

    async onMediaPlaylist(session, url, body) {
      const playlist = H.parseMedia(body, url);
      let copy = null;
      let why = "";
      if (!session.standalone) {
        const now = this.clock();
        const inBreak = adAtHead(playlist) || session.qualityFor(url).swappingAds;
        this.readCopies(session, url, now, inBreak);
        if (adAtHead(playlist)) ({ copy, why } = await this.copyFor(session, url, now, session.stitcherFor(url).lastProgramDateTime));
      }
      const wasLabelled = this.labelled;
      if (!session.quiet) this.labelled = false;
      const output = this.handleMediaPlaylist(session, url, body, playlist, copy,
        why || (session.standalone ? LISTS_UNSEEN : ""));
      if (this.labelled !== wasLabelled) this.changed(); // (the player's label comes and goes with this very poll)
      if (this.detailed()) this.log(`Served ${session.channel}: ${servedSummary(H.parseMedia(output, url))}`);
      return output;
    }

    handleMediaPlaylist(session, url, body, playlist, copy, why) {
      const now = this.clock();
      const loud = !session.quiet; // a playlist of another player (not the stream on screen) shows no banner
      session.lastSeen = now;
      session.lastVariantUrl = session.variantUrlFor(url);
      const stitcher = session.stitcherFor(url);
      const quality = session.qualityFor(url);
      quality.lastPoll = now;
      if (this.detailed()) this.log(pollSummary(session, url, playlist, quality));
      if (!H.hasAds(playlist)) {
        const suspicious = H.suspiciousMarkers(body);
        if (suspicious.length > 0) this.report("markers", suspicious.join(", "));
        if (session.inAdBreak) {
          this.log(`Ad markers gone on ${session.channel}`);
          session.inAdBreak = false;
        }
      } else if (!session.inAdBreak) {
        session.inAdBreak = true;
        this.log(`Ad markers on ${session.channel}${H.hasAdSegments(playlist) ? " (stitched ad)" : " (markers only)"}`);
        if (this.detailed()) {
          // how Twitch marks this ad, and what its segments are titled: what a change at Twitch is read from
          for (const line of H.lines(body)) {
            if (H.isAdTagLine(line)) this.log(`  ${line.slice(0, 260)}`);
          }
          const titles = new Set(playlist.segments.map((segment) => (segment.tags.find((t) => t.startsWith("#EXTINF")) || "").slice(0, 60)));
          this.log(`  segments: ${[...titles].join(" | ")}`);
        }
      }
      if (adAtHead(playlist)) {
        if (!quality.swappingAds) {
          quality.swappingAds = true;
          if (session.breakStartedAt == null) {
            session.breakStartedAt = now;
            // (the break's length from its newest marker that has one, the last break's markers being older: an ad
            // announced again later carries what's left)
            const pods = H.lines(body).filter((line) => line.startsWith("#EXT-X-DATERANGE")
              && /X-TV-TWITCH-AD-POD-FILLED-DURATION="[\d.]+"/.test(line));
            const pod = pods.at(-1);
            session.podS = pod ? Number(/X-TV-TWITCH-AD-POD-FILLED-DURATION="([\d.]+)"/.exec(pod)[1]) : null;
            // (the pod's start, by its marker: what's left is counted from there, not from when Mor first saw it)
            const start = pod && /START-DATE="([^"]+)"/.exec(pod);
            session.podStart = start ? H.parseTime(start[1]) : null;
            this.log(`Ad break on ${session.channel}`);
          }
        }
        quality.cleanPolls = 0;
        // (the break's newest ad markers, kept: an ad announced again after they left the window is built from them)
        const markers = H.lines(body).filter((line) => line.startsWith("#EXT-X-DATERANGE")
          && (line.includes('CLASS="twitch-stitched-ad"') || line.includes('CLASS="twitch-stream-source"') && !isStreamBack(line)));
        if (markers.some((line) => line.includes('CLASS="twitch-stitched-ad"'))) session.adMarkers = markers;
        if (copy) {
          if (loud) {
            this.labelled = true;
            this.labelledAt = now;
            this.blocking(qualityLabel(copy.resolution), session);
          }
          this.say(session, `Playing ${copy.playerType} ${copy.resolution} in the ad's place`, ` on ${session.channel}`);
          session.copyServed = true; // (the player is paused and played when the break is over: restartPlayer)
          session.onCopy = true;
          if (loud && this.problems.delete("backups")) this.changed();
          if (loud && this.adPlayed) this.setCoverLine(SWITCHING); // (the cover stays until Twitch's player ends its ad)
          // (an ad the player had already: Twitch's player is told the stream is back, so it ends its ad state; dated
          // at the copy's first segment it gets, so it fires when that plays, not on an ad segment before it)
          // (an ad announced again whose markers haven't reached a segment yet is taken back: the player never left
          // the stream, so it isn't told the stream is back either)
          // (taken back only if no quality has put it on a segment yet: then the player has it, and is told the stream is back)
          if (stitcher.dropPending((tag) => /-mor-again-\d+"/.test(tag)) > 0 && !session.againPlaced) session.markedBack = true;
          const back = session.adServed && !session.markedBack ? streamBackTag(H.SEGMENT_DATE) : null;
          if (back) session.markedBack = true;
          session.againTags = null;
          return stitcher.process(H.parseMedia(copy.playlist, copy.url), copy.playlist, `copy:${copy.playerType}`, false, back);
        }
        // No copy: the ad goes to Twitch's player as Twitch sent it, markers and all (the page covers it while
        // Twitch's player says it plays it). Mid-stitch (a copy that got the ad too), numbered on.
        // (a "stream is back" marker still waiting for the copy's next segment would land on the ad's: taken back, the
        // player was never told, so it's still in its ad state)
        if (stitcher.dropPending(isStreamBack) > 0) session.markedBack = false;
        // Told the stream was back on a copy, Twitch's player has left its ad state: the ad is announced to it again,
        // under new ids (one it has had already wouldn't start an ad), with what's left of the break.
        // (the first segment the player hasn't had: Mor's markers go on it)
        const firstNewIndex = stitcher.rewriting
          ? playlist.segments.findIndex((segment) => segment.programDateTime > stitcher.lastProgramDateTime) : -1;
        const firstNew = firstNewIndex >= 0 ? playlist.segments[firstNewIndex] : null;
        const elapsedS = firstNew && Number.isFinite(session.podStart) && Number.isFinite(firstNew.programDateTime)
          ? Math.max(0, (firstNew.programDateTime - session.podStart) / 1000)
          : session.breakStartedAt == null ? 0 : (now - session.breakStartedAt) / 1000;
        // (dated at the ad segment it is put before: the cover comes back when that plays, not while the copy does)
        // (a copy that played from the break's first poll on, Twitch's player never having had the ad: the ad is
        // announced the same way)
        let announce = session.markedBack || (session.onCopy && !session.adServed);
        // (the newest ad's own marker on a segment the player hasn't had: it arrives as Twitch dated it, which starts
        // that ad when it plays; announcing it again too would start it twice)
        // (only when it is on the very first new segment: ad segments before it would otherwise reach the player with
        // no marker, uncovered)
        const ownMarkerComes = firstNew != null && firstNew.tags.some((tag) => tag.includes('CLASS="twitch-stitched-ad"'));
        if (announce && ownMarkerComes) {
          stitcher.forgetAdTags(body);
          announce = false;
        }
        // (built from the break's markers seen before when this window has none left)
        // (from the markers up to the first new segment: the ad playing there, not a later one of the pod, whose own
        // marker follows and carries its count on)
        const upTo = firstNew ? playlist.segments.slice(0, firstNewIndex + 1).flatMap((segment) => segment.tags).join("\n") : body;
        const source = upTo.includes('CLASS="twitch-stitched-ad"') ? upTo : `${upTo}\n${(session.adMarkers || []).join("\n")}`;
        const again = announce ? adAgainTags(source, H.SEGMENT_DATE, elapsedS, session.podS) : null;
        if (again) {
          session.againTags = again;
          session.againDated = null;
          session.againPlaced = false;
        }
        session.adServed = true;
        session.markedBack = false;
        session.onCopy = false;
        if (loud) this.adGotThrough(session, why);
        this.say(session, stitcher.rewriting ? "The copy got the ad as well: the ad plays, covered"
          : "The ad plays, covered", ` on ${session.channel}${why ? ` (${why})` : ""}`);
        if (stitcher.rewriting) {
          // (another quality, stitched as well, polled after the ad was announced again on the first: it's told too)
          const tags = again || (session.againTags && stitcher.againGiven !== session.againTags ? session.againTags : null);
          stitcher.againGiven = session.againTags;
          // (the markers of the ad segments the copy stood in for are not carried on: dated in the past, they would
          // start the player's ad while the copy's last segments still play; Mor's, dated at their segment, do)
          if (tags) stitcher.forgetAdTags(body);
          const out = stitcher.process(playlist, body, H.NATIVE, true, tags);
          // (placed: on a segment of this quality, now or on an earlier poll)
          if (session.againTags && stitcher.againGiven === session.againTags
            && !stitcher.pendingTags.some((tag) => tag.includes("-mor-again-"))) session.againPlaced = true;
          return out;
        }
        // (a quality the player moved to in the break: its playlist as Twitch sent it, the ad announced again on it)
        const passed = stitcher.passThrough(playlist, body, true);
        if (!session.againTags) return passed;
        session.againPlaced = true;
        // (dated once, at the first segment it went on: the same ids keep the same date)
        if (session.againDated == null || session.againDated.tags !== session.againTags) {
          const first = playlist.segments[0];
          session.againDated = { tags: session.againTags,
            dated: H.datedAt(session.againTags, first ? first.programDateTime : H.UNKNOWN_TIME) };
        }
        return withTagsAtFirstSegment(passed, session.againDated.dated);
      }
      // (an ad announced again that hasn't reached a segment yet is taken back: the ad segments it was for are cut,
      // and on a live segment it would cover the stream; if the ad comes back, it is announced again then)
      if (stitcher.dropPending((tag) => /-mor-again-\d+"/.test(tag)) > 0 && !session.againPlaced) session.markedBack = true;
      // The newest segment isn't an ad: the ad (if one is still in the window) is behind the stream, played or
      // passed by. The break ends after two such polls in a row, so a single clean window between two ads doesn't
      // end it and start it again moments later.
      if (quality.swappingAds) {
        const output = stitcher.rewriting ? stitcher.process(playlist, body, H.NATIVE)
          : stitcher.passThrough(playlist, body, H.hasAdSegments(playlist));
        // (another quality still in the break, polled moments ago, keeps it open)
        const copied = session.onCopy; // (blocked: it ended on a copy; one that got the ad ended covered)
        if (++quality.cleanPolls >= 2 && session.endAdSwap(url, now)) {
          this.log(`Ad break over on ${session.channel}`);
          if (loud) this.breakOver(copied);
          this.afterBreak(session, loud, now);
        }
        return output;
      }
      const onCopy = session.onCopy;
      if (session.endLeftBreaks(now, url)) {
        // The player switched to this (clean) quality during the break and left the other one.
        this.log(`Ad break over on ${session.channel} (quality changed)`);
        if (loud) this.breakOver(onCopy);
        this.afterBreak(session, loud, now);
      }
      const covered = this.adPlayed ? this.coverSession : null;
      if (loud && covered && covered !== session && covered.channel === session.channel
        && now - covered.lastSeen >= QUALITY_LEFT_MS) {
        // The player started the stream again during a covered ad (its own reload, another extension's restart) and
        // its new playlist has no ad: that break is over.
        this.log(`Ad break over on ${session.channel} (the player started the stream again)`);
        covered.inAdBreak = false;
        for (const state of covered.qualities.values()) state.swappingAds = false;
        const copiedThen = covered.onCopy;
        covered.resetAfterBreak(null, now);
        this.breakOver(copiedThen);
        covered.copyServed = false;
      }
      const held = this.banner ? this.bannerSession : null;
      if (loud && held && held !== session && held.channel === session.channel
        && now - held.lastSeen >= QUALITY_LEFT_MS) {
        // The player started the stream again mid-break (a new list of qualities) and its new playlist has no
        // ad: the break it left is over, as with a quality left.
        this.log(`Ad break over on ${session.channel} (the player started the stream again)`);
        held.inAdBreak = false;
        for (const state of held.qualities.values()) {
          Object.assign(state, { swappingAds: false });
        }
        held.resetAfterBreak(null, now);
        held.copyServed = false; // (started again already: its sound is in step)
        this.breakOver(true);
      }
      // No ad ahead on this quality: Twitch's own playlist. Its ad markers are taken out unless an ad's segments
      // are still in it (an ad its player has played or is playing: its markers are what its player goes by).
      const wasStitched = stitcher.rewriting;
      if (wasStitched && !stitcher.readyToHandBack(playlist)) {
        // Twitch's playlist still holds what the player was given otherwise (the copy's segments): stitched on until
        // it doesn't, so no number goes back or skips.
        return stitcher.process(playlist, body, H.NATIVE);
      }
      const output = stitcher.passThrough(playlist, body, H.hasAdSegments(playlist));
      if (wasStitched) this.log(`Back to Twitch's own playlist on ${session.channel}`);
      return output;
    }

    // A break is over: when a copy played in it, Twitch's player is paused and played on Twitch's own stream, so
    // its sound is in step with the picture again.
    afterBreak(session, loud, now) {
      if (loud && session.copyServed) this.restartPlayer(session, now);
      session.copyServed = false;
    }

    restartPlayer(session, now) {
      this.restarts = this.restarts.filter((at) => now - at < RESTARTS_WINDOW_MS);
      if (this.restarts.length >= RESTARTS_KEPT) {
        this.report("restarts", `it was started again ${RESTARTS_KEPT} times in ${RESTARTS_WINDOW_MS / 60000} minutes, `
          + "and Mor stops there so it can't go on and on");
        return;
      }
      this.restarts.push(now);
      this.stopRestartRetry();
      this.log(`Pausing and playing Twitch's player on ${session.channel}, so its sound is in step after the break`);
      this.restart();
    }

    // How starting the player again went (content/player-restart.js). One that didn't happen is tried again (its
    // notice stays meanwhile), until it does or a new stream starts.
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
      const wait = RESTART_RETRY_MS[Math.min(tries, RESTART_RETRY_MS.length) - 1];
      const timer = this.timers.setTimeout(() => {
        this.log(`Putting Twitch's player's sound back in step, try ${tries + 1}`);
        this.restart();
      }, wait);
      this.restartRetry = { timer, tries };
    }

    stopRestartRetry() {
      if (this.restartRetry) this.timers.clearTimeout(this.restartRetry.timer);
      this.restartRetry = null;
    }

    // A new stream in the player (a new list of qualities): started afresh, its sound in step.
    newStream() {
      this.stopRestartRetry();
      if (this.problems.delete("restart")) this.changed();
    }

    // What a stream's break is being answered with, said in the log when it changes (not with every poll).
    say(session, what, note) {
      if (session.said === what && !this.detailed()) return;
      session.said = what;
      this.log(what + note);
    }

    forgetIdleSessions(now) {
      for (const [key, session] of this.sessionsByVariant) {
        // (one followed on its own goes sooner: nothing else tidies up after the playlists it stands for)
        const idle = session.standalone ? STANDALONE_MAX_IDLE_MS : SESSION_MAX_IDLE_MS;
        if (now - session.lastSeen > idle) this.sessionsByVariant.delete(key);
      }
    }

    // the copies: the same channel and quality, asked for as other player types

    // The copies are asked for a few seconds after the stream loads, and only if it is still played then: flicking
    // through channels asks nothing.
    prewarmCopies(session) {
      this.timers.setTimeout(() => {
        const now = this.clock();
        if (![...this.sessionsByVariant.values()].includes(session) || session.lastSeen === session.loadedAt
          || now - session.lastSeen > WATCHING_MS) return;
        const types = COPY_TYPES.filter((type) => !session.copies.has(type));
        if (types.length === 0) return;
        this.log(`Asking for copies of ${session.channel} ahead of its ad breaks: ${types.join(", ")}`);
        for (const type of types) this.askCopy(session, type, now);
      }, PREWARM_DELAY_MS);
    }

    // A copy's list of qualities asked for (its token, then usher).
    askCopy(session, type, now) {
      let copy = session.copies.get(type);
      if (!copy) {
        // (answered: its first ask has ended, either way; one asked again after that isn't the search beginning)
        copy = { master: null, asking: null, askedAt: Number.NEGATIVE_INFINITY, reads: new Map(), answered: false };
        session.copies.set(type, copy);
      }
      if (copy.asking) return;
      copy.askedAt = now;
      copy.asking = this.fetchMaster(session, type).then((master) => {
        copy.master = master;
        copy.reads.clear(); // (its playlists' addresses are the new list's)
      }, (error) => this.log(`Copy ${type} of ${session.channel} not had: ${error.message}`))
        .finally(() => {
          copy.asking = null;
          copy.answered = true;
        });
    }

    // Each poll: the copies of the quality polled are read when due (every poll in a break, else every WARM_READ_MS).
    // Not waited for here.
    readCopies(session, url, now, inBreak) {
      // (a stream whose player hadn't polled when the copies were due to be asked, a tab opened in the background
      // say, has them asked now)
      if (this.prewarm && now - session.loadedAt >= PREWARM_DELAY_MS) {
        const missing = COPY_TYPES.filter((type) => !session.copies.has(type));
        if (missing.length > 0) {
          this.log(`Asking for copies of ${session.channel}: ${missing.join(", ")}`);
          for (const type of missing) this.askCopy(session, type, now);
        }
      }
      const variant = H.variantByUrl(session.variants, session.variantUrlFor(url));
      if (!variant || session.copies.size === 0) return;
      const key = urlKey(variant.url);
      for (const [type, copy] of session.copies) {
        if (copy.master == null) {
          if (!copy.asking && now - copy.askedAt >= COPY_ASK_AGAIN_MS) this.askCopy(session, type, now);
          continue;
        }
        let read = copy.reads.get(key);
        if (!read) {
          const chosen = H.closestVariant(H.parseMaster(copy.master), variant);
          if (!chosen) continue; // (sound only, say: this type has no such copy)
          read = { at: null, playlist: null, url: H.resolve(session.masterUrl, chosen.url), resolution: chosen.resolution,
            cleanSince: null, failures: 0, work: null };
          copy.reads.set(key, read);
        }
        if (read.work && !read.work.done) continue;
        if (read.at != null && now - read.at < (inBreak ? 0 : WARM_READ_MS)) continue;
        this.readCopy(session, type, copy, key, read);
      }
    }

    readCopy(session, type, copy, key, read) {
      read.work = track(this.fetchPlaylist(read.url).then((playlist) => {
        const now = this.clock();
        read.at = now;
        if (playlist == null) {
          read.failures += 1;
          if (read.failures >= COPY_READ_FAILURES) {
            this.log(`Copy ${type} of ${session.channel} couldn't be read ${read.failures} times: asking for it afresh`);
            copy.master = null;
            copy.reads.clear();
          }
          return;
        }
        read.failures = 0;
        read.okAt = now;
        read.playlist = playlist;
        if (isClean(playlist)) {
          if (read.cleanSince == null) read.cleanSince = now;
        } else {
          if (read.cleanSince != null && session.breakStartedAt != null) {
            this.log(`Copy ${type} of ${session.channel} has the ad as well, ${Math.round((now - session.breakStartedAt) / 1000)} s into the break`);
          }
          read.cleanSince = null;
        }
      }));
    }

    // The copy to play in the ad's place on this poll: {copy: {playerType, playlist, url, resolution} or null, why
    // (no copy: why, for the hub)}. A copy plays once it has been read free of the ad in this break (PROVEN_MS);
    // the one playing goes on while it stays free of it.
    // servedUpTo: the newest segment's time the player has been given on this quality: a copy with nothing newer (a
    // read made a poll ago) would give it nothing to play, so it waits for the next read.
    async copyFor(session, url, now, servedUpTo = H.UNKNOWN_TIME) {
      const variant = H.variantByUrl(session.variants, session.variantUrlFor(url));
      if (!variant) return { copy: null, why: LISTS_UNSEEN };
      const key = urlKey(variant.url);
      const breakStart = session.breakStartedAt == null ? now : session.breakStartedAt;
      const clean = (read) => read && read.playlist != null && read.cleanSince != null;
      // (read clean after the break began, by a read that succeeded, with something newer than what the player has)
      const proven = (read) => clean(read) && read.okAt != null && read.okAt - Math.max(read.cleanSince, breakStart) >= PROVEN_MS
        && read.okAt >= breakStart && !(H.newestTime(H.parseMedia(read.playlist)) <= servedUpTo);
      let type = session.serving.get(key) || null;
      if (type) {
        const copy = session.copies.get(type);
        const pending = copy && copy.reads.get(key);
        if (pending && pending.work && !pending.work.done) {
          const waited = this.clock();
          await this.within(pending.work, COPY_WAIT_MS);
          const ms = this.clock() - waited;
          if (ms > 300) this.log(`Waited ${ms} ms for the playing copy's read before answering ${session.channel}'s poll`);
        }
        // (read again: a read that failed twice meanwhile clears the copy's list and its reads)
        const read = copy && session.copies.get(type) === copy ? copy.reads.get(key) : null;
        if (!clean(read)) {
          session.serving.delete(key);
          type = null;
        }
      }
      if (!type) {
        // (a copy read clean before is read again this poll: its new read is waited for, so the one that takes over is
        // as new as the stream, not a poll behind it, which would give the player nothing new to play)
        // On the break's first poll every read on its way is waited for (one may be clean where the last wasn't); later
        // only those of copies clean before, so a break whose copies all have the ad isn't slowed at every poll.
        const first = session.breakStartedAt == null;
        const candidates = [...session.copies.values()].map((c) => c.reads.get(key))
          .filter((read) => read && (first || clean(read)) && read.work && !read.work.done);
        if (candidates.length > 0) {
          const waited = this.clock();
          await Promise.all(candidates.map((read) => this.within(read.work, COPY_WAIT_MS)));
          const ms = this.clock() - waited;
          if (ms > 300) this.log(`Waited ${ms} ms for the copies' reads before answering ${session.channel}'s poll`);
        }
        type = COPY_TYPES.find((t) => session.copies.has(t) && proven(session.copies.get(t).reads.get(key))) || null;
        if (type) {
          session.serving.set(key, type);
          this.log(`Copy ${type} of ${session.channel} free of the ad ${Math.round((now - breakStart) / 1000)} s into the break: it plays in the ad's place`);
        }
      }
      if (type) {
        const read = session.copies.get(type).reads.get(key);
        return { copy: { playerType: type, playlist: read.playlist, url: read.url, resolution: read.resolution }, why: "" };
      }
      const copies = [...session.copies.values()];
      if (copies.some((c) => clean(c.reads.get(key)))) {
        return { copy: null, why: NOT_PROVEN_YET };
      }
      // (some still on their first ask, or still to be asked for this stream: the search has only begun. One asked
      // again later, after a failure, doesn't take back what the others have said.)
      if (copies.some((c) => !c.answered)
        || (this.prewarm && !session.standalone && copies.length < COPY_TYPES.length)) return { copy: null, why: STILL_CHECKED };
      if (copies.length === 0 || copies.every((c) => c.master == null)) {
        return { copy: null, why: NO_COPY_AT_ALL };
      }
      // (a read made but not answered yet; a copy without this quality, sound only say, has none and waits for nothing)
      if (copies.some((c) => c.master != null && c.reads.has(key) && c.reads.get(key).playlist == null)) {
        return { copy: null, why: STILL_CHECKED };
      }
      // (no copy has this quality at all: sound only, say)
      if (!copies.some((c) => c.master != null && c.reads.has(key))) return { copy: null, why: NO_SUCH_QUALITY };
      return { copy: null, why: COPIES_HAVE_AD };
    }

    // Whether the work ends within ms.
    within(work, ms) {
      if (work.done) return Promise.resolve(true);
      return new Promise((resolve) => {
        const timer = this.timers.setTimeout(() => resolve(false), ms);
        work.promise.then(() => {
          this.timers.clearTimeout(timer);
          resolve(true);
        });
      });
    }

    // The media playlist, or null when it couldn't be loaded.
    async fetchPlaylist(url, signal) {
      try {
        const response = await this.http.get(url, signal);
        return response.status >= 200 && response.status < 300 ? response.body : null;
      } catch (error) {
        return null;
      }
    }

    async fetchToken(channel, playerType, signal) {
      // (nothing of the page's own asks goes with Mor's: logged out, a device of its own)
      const headers = tokenHeaders(typeParts(playerType).anon ? this.anonDeviceId : this.deviceId);
      const response = await this.http.post(GQL_URL, headers, tokenRequestBody(channel, playerType), signal);
      // (what Twitch made of the ask: whether a copy could be free of ads is read from here)
      const sent = Object.keys(headers).filter((name) => name !== "Client-ID" && name !== "Content-Type").join(", ");
      if (response.status < 200 || response.status >= 300) {
        this.log(`Token ${playerType} for ${channel} refused: ${response.status} (sent ${sent})`);
        return null;
      }
      const token = parseToken(response.body);
      this.log(`Token ${playerType} for ${channel}: ${token ? describeToken(token.value) : "none in the answer"} (sent ${sent})`);
      return token;
    }

    async fetchMaster(session, playerType, signal) {
      const token = await this.fetchToken(session.channel, playerType, signal);
      if (!token) throw new Error("no access token");
      const response = await this.http.get(usherUrl(session.masterUrl, token), signal);
      if (response.status < 200 || response.status >= 300) throw new Error(`usher returned ${response.status}`);
      return response.body;
    }
  }

  // A device id as Twitch's web player makes one: 32 letters and digits.
  function newDeviceId() {
    const letters = "abcdefghijklmnopqrstuvwxyz0123456789";
    const bytes = new Uint8Array(32);
    if (typeof crypto !== "undefined" && crypto.getRandomValues) crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return Array.from(bytes, (b) => letters[b % letters.length]).join("");
  }

  // The headers of a token ask: Twitch's web client id and the device id given, nothing else (no login).
  function tokenHeaders(deviceId) {
    return { "Client-ID": CLIENT_ID, "X-Device-Id": deviceId, "Content-Type": "text/plain;charset=UTF-8" };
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

  return { Blocker, Session, COPY_TYPES, PROVEN_MS, WARM_READ_MS, COPY_WAIT_MS, adAtHead, streamBackTag, adAgainTags, coverLine, SWITCHING, LINE_HELD_MS, withTagsAtFirstSegment, PROBLEMS, BLOCKED_HOSTS, BANNER_MS, PROBLEM_KEPT_MS, WATCHING, AD_PLAYED, BREAK_LEFT,
    BREAK_OVER, LAST_COVERED, isBlockedHost, isMasterPlaylist, isLiveMediaPlaylist, isPreview, tokenPlayerType, tokenRequestBody,
    parseToken, usherUrl, qualityLabel, typeParts, tokenHeaders, describeToken };
})();

if (typeof module !== "undefined") module.exports = MorAdblock;
