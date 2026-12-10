// The ad blocker: rewrites the live playlists a tab's player downloads, so it never gets ad segments.
//   - The list of qualities (usher): remembered, so each quality can be matched to an ad-free stream later.
//   - A media playlist without ads: handed on as Twitch sent it.
//   - Ad markers only: the markers are taken out, so the player doesn't show its ad screen.
//   - Ad segments (an ad stitched into the stream): replaced by the same stream asked for as another player type
//     that has no ad, stitched on with continuous numbering; if every type has the ad, its segments are cut out
//     and the player waits for the stream.
// One Blocker per tab. No browser APIs here: the requests, the clock and the timers are handed in.
"use strict";

const MorAdblock = (() => {
  const H = typeof MorHls !== "undefined" ? MorHls : require("../lib/hls.js");
  const { urlKey } = H;
  // Why an ad played when the search for an ad-free stream threw.
  const failedSearch = (error) => `the search for an ad-free stream failed: ${error && error.message ? error.message : error}`;

  // Preference order: the types with the source quality first, then the 360p autoplay stream as the last resort.
  // The other players whose copies of the stream are asked for, the most wanted first; "@android" asks as Twitch's
  // Android app. Purple AdBlock's measurements (docs/findings/2026-11-27-logged-in-backups.md, Firefox 161): at
  // prerolls, and joining a running break, the web types all had the ad, while site@android (full quality, with the
  // viewer's login) and picture-by-picture@android and autoplay (360p, without it) had none.
  // (~anon: asked logged out, as a new device: at a pre-roll every logged-in ask has the ad as well, while Purple
  // AdBlock measured logged-out Android asks clean there)
  const PLAYER_TYPES = ["site@android", "site@ios", "site", "popout", "mobile_web", "embed", "picture-by-picture@android",
    "picture-by-picture@ios", "autoplay", "site@android~anon", "picture-by-picture@android~anon", "autoplay~anon"];
  const FAILED_TYPE_RETRY_MS = 15000;
  const EMPTY_SEARCH_COOLDOWN_MS = 4000; // (user's choice, 2026-12-04: Twitch Morphed waits 10 s)
  // Twitch's player is started again once per break that an ad-free copy played in, and at most RESTARTS_KEPT times
  // in RESTARTS_WINDOW_MS (a restart Twitch answered with an ad of its own can't lead to restart after restart).
  const RESTARTS_KEPT = 3;
  const RESTARTS_WINDOW_MS = 10 * 60 * 1000;
  // A restart that didn't happen is tried again after these waits, then every last one, until it does or a new
  // stream starts.
  const RESTART_RETRY_MS = [2000, 4000, 8000, 16000, 32000, 60000];
  const SEARCH_BUDGET_MS = 8000; // how long a search may run; the player doesn't wait for all of it
  // How long a playlist poll waits for a search. Segments are 2 seconds long, so a longer wait starves the player;
  // the poll cuts the ad out instead and the next one uses what was found.
  const PLAYER_WAIT_MS = 1500;
  // How long a poll waits for the ad-free stream in use to be refreshed: a slower refresh is left to finish while
  // the poll gets its last playlist, and the next poll takes it.
  const REFRESH_WAIT_MS = 300;
  const REFRESH_TIMEOUT_MS = 4000; // a refresh still not in after this long has failed
  // Refreshes in a row that may fail before the ad-free stream in use is given up. One slow answer is bridged by
  // serving its last playlist; after that it has no new segments left to give.
  const MAX_REFRESH_FAILURES = 2;

  const SESSION_MAX_IDLE_MS = 30 * 60 * 1000;
  const REASSIGNMENT_WINDOW_MS = 30 * 1000;
  // A stream moved to another playlist server polls there a poll's time (~2 s) after its last poll at the old
  // address; a playlist polled closer than this to the stream's own poll is another player's.
  const CONCURRENT_POLL_MS = 1000;
  const MOVED_AFTER_MS = 2500; // a stream's old address not polled this long has stopped: the stream moved
  const STANDALONE_MAX_IDLE_MS = 2 * 60 * 1000;
  const PREWARM_DELAY_MS = 4000; // the other players' lists are asked for this long after a stream loads, if it plays
  const WATCHING_MS = 6000; // a watched stream polls every ~2 seconds; quiet this long means none is open
  const QUALITY_LEFT_MS = 6000; // how long a quality can go without a poll before it counts as left
  const MAX_PREVIEW_VARIANTS = 500;
  const CUT_WAITING = "Waiting for ad-free feed"; // the picture waits for an ad-free copy: the only state on the player
  // An ad that plays (no ad-free copy at all) is covered on the player, its sound off, with the time it ends: the
  // cover is told until the stream is this far past the ad's end (the player plays some seconds behind it).
  const COVER_KEPT_MS = 20000;
  const COVER_BACK_MS = 10000; // ...and ends with the last ad segment once the stream is this far past it
  const HELD_LABEL_MS = 5000; // the player's label goes this long after the last poll held (paused mid-break)
  const BANNER_MS = 15000; // the banner goes this long after the last poll that had an ad in it
  // A problem is shown this long after it last happened: one that goes on is said again with every poll or search,
  // one whose cause is gone clears by itself.
  const PROBLEM_KEPT_MS = 30000;

  const GQL_URL = "https://gql.twitch.tv/gql";
  const CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko"; // Twitch's public web client id
  const TOKEN_QUERY_HASH = "ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9";

  // What can go wrong: a few words, then the whole story (lib/shared.js splitProblem).
  const PROBLEMS = {
    markers: ["Needs an update", "Twitch marks ads in a way Mor doesn't know yet, ads may play"],
    backups: ["No ad-free copy", "No ad-free copy of the stream could be had"],
    failed: ["Ad blocker failed", "A playlist couldn't be worked on, ads may play"],
    playlist: ["Needs an update", "A live stream's playlist Mor doesn't know, ads may play"],
    restarts: ["Sound may lag", "Twitch's player wasn't paused and played again after this ad break, so its sound may be out of step with the picture; pausing and playing it puts it back"],
    restart: ["Sound may lag", "Twitch's player couldn't be paused and played again after the ad break, so its sound may be out of step with the picture; pausing and playing it puts it back"],
  };

  // Problems that stay until their cause is gone, not PROBLEM_KEPT_MS: the player out of step goes on until it
  // starts again (restarted, newStream).
  const LASTING = ["restart", "restarts"];

  const WATCHING = "No ads so far";
  const AD_PLAYED = "An ad played";
  const BREAK_OVER = "Ad break over";
  const BREAK_LEFT = "Stopped during an ad break"; // no playlist asked for any more: paused, or the stream left

  // Player types Twitch uses for previews and other players that aren't the stream being watched.
  const PREVIEW_PLAYER_TYPES = ["autoplay", "preview_theatre_mode", "creator_mode_preview", "clips",
    "creator_stories", "frontpage", "thunderdome", "channel_home_live", "squad_primary", "squad_secondary"];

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

  // one loaded live stream: its qualities, the stitched playlists, and the ad-free stream in use

  class Session {
    constructor(channel, masterUrl, variants, now) {
      this.channel = channel;
      this.masterUrl = masterUrl; // the usher address the player asked; the other player types reuse its parameters
      this.variants = variants;
      this.stitchers = new Map();
      this.qualities = new Map(); // quality -> {swappingAds, cleanPolls, lastPoll}
      this.backupMasters = new Map(); // player type -> its list of qualities, reused until it turns out stale
      this.backupResults = new Map(); // quality -> the ad-free stream chosen for the current break
      this.refreshFailures = new Map(); // quality -> refreshes in a row that failed
      this.searchRunning = false; // find() came back with nothing while its search goes on
      this.searchOutcome = null; // how the last search ended without an ad-free stream (why the ad plays)
      this.refreshes = new Map(); // quality -> the refresh on its way (a poll doesn't wait it out)
      this.failedPlayerTypes = new Map();
      this.searching = false;
      this.breakGeneration = 0; // counts finished breaks; a search from an earlier break must not change the next
      this.pendingSearch = null; // the search running, if any; it can outlive the poll that started it
      this.lastEmptySearchAt = Number.NEGATIVE_INFINITY; // when a search last found nothing ad-free
      // A playlist no stream it knows owns, blocked on its own (its stream's list of qualities wasn't seen, or
      // another player's): no ad-free stream for it, and it never stands for the stream watched.
      this.standalone = false;
      this.quiet = false; // standalone and not the stream watched: it shows no banner
      this.inAdBreak = false;
      // an ad-free copy, or the ad itself, played in this break (Twitch's player starts again at its end, so its
      // sound is in step: both put it out of step)
      this.copyServed = false;
      this.lastSeen = now;
      this.loadedAt = now;
      this.pendingMasters = new Map(); // player type -> its list of qualities being asked for ahead of a break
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
      if (!this.qualities.has(key)) this.qualities.set(key, { swappingAds: false, adPlayed: false, cleanPolls: 0, lastPoll: 0 });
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
          state.swappingAds = false;
          state.adPlayed = false;
          state.cleanPolls = 0;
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
      const state = this.qualityFor(url);
      state.swappingAds = false;
      state.adPlayed = false;
      state.cleanPolls = 0;
      this.backupResults.delete(key);
      this.refreshFailures.delete(key);
      const refresh = this.refreshes.get(key);
      this.refreshes.delete(key);
      if (refresh) refresh.abort();
      for (const other of this.qualities.values()) {
        // (a quality the player switched away from mid-break would otherwise hold it open for good)
        if (other.swappingAds && now - other.lastPoll < QUALITY_LEFT_MS) return false;
      }
      for (const other of this.qualities.values()) {
        other.swappingAds = false;
        other.adPlayed = false;
      }
      this.resetAfterBreak(key, now);
      return true;
    }

    // polledKey: the quality being polled now; its stitcher hands back to Twitch's playlist itself.
    resetAfterBreak(polledKey, now) {
      // No quality is in a break any more: the next one starts with a fresh search, and searches still running
      // from this break drop their results.
      this.breakGeneration += 1;
      // A quality left mid-break would keep the numbers it had then: switched back to later, it would answer far
      // behind the stream. Started afresh instead. (one the player still polls finishes its own hand-back)
      for (const [key, stitcher] of this.stitchers) {
        const polled = this.qualities.get(key);
        if (key !== polledKey && stitcher.rewriting && (!polled || now - polled.lastPoll >= QUALITY_LEFT_MS)) {
          this.stitchers.delete(key);
        }
      }
      this.said = null;
      this.backupResults.clear();
      this.refreshFailures.clear();
      for (const refresh of this.refreshes.values()) refresh.abort();
      this.refreshes.clear();
      this.failedPlayerTypes.clear();
      this.lastEmptySearchAt = Number.NEGATIVE_INFINITY;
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
      detailed = () => false, deviceId = randomDeviceId(), restart = () => {}, pageHeaders = () => ({}),
      prewarm = true }) {
      this.detailed = detailed;
      this.blocked = blocked;
      // pageHeaders: () -> the headers of the page's own asks to Twitch's GQL (its device id, client version and
      // session, integrity and, logged in, Authorization), sent with Mor's token asks too: with them Twitch hands
      // out fewer copies with ads (Purple AdBlock, findings 2026-10-08-page-gql-headers, 2026-11-27-logged-in-backups)
      this.pageHeaders = pageHeaders;
      // prewarm: every other player's list of qualities is asked for when a stream loads, not when its first break
      // starts (a token asked inside a break gets a preroll of its own)
      this.prewarm = prewarm;
      // restart: () -> void, starts Twitch's player in the tab again (an ad break answered with an ad-free copy is
      // over: Twitch's web player lines its sound up with the picture only when it starts)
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
      this.labelled = false; // the stream on screen's last poll blocked its ad (a copy served, or the ad held back)
      this.labelledAt = 0;
      // an ad playing on screen: {channel, end, newest, lastAd, at} (stream times of its end, the newest segment and
      // the end of the last ad segment the player was given; at: when)
      this.cover = null;
      // the stream on screen standing still on an ad cut out that no ad-free copy was found for (searches still
      // go on): {channel, end, newest, at}, covered as an ad is, its time counted by the clock (the picture waits)
      this.hold = null;
      this.bannerSession = null;
      this.problems = new Map(); // kind -> {detail, at}
      this.breaks = 0; // ad breaks blocked in the stream watched
    }

    // what it's doing, for the hub and the player's banner

    // -> {activity, problem ('few words | whole story' or null), banner (text or null), bannerUntil}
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
      const showing = this.banner !== null;
      // (the player shows it while its ad is blocked, "Blocking ads" or "Waiting for ad-free feed", from the first
      // poll blocked to the first one not: the user's choice, 2026-12-06; the hub says every state)
      // (and on the player for only a little while after the last poll blocked: paused, the label doesn't linger)
      const onPlayer = showing && this.labelled;
      return { activity: this.activity, problem, banner: showing ? this.banner.text : null,
        bannerUntil: showing ? (onPlayer ? Math.min(this.banner.until, this.labelledAt + HELD_LABEL_MS) : this.banner.until) : 0,
        onPlayer, cover: this.coverStatus(), breaks: this.breaks };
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
      this.banner = { text: quality == null ? text : `${text} (${quality})`,
        until: this.clock() + BANNER_MS };
      this.activity = this.banner.text; // (the hub says it in the banner's words)
      this.changed(); // (every poll of the break moves the banner's end on)
    }

    // No ad-free stream for this ad: it plays. The hub says so and why (as its problem, unless a problem saying
    // why is shown already), and no banner shows.
    adGotThrough(session, why) {
      this.adPlayed = true; // (this break isn't counted as blocked)
      const shown = this.problems.get("backups");
      if (!shown || this.clock() - shown.at >= PROBLEM_KEPT_MS) this.report("backups", why);
      if (this.bannerSession === session) {
        this.banner = null;
        this.bannerSession = null;
      }
      if (this.activity === AD_PLAYED) return;
      this.activity = AD_PLAYED;
      this.changed();
    }

    // The cover for an ad that plays: {endsInMs (how much ad is left past the newest segment; null when its end
    // can't be told), endsAt (the ad's end on the stream's own clock: a sooner one is news to the page), at (when
    // that was so)}, or null.
    // While the stream stands still on an ad cut out with no copy found: the same, with held true.
    coverStatus() {
      const cover = this.cover || this.hold;
      if (!cover) return null;
      const { channel, end, newest, at } = cover;
      return { channel, endsInMs: end === H.UNKNOWN_TIME || newest === H.UNKNOWN_TIME ? null : end - newest, at,
        endsAt: end === H.UNKNOWN_TIME ? null : end, held: !this.cover };
    }

    // Each poll the stream on screen stands still on its ad (held: the ad cut out, no copy): once a search came
    // back without a copy, it's covered with the time to the ad's end, until a copy plays or the ad is over.
    followHold(session, playlist, body, held, waiting, now) {
      const before = this.hold;
      if (!held) this.hold = null;
      else if (!waiting || this.hold) {
        const { end, newest } = H.adTimes(playlist, body);
        this.hold = { channel: session.channel, end, newest, at: now };
      }
      if (this.hold && !before) this.log("Covering the stream while it waits on the ad, no ad-free copy found");
      if (before && !this.hold) this.log("Waiting cover off");
      if (before || this.hold) this.changed();
    }

    // The player gets no more of the ad (a copy plays in its place, or the ad is held back): the cover ends with the
    // ad it was given, which it plays a little longer.
    endCoverAtGiven() {
      if (!this.cover) return;
      const end = this.cover.lastAd === H.UNKNOWN_TIME ? this.cover.newest : this.cover.lastAd;
      if (end === H.UNKNOWN_TIME || end >= this.cover.end) return;
      this.cover = { ...this.cover, end };
      this.log("Ad cover ends with the ad already given to the player");
      this.changed();
    }

    // Each poll of the stream on screen: an ad going to the player starts or moves the cover on; the stream's
    // newest segment moves on with every poll, and the cover goes once the stream is well past the ad's end.
    followCover(session, playlist, body, adGoesOut, now) {
      const { end, newest, adEnd } = H.adTimes(playlist, body);
      const before = this.cover;
      if (adGoesOut) {
        const kept = this.cover && this.cover.channel === session.channel ? this.cover : null;
        this.cover = { channel: session.channel, end: Math.max(kept ? kept.end : H.UNKNOWN_TIME, end), newest,
          lastAd: Math.max(kept ? kept.lastAd : H.UNKNOWN_TIME, adEnd), at: now };
      } else if (this.cover) {
        this.cover = { ...this.cover, newest, at: now };
        // (the stream clearly back past the last ad segment: an announced end later than that was too long)
        if (!H.hasAdSegments(playlist) && this.cover.lastAd !== H.UNKNOWN_TIME && newest !== H.UNKNOWN_TIME
          && newest - this.cover.lastAd >= COVER_BACK_MS && this.cover.end > this.cover.lastAd) {
          this.cover = { ...this.cover, end: this.cover.lastAd };
        }
        // (with no end given, the first poll without ad segments ends it)
        const past = this.cover.end === H.UNKNOWN_TIME || newest === H.UNKNOWN_TIME ? !H.hasAdSegments(playlist)
          : newest - this.cover.end >= COVER_KEPT_MS;
        if (past) this.cover = null;
      }
      if (this.cover && !before) this.log(`Covering the ad on the player, its sound off (${this.cover.end === H.UNKNOWN_TIME
        ? "its end not given" : `ends ${Math.round((this.cover.end - newest) / 1000)} s past the newest segment`})`);
      if (before && !this.cover) this.log("Ad cover off");
      // (told with every poll while it's on: the page counts afresh from where its player stands each time)
      if (before || this.cover) this.changed();
    }

    // How it stands now, for a report: plain data (what a problem is read from afterwards).
    snapshot() {
      const now = this.clock();
      const sessions = [...new Set(this.sessionsByVariant.values())].map((s) => ({
        channel: s.channel, standalone: s.standalone, quiet: s.quiet, inAdBreak: s.inAdBreak,
        seenAgoMs: now - s.lastSeen, lastVariant: s.lastVariantUrl ? s.lastVariantUrl.slice(0, 160) : null,
        variants: s.variants.map((v) => `${v.resolution || "audio"} ${v.codecs || ""}`.trim()),
        searching: s.searching, searchRunning: s.searchRunning, breakGeneration: s.breakGeneration,
        lastEmptySearchAgoMs: Number.isFinite(s.lastEmptySearchAt) ? now - s.lastEmptySearchAt : null,
        backupTypes: [...s.backupMasters.keys()], failedPlayerTypes: [...s.failedPlayerTypes.keys()],
        backups: [...s.backupResults.entries()].map(([quality, b]) => ({ quality: quality.slice(0, 160),
          playerType: b.playerType, resolution: b.resolution })),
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

    breakOver() {
      this.banner = null;
      this.hold = null;
      this.bannerSession = null;
      if (this.adPlayed) {
        this.adPlayed = false; // (an ad of it played: not a break blocked, and the hub goes on saying so)
        this.activity = AD_PLAYED;
      } else {
        this.activity = BREAK_OVER;
        this.breaks += 1;
        this.blocked();
      }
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
      // Blocked on its own: no ad-free stream for it (that needs the list of qualities), so its ads play.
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
      this.log(`Blocking a playlist on its own (${why}): ${shortUrl(url)}`);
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
      // ad blocker for its own ad-free streams): what the hub says of the stream stays.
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
        // (Twitch's player started again, by Mor after a break or by another ad blocker: the other players' lists
        // go on with the stream, so its next break doesn't have to ask for them inside the break)
        if (playing !== session) {
          for (const [type, master] of playing.backupMasters) {
            if (!session.backupMasters.has(type)) session.backupMasters.set(type, master);
          }
          if (this.prewarm) this.prewarmBackups(session);
        }
        return;
      }
      this.newStream();
      if (this.prewarm) this.prewarmBackups(session);
      // (what the hub says starts afresh for this stream)
      this.activity = WATCHING;
      this.banner = null;
      this.cover = null;
      this.hold = null;
      this.adPlayed = false; // (a break left before its end isn't this stream's)
      this.problems.clear();
      this.breaks = 0;
      this.changed();
    }

    async onMediaPlaylist(session, url, body) {
      const playlist = H.parseMedia(body, url);
      // The search can take seconds: one per stream at a time; a poll arriving during one doesn't start another.
      let backup = null;
      let searchNote = "";
      let waiting = false; // an ad-free stream is still being looked for: the ad is held back meanwhile
      let why = "Twitch's other players had the ad as well"; // why the ad plays, if it does
      if (H.hasAdSegments(playlist)) {
        const variant = H.variantByUrl(session.variants, session.variantUrlFor(url));
        if (!variant) {
          searchNote = " (quality unknown)";
          why = "the stream's list of qualities wasn't seen; loading the page again lets Mor replace its ads";
        } else if (session.searching) {
          // Another poll (a retry, another quality) is asking right now: the ad-free stream already in use,
          // without waiting, so the stream stays on one source instead of cutting the ad.
          backup = session.backupResults.get(urlKey(variant.url)) || null;
          waiting = backup == null;
          searchNote = " (another poll is searching)";
        } else {
          session.searching = true;
          const searchStart = this.clock();
          try {
            backup = await this.find(session, variant);
          } finally {
            session.searching = false;
          }
          waiting = backup == null && session.searchRunning;
          if (session.searchOutcome) why = session.searchOutcome;
          searchNote = ` (searched ${this.clock() - searchStart}ms)`;
        }
      }
      const wasLabelled = this.labelled;
      if (!session.quiet) this.labelled = false;
      const output = this.handleMediaPlaylist(session, url, body, playlist, backup, searchNote, waiting, why);
      if (this.labelled !== wasLabelled) this.changed(); // (the player's label comes and goes with this very poll)
      if (this.detailed()) this.log(`Served ${session.channel}: ${servedSummary(H.parseMedia(output, url))}`);
      return output;
    }

    handleMediaPlaylist(session, url, body, playlist, backup, searchNote, waiting = false, why = "") {
      const now = this.clock();
      const loud = !session.quiet; // a playlist of another player (not the stream on screen) shows no banner
      session.lastSeen = now;
      session.lastVariantUrl = session.variantUrlFor(url);
      const stitcher = session.stitcherFor(url);
      const quality = session.qualityFor(url);
      quality.lastPoll = now;
      const adSegments = H.hasAdSegments(playlist);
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
        this.log(`Ad markers on ${session.channel}${adSegments ? " (stitched ad)" : " (markers only)"}`);
        if (this.detailed()) {
          // how Twitch marks this ad, and what its segments are titled: what a change at Twitch is read from
          for (const line of H.lines(body)) {
            if (H.isAdTagLine(line)) this.log(`  ${line.slice(0, 260)}`);
          }
          const titles = new Set(playlist.segments.map((segment) => (segment.tags.find((t) => t.startsWith("#EXTINF")) || "").slice(0, 60)));
          this.log(`  segments: ${[...titles].join(" | ")}`);
        }
      }
      if (adSegments) {
        quality.swappingAds = true;
        quality.cleanPolls = 0;
        if (backup) {
          const label = qualityLabel(backup.resolution);
          if (loud) {
            this.labelled = true;
            this.labelledAt = now;
          }
          if (loud) this.blocking(label, session);
          if (loud) this.endCoverAtGiven();
          if (loud && this.hold) this.followHold(session, playlist, body, false, false, now);
          this.say(session, `Serving ${backup.playerType} ${backup.resolution} instead`, `${searchNote} on ${session.channel}`);
          session.copyServed = true; // (the player starts again when the break is over: restartPlayer)
          return stitcher.process(H.parseMedia(backup.playlist, backup.url), backup.playlist, `backup:${backup.playerType}`);
        }
        // No ad-free stream yet, but one is still being looked for: the ad is held back and the player waits on what
        // it has, for that search only. Once a search came back with nothing, the ad plays, covered black with its
        // sound off, while the searches go on (user, 2026-12-09: the same black for the viewer, the streamer gets
        // the ad; a stream left standing on a cut-out ad made Twitch's player load itself again, into a fresh and
        // longer pre-roll). Never on an empty playlist (at a pre-roll that is a player starting itself again and
        // again), and not once an ad of this break has played (its segments are the player's already). A player
        // on its own (no copy is ever looked for) still has its ad cut out.
        // (an ad of this break played on any quality: none is held back, or a quality switched to mid-break would
        // end the running cover and stand still uncovered)
        const breakAdPlayed = [...session.qualities.values()].some((state) => state.adPlayed);
        if (!breakAdPlayed && (waiting || session.standalone) && stitcher.canHoldBack(playlist)) {
          // (the picture stands still meanwhile: said, so it isn't taken for a hang)
          if (loud) {
            this.labelled = true;
            this.labelledAt = now;
            this.endCoverAtGiven();
          }
          if (loud) this.blocking(qualityLabel(null), session, CUT_WAITING);
          if (loud) this.followHold(session, playlist, body, true, waiting, now);
          // (no search running: the hub says why the picture waits, until a copy is found or the break ends)
          if (loud && !waiting) this.report("backups", why);
          this.say(session, waiting ? "Looking for an ad-free stream, holding the ad back"
            : session.standalone ? "Cutting the ad out (a player on its own: no ad-free stream for it)"
              : "No ad-free stream yet, cutting the ad out while looking again", `${searchNote} on ${session.channel}`);
          return stitcher.process(playlist, body, H.NATIVE);
        }
        // Nothing ad-free to play in its place: the ad goes to the player as Twitch sent it, and the hub says why.
        // (Cut out for good instead, a pre-roll leaves Twitch's player with no segments at all: it asks many times
        // a second, starts itself again and again, and the page says the channel is offline.)
        if (waiting) {
          why = quality.adPlayed ? "an ad-free stream is still being looked for, and this break's ad already played"
            : "an ad-free stream is still being looked for, and Twitch's player had nothing else to play";
        }
        quality.adPlayed = true;
        if (loud && this.hold) this.followHold(session, playlist, body, false, false, now);
        if (loud) session.copyServed = true;
        if (loud) this.adGotThrough(session, why);
        if (loud) this.followCover(session, playlist, body, true, now);
        this.say(session, waiting ? "No ad-free stream yet, the ad plays meanwhile" : "No ad-free stream, the ad plays",
          `${searchNote} on ${session.channel}`);
        return stitcher.process(playlist, body, H.NATIVE, true);
      }
      // Ad markers can stay in the playlist a while after the ad itself, so the break follows the ad segments. It
      // ends after two clean polls in a row, so a single clean window (between two ads) doesn't end it and start
      // it again moments later.
      if (loud && this.cover) this.followCover(session, playlist, body, false, now);
      if (loud && this.hold) this.followHold(session, playlist, body, false, false, now);
      if (quality.swappingAds) {
        // Still in this quality's break: stitched on until it's over, so the player's numbering carries on.
        const output = stitcher.process(playlist, body, H.NATIVE);
        // (another quality still in the break, polled moments ago, keeps it open)
        if (++quality.cleanPolls >= 2 && session.endAdSwap(url, now)) {
          this.log(`Ad break over on ${session.channel}`);
          if (loud) this.breakOver();
          this.afterBreak(session, loud, now);
        }
        return output;
      }
      if (session.endLeftBreaks(now, url)) {
        // The player switched to this (clean) quality during the break and left the other one.
        this.log(`Ad break over on ${session.channel} (quality changed)`);
        if (loud) this.breakOver();
        this.afterBreak(session, loud, now);
      }
      const held = this.banner ? this.bannerSession : null;
      if (loud && held && held !== session && held.channel === session.channel
        && now - held.lastSeen >= QUALITY_LEFT_MS) {
        // The player started the stream again mid-break (a new list of qualities) and its new playlist has no
        // ad: the break it left is over, as with a quality left.
        this.log(`Ad break over on ${session.channel} (the player started the stream again)`);
        held.inAdBreak = false;
        for (const state of held.qualities.values()) {
          state.swappingAds = false;
          state.adPlayed = false;
        }
        held.resetAfterBreak(null, now); // (its searches still running, and what they found, are this break's)
        held.copyServed = false; // (started again already: its sound is in step)
        this.breakOver();
      }
      // No ad on this quality: Twitch's own playlist, only its ad markers taken out. Its numbering, low latency
      // hints and parts stay as Twitch sent them.
      const wasStitched = stitcher.rewriting;
      if (wasStitched && !stitcher.readyToHandBack(playlist)) {
        // Twitch's playlist still holds what the player was given otherwise (an ad cut, the other stream's
        // segments): stitched on until it doesn't, so no number goes back or skips.
        return stitcher.process(playlist, body, H.NATIVE);
      }
      const output = stitcher.passThrough(playlist, body);
      if (wasStitched) this.log(`Back to Twitch's own playlist on ${session.channel}`);
      return output;
    }

    // A break is over: when an ad-free copy played in it, Twitch's player starts again on Twitch's own stream, so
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
      this.hold = null;
      this.restart(); // (a covered ad's cover stays: a pause/play plays on through the ad's end, followCover ends it)
    }

    // How starting the player again went (content/player-restart.js). One that didn't happen is tried again (its
    // notice stays meanwhile), until it does or a new stream starts.
    restarted(ok, why, how) {
      if (ok) {
        this.stopRestartRetry();
        this.log(`Twitch's player's sound put back in step${how ? ` (${how})` : ""}`);
        if (this.problems.delete("restart")) this.changed();
        if (this.cover && how && how.startsWith("setSrc")) { // (started again instead, for trying out: live, past the ad)
          this.cover = null;
          this.log("Ad cover off: the player starts again past the ad");
          this.changed();
        }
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

    // Every other player's list of qualities for the stream, asked for as it loads (a token asked inside a break gets
    // a preroll of its own: Purple AdBlock, findings 2026-10-08-backups-in-prerolls and 2026-10-09-prewarm-at-load);
    // kept for its breaks in session.backupMasters.
    // Asked a few seconds after the stream loads, and only if it is still played then: flicking through channels
    // asks nothing extra.
    prewarmBackups(session) {
      this.timers.setTimeout(() => {
        const now = this.clock();
        if (![...this.sessionsByVariant.values()].includes(session) || session.lastSeen === session.loadedAt
          || now - session.lastSeen > WATCHING_MS) return;
        const types = PLAYER_TYPES.filter((type) => !session.backupMasters.has(type) && !session.pendingMasters.has(type));
        if (types.length === 0) return;
        this.log(`Asking Twitch's other players for ${session.channel} ahead of its ad breaks`);
        for (const type of types) {
          const pending = this.fetchMaster(session, type);
          session.pendingMasters.set(type, pending);
          pending.then((master) => {
            if (!session.backupMasters.has(type)) session.backupMasters.set(type, master);
          }, (error) => this.log(`Backup ${type} not had ahead: ${error.message}`))
            .finally(() => session.pendingMasters.delete(type));
        }
      }, PREWARM_DELAY_MS);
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
        // (one blocked on its own goes sooner: nothing else tidies up after the playlists it stands for)
        const idle = session.standalone ? STANDALONE_MAX_IDLE_MS : SESSION_MAX_IDLE_MS;
        if (now - session.lastSeen > idle) this.sessionsByVariant.delete(key);
      }
    }

    // the ad-free stream: the same channel and quality, asked for as other player types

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

    startRefresh(url) {
      const controller = new AbortController();
      return { url, work: track(this.fetchPlaylist(url, controller.signal)), startedAt: this.clock(),
        abort: () => controller.abort() };
    }

    // An ad-free playlist for the quality target, or null for now: when every player type has ads too, or when
    // the search takes longer than the player should wait. A search that runs over keeps going and stores what
    // it finds, so the next poll (about 2 seconds later) uses it.
    async find(session, target) {
      session.searchRunning = false;
      const key = urlKey(target.url);
      const committed = session.backupResults.get(key);
      if (committed) {
        let pending = session.refreshes.get(key) || null;
        // A refresh that came in since the last poll: taken, and the next one started at once (so one is always
        // on its way: a slow one doesn't halve how often the ad-free stream moves on).
        let earlier = null;
        let earlierFailure = null; // (a refresh that came back failed: counted, as any failed refresh)
        if (pending && pending.url === committed.url && pending.work.done) {
          if (pending.work.error) {
            earlierFailure = `refresh crashed (${pending.work.error.message})`;
            this.report("failed", `the ad-free stream's refresh: ${pending.work.error.message}`);
          } else {
            earlier = pending.work.value;
            if (earlier == null) earlierFailure = "refresh failed";
          }
          session.refreshes.delete(key);
          pending = null;
        }
        if (!pending || pending.url !== committed.url) {
          pending = this.startRefresh(committed.url);
          session.refreshes.set(key, pending);
        }
        let playlist = null;
        let failure = null;
        if (await this.within(pending.work, REFRESH_WAIT_MS)) {
          if (session.refreshes.get(key) === pending) session.refreshes.delete(key);
          if (pending.work.error) {
            failure = `refresh crashed (${pending.work.error.message})`;
            this.report("failed", `the ad-free stream's refresh: ${pending.work.error.message}`);
          } else {
            playlist = pending.work.value;
            if (playlist == null && earlier != null) playlist = earlier; // (the one that came in meanwhile)
            else if (playlist == null) failure = "refresh failed";
          }
        } else if (earlier != null) {
          playlist = earlier; // the fresh one is still on its way: the one that came in meanwhile now
        } else if (earlierFailure != null) {
          failure = earlierFailure; // the one before failed: that counts now (the fresh one goes on meanwhile)
        } else if (this.clock() - pending.startedAt < REFRESH_TIMEOUT_MS) {
          return committed; // still on its way: its last playlist now, the refresh on the next poll
        } else {
          pending.abort();
          if (session.refreshes.get(key) === pending) session.refreshes.delete(key);
          failure = "too slow to refresh";
        }
        if (failure != null) {
          const failures = (session.refreshFailures.get(key) || 0) + 1;
          session.refreshFailures.set(key, failures);
          if (failures < MAX_REFRESH_FAILURES) {
            // Its last good playlist again keeps the stream on one source; cutting the ad instead would switch
            // sources back and forth and stall the player.
            this.log(`Backup ${committed.playerType} ${failure}, serving its last playlist`);
            return committed;
          }
          // Its last playlist has nothing new any more: the player would stall until the break ends.
          this.log(`Backup ${committed.playerType} ${failure} ${failures} times in a row, looking for another`);
          session.backupResults.delete(key);
          session.refreshFailures.delete(key);
        } else if (isClean(playlist)) {
          session.refreshFailures.delete(key);
          const refreshed = { ...committed, playlist };
          session.backupResults.set(key, refreshed);
          return refreshed;
        } else {
          session.refreshFailures.delete(key);
          session.backupResults.delete(key);
        }
      }
      let lateFailure = null; // a search that failed after the poll that started it stopped waiting for it
      if (session.pendingSearch && session.pendingSearch.done) {
        if (session.pendingSearch.error) {
          lateFailure = session.pendingSearch.error;
          this.log(`Backup search failed: ${lateFailure.message}`);
          this.report("failed", `the search for an ad-free stream: ${lateFailure.message}`);
        }
        session.pendingSearch = null;
      }
      if (!session.pendingSearch) {
        // The player asks for a new playlist every couple of seconds. When no player type was ad-free, searching
        // again right away only floods Twitch with requests, which it answers by slowing everything down.
        const since = this.clock() - session.lastEmptySearchAt;
        if (since < EMPTY_SEARCH_COOLDOWN_MS) {
          this.log(`Backup search paused (nothing ad-free ${since}ms ago)`);
          return null;
        }
        // (a new search: how the last one ended is no longer why, unless it failed unseen; cleared before it
        // starts, as a search that can ask no player type ends at once with its own reason)
        session.searchOutcome = lateFailure ? failedSearch(lateFailure) : null;
        session.pendingSearch = track(this.search(session, target));
      }
      const search = session.pendingSearch;
      if (await this.within(search, PLAYER_WAIT_MS)) {
        if (search.error) {
          // The search itself failed: the ad plays, and the user is told why.
          this.log(`Backup search failed: ${search.error.message}`);
          this.report("failed", `the search for an ad-free stream: ${search.error.message}`);
          session.searchOutcome = failedSearch(search.error);
          return null;
        }
        const result = search.value;
        if (result && key !== urlKey(result.target)) {
          // (a search started for another quality stored its result for that one: this quality's own search
          // starts with its next poll)
          session.searchRunning = true;
          return session.backupResults.get(key) || null;
        }
        return result;
      }
      // A lower quality ad-free stream may already be in while better ones are still being asked.
      const provisional = session.backupResults.get(key) || null;
      session.searchRunning = provisional == null;
      this.log(`Backup search still running, ${provisional ? `serving ${provisional.playerType} ${provisional.resolution}`
        : "holding the ad back"} meanwhile`);
      return provisional;
    }

    // Tries every player type at once and stores the best ad-free one for target. One is stored as soon as it
    // arrives, so polls can use it; a better one replaces it if it comes in later. Nothing is stored when the ad
    // break ended meanwhile.
    async search(session, target) {
      const key = urlKey(target.url);
      const generation = session.breakGeneration;
      const controller = new AbortController();
      const arrived = [];
      let wake = null;
      let asked = 0;
      const done = PLAYER_TYPES.map(() => true);
      PLAYER_TYPES.forEach((playerType, rank) => {
        const failedAt = session.failedPlayerTypes.get(playerType);
        if (failedAt != null && this.clock() - failedAt < FAILED_TYPE_RETRY_MS) return;
        done[rank] = false;
        asked += 1;
        this.attempt(session, session.backupMasters.get(playerType) || null, target, playerType, controller.signal)
          // (a failure of its own, such as an answer it couldn't read, counts as a failed type)
          .catch((error) => ({ master: null, failed: true, error: `${playerType}: ${error.message}`, result: null }))
          .then((attempt) => {
            arrived.push({ rank, attempt });
            if (wake) wake();
          });
      });
      if (asked === 0) {
        session.searchOutcome = "asking Twitch's other players failed moments ago; Mor asks again shortly";
        return null;
      }
      let timedOut = false;
      const timer = this.timers.setTimeout(() => {
        timedOut = true;
        if (wake) wake();
      }, SEARCH_BUDGET_MS);
      let best = null;
      let bestRank = Infinity;
      let failed = 0;
      let lastError = null;
      try {
        for (let received = 0; received < asked; received++) {
          while (arrived.length === 0 && !timedOut) await new Promise((resolve) => { wake = resolve; });
          wake = null;
          if (arrived.length === 0) {
            this.log("Backup search ran out of time");
            break;
          }
          const { rank, attempt } = arrived.shift();
          const playerType = PLAYER_TYPES[rank];
          done[rank] = true;
          // The break ended meanwhile: stop here, and drop the requests still running.
          if (session.breakGeneration !== generation) break;
          if (attempt.failed) {
            session.failedPlayerTypes.set(playerType, this.clock());
            failed += 1;
            lastError = attempt.error;
            this.log(`Backup ${attempt.error}`);
          }
          if (attempt.master != null) session.backupMasters.set(playerType, attempt.master);
          else session.backupMasters.delete(playerType);
          if (attempt.result && rank < bestRank) {
            best = attempt.result;
            bestRank = rank;
            session.backupResults.set(key, best);
            session.refreshFailures.delete(key); // (the one before's failed refreshes aren't its own)
            this.log(`Clean ${playerType} playlist ${best.resolution} for ${session.channel}`);
          } else if (!attempt.result && !attempt.failed) {
            this.log(`Backup ${playerType} also has ads`);
          }
          // Done once nothing better can still come in.
          if (best && done.slice(0, bestRank).every(Boolean)) break;
        }
      } finally {
        this.timers.clearTimeout(timer);
        controller.abort();
      }
      if (session.breakGeneration !== generation) return null;
      // Every type failing (rather than having ads) points at a changed token or usher API, or at the network.
      // (said without the player type it was asked as, which only the log has a use for)
      if (!best && failed === asked) this.report("backups", lastError && lastError.replace(/^[^:]+: /, ""));
      if (!best) {
        session.searchOutcome = failed === asked ? `asking Twitch's other players failed: ${(lastError || "").replace(/^[^:]+: /, "")}`
          : timedOut ? "Twitch's other players didn't answer in time" : "Twitch's other players had the ad as well";
      }
      if (best) {
        if (this.problems.delete("backups")) this.changed();
        this.log(`Using ${best.playerType} playlist ${best.resolution} for ${session.channel}`);
      } else {
        session.lastEmptySearchAt = this.clock();
      }
      return best;
    }

    // One player type tried. -> {master (its list of qualities to keep for next time, or null to forget the one
    // kept), failed, error, result}
    async attempt(session, cachedMaster, target, playerType, signal) {
      const attempt = { master: null, failed: false, error: null, result: null };
      let master = cachedMaster;
      // A kept list of qualities can run out; only then is it worth asking for a fresh token. A playlist that
      // merely has ads keeps its list: the ad is in the stream, not the token.
      for (let round = 0; round < 2; round++) {
        const fresh = master == null;
        if (fresh) {
          try {
            // (one asked for ahead and still on its way is waited for, not asked again)
            const pending = round === 0 ? session.pendingMasters.get(playerType) : null;
            master = pending ? await untilAborted(pending, signal).catch(() => null) : null;
            if (signal && signal.aborted) throw new Error("search over");
            if (master == null) {
              // (on its way, so asking ahead doesn't ask for it again)
              const asking = this.fetchMaster(session, playerType, signal);
              if (!session.pendingMasters.has(playerType)) {
                session.pendingMasters.set(playerType, asking);
                const forget = () => { if (session.pendingMasters.get(playerType) === asking) session.pendingMasters.delete(playerType); };
                asking.then(forget, forget);
              }
              master = await asking;
            }
          } catch (error) {
            attempt.failed = true;
            attempt.error = `${playerType}: ${error.message}`;
            return attempt;
          }
        }
        attempt.master = master;
        const variant = H.closestVariant(H.parseMaster(master), target);
        if (!variant) {
          // Sound only: this type simply has no sound-only copy, its list stays good.
          if (target.resolution == null) return attempt;
          // A kept list may be an old or odd one: a fresh one is asked for before giving up.
          if (!fresh) {
            master = null;
            continue;
          }
          // No video quality at all: not a usable list, so neither an ad nor worth keeping.
          attempt.master = null;
          attempt.failed = true;
          attempt.error = `${playerType}: no video quality in its list of qualities`;
          return attempt;
        }
        const url = H.resolve(session.masterUrl, variant.url);
        const playlist = await this.fetchPlaylist(url, signal);
        if (playlist != null) {
          if (isClean(playlist)) {
            attempt.result = { playerType, playlist, url, resolution: variant.resolution, target: target.url };
          }
          return attempt;
        }
        // The media playlist couldn't be loaded: the kept list has run out.
        attempt.master = null;
        master = null;
        if (fresh) {
          // Not loaded even from a fresh list: a failure, not an ad.
          attempt.failed = true;
          attempt.error = `${playerType}: its media playlist couldn't be loaded`;
          break;
        }
      }
      return attempt;
    }

    tokenHeaders() {
      return tokenHeaders(this.pageHeaders() || {}, this.deviceId);
    }

    async fetchToken(channel, playerType, signal) {
      // (logged out: none of the page's own details, and a device of its own)
      const headers = typeParts(playerType).anon ? tokenHeaders({}, this.anonDeviceId) : this.tokenHeaders();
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

  // The headers of a token ask: the page's own (page: header name in lower case -> value), with Twitch's web client
  // id, and a device id of its own when the page's isn't known.
  const PAGE_HEADERS = { "authorization": "Authorization", "x-device-id": "X-Device-Id", "device-id": "X-Device-Id",
    "client-version": "Client-Version", "client-session-id": "Client-Session-Id", "client-integrity": "Client-Integrity" };

  // A promise, given up on when signal aborts.
  function untilAborted(promise, signal) {
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Error("aborted"));
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      promise.then(resolve, reject);
    });
  }

  // A device id as Twitch's web player makes one: 32 letters and digits.
  function newDeviceId() {
    const letters = "abcdefghijklmnopqrstuvwxyz0123456789";
    const bytes = new Uint8Array(32);
    if (typeof crypto !== "undefined" && crypto.getRandomValues) crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return Array.from(bytes, (b) => letters[b % letters.length]).join("");
  }

  function tokenHeaders(page, deviceId) {
    const headers = { "Client-ID": CLIENT_ID, "X-Device-Id": deviceId, "Content-Type": "text/plain;charset=UTF-8" };
    for (const [name, value] of Object.entries(page)) {
      const known = PAGE_HEADERS[name.toLowerCase()];
      if (known && typeof value === "string" && value !== "" && value !== "undefined") headers[known] = value;
    }
    return headers;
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

  return { Blocker, Session, PLAYER_TYPES, PROBLEMS, BLOCKED_HOSTS, BANNER_MS, PROBLEM_KEPT_MS, WATCHING, AD_PLAYED,
    BREAK_OVER, isBlockedHost, isMasterPlaylist, isLiveMediaPlaylist, isPreview, tokenPlayerType, tokenRequestBody,
    parseToken, usherUrl, qualityLabel, typeParts, tokenHeaders, PAGE_HEADERS, describeToken };
})();

if (typeof module !== "undefined") module.exports = MorAdblock;
