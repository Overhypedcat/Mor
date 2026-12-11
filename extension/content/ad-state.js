// Twitch's player's own word on whether it plays an ad, read where Twitch reads it: the "PlayerMetadata" events its
// media player sends as it reaches the stream's DATERANGE tags (Twitch's own ad label and count go by these: module
// "stitched ad metadata" in its bundle). A twitch-stitched-ad starts an ad of a break (its place in the break, how many
// ads, the break's length); a twitch-stream-source "live" ends the break (a postroll ends with its last ad's fourth
// quartile). The time left goes as Twitch counts it: the break's length less what the player has played of it, a
// jump of more than 1.5 s not counted (a player standing still on the ad stands still in the count too).
//
// Runs in the page's own world (manifest: "world": "MAIN"), where Twitch's player objects are, after
// content/player-restart.js (which finds them). What it finds goes on the player's own <video> as the attribute
// data-mor-ad (JSON: {left, position, of, roll, since}), which content/twitch.js reads and covers: the cover is on
// that very video and nowhere else. Log lines go out as "mor-note" events (content/token-type-relay.js).
"use strict";

const MorAdState = (() => {
  const METADATA = "PlayerMetadata"; // (Twitch's PlayerEventType.METADATA)
  const GAP_S = 1.5; // a move of the player's position larger than this isn't played time (Twitch's own count)
  // An ad whose end never came is let go: played this much past the break's length, or this long past it by the clock
  // (a player standing still on the ad for most of it still is covered).
  const PLAYED_PAST_S = 10;
  const LATE_S = 60;
  // The channel a Twitch page's path is about ("/name/about", "/popout/name/player", "/moderator/name" -> "name"), or the
  // path itself when it names none.
  function channelOf(path) {
    const parts = String(path || "").toLowerCase().split("/").filter(Boolean);
    if (parts[0] === "popout" || parts[0] === "moderator" || parts[0] === "embed") return parts[1] || path;
    return parts[0] || path;
  }

  const RELOAD_WAIT_MS = 10000; // ...or that hasn't played this long after loading again: over (its own error, say)
  const RELOAD_CLEAN_S = 3; // a player loaded again during an ad that plays this long with no ad of its own: over
  const NO_LENGTH_MS = 180000; // a break whose length isn't given is let go after this long
  const ATTRIBUTE = "data-mor-ad";

  function whole(value) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : null;
  }

  // A metadata event as Twitch's player sends it -> {start: {position, of, podS, adS, roll}}, {end: why},
  // {quartile: n} or null (not an ad's).
  function read(event) {
    if (!event || event.type !== "text/json" || typeof event.data !== "string") return null;
    let data;
    try {
      data = JSON.parse(event.data);
    } catch (error) {
      return null;
    }
    if (!data || typeof data !== "object") return null;
    if (data.CLASS === "twitch-stitched-ad") {
      const roll = String(data["X-TV-TWITCH-AD-ROLL-TYPE"] || "").toUpperCase();
      return { start: {
        id: typeof data.ID === "string" ? data.ID : null,
        position: (whole(data["X-TV-TWITCH-AD-POD-POSITION"]) || 0) + 1,
        of: whole(data["X-TV-TWITCH-AD-POD-LENGTH"]),
        podS: whole(data["X-TV-TWITCH-AD-POD-FILLED-DURATION"]),
        adS: Number.isFinite(parseFloat(data.DURATION)) ? parseFloat(data.DURATION) : null,
        roll: roll === "MIDROLL" ? "midroll" : roll === "POSTROLL" ? "postroll" : "preroll",
      } };
    }
    if (data.CLASS === "twitch-stream-source" && data["X-TV-TWITCH-STREAM-SOURCE"] === "live") return { end: "the stream is back" };
    if (data.CLASS === "twitch-ad-quartile") return { quartile: whole(data["X-TV-TWITCH-AD-QUARTILE"]) };
    return null;
  }

  // One player's ad: what its metadata and its position say.
  class Tracker {
    constructor() {
      this.ad = null; // {since, played, lastPos, position, of, podS, adS, roll}
    }

    // found: read()'s; now: ms; position: the player's position (s). -> a line for the log when it changed, or null
    // page: the page's address path (a channel), kept with a new ad
    metadata(found, now, position, page = null) {
      if (found.start) {
        const s = found.start;
        // (a break starts with its first ad; Twitch counts the break from there: its next ads go on with the count.
        // An ad no later in its break than the one playing, under another id, is another break's: the player went on
        // to a new stream or a new break without the old one's end. The same marker again changes nothing.)
        if (this.ad && s.id != null && s.id === this.ad.id) {
          this.ad.reloadAt = null; // (loaded again, the same ad goes on: its count with it)
          return null;
        }
        const fresh = !this.ad || s.position <= this.ad.position;
        if (fresh) this.ad = { since: now, played: 0, lastPos: position, waited: 0, lastTick: now, page, ...s };
        else Object.assign(this.ad, { id: s.id, position: s.position, of: s.of, adS: s.adS, roll: s.roll, podS: s.podS || this.ad.podS,
          reloadAt: null });
        return `ad ${s.position}${s.of ? ` of ${s.of}` : ""} (${s.roll}${s.podS ? `, the break ${s.podS} s` : ""}${
          s.adS ? `, this ad ${Math.round(s.adS)} s` : ""}) at position ${Number(position).toFixed(1)}`;
      }
      if (!this.ad) return null;
      if (found.end) return this.over(found.end);
      if (found.quartile === 4 && this.ad.roll === "postroll" && this.ad.of != null && this.ad.position >= this.ad.of) {
        return this.over("its last ad played");
      }
      return null;
    }

    // The player's position now: the time played; viewerPaused: the viewer has it paused (that time isn't counted
    // towards letting the ad go: played on, the rest of the ad is still covered). -> a line for the log when the ad was
    // let go, or null
    time(position, now, viewerPaused = false) {
      if (!this.ad) return null;
      const moved = this.ad.lastPos == null ? 0 : position - this.ad.lastPos;
      this.ad.lastPos = position;
      if (this.ad.reloadAt != null) {
        // (loaded again: what it plays isn't this ad's time until its ad is named again)
        if (moved > 0 && moved <= GAP_S) this.ad.reloadPlayed += moved;
        if (this.ad.reloadPlayed >= RELOAD_CLEAN_S) return this.over("its player loaded the stream again, without the ad");
        if (now - this.ad.reloadAt > RELOAD_WAIT_MS) return this.over("its player loaded again and didn't play");
      } else if (moved > 0 && moved <= GAP_S) {
        this.ad.played += moved;
      }
      if (viewerPaused) this.ad.waited += now - this.ad.lastTick;
      this.ad.lastTick = now;
      const { podS, played, since, waited } = this.ad;
      const running = now - since - waited;
      if (podS != null ? played > podS + PLAYED_PAST_S || running > (podS + LATE_S) * 1000 : running > NO_LENGTH_MS) {
        return this.over(`no end came (${Math.round(played)} s played, ${Math.round(running / 1000)} s since it began)`);
      }
      return null;
    }

    // The player's video loaded again (a new stream, or the same one after a stall): the ad stays until the new load
    // has played RELOAD_CLEAN_S without naming an ad (a new channel's clean stream), or names one.
    // page: the page's path now; another than the ad's (the viewer went to another channel): the ad is over at once.
    // -> a line for the log when it ended, or null
    reloaded(now, page = null) {
      if (!this.ad) return null;
      if (page != null && this.ad.page != null && channelOf(page) !== channelOf(this.ad.page)) return this.over("the page went to another channel");
      Object.assign(this.ad, { reloadAt: now, reloadPlayed: 0, lastPos: null });
      return null;
    }

    over(why) {
      const played = this.ad.played;
      this.ad = null;
      return `ad break over: ${why} (${Math.round(played)} s of it played)`;
    }

    // The break's seconds left as Twitch counts them, or null when its length isn't given.
    left() {
      if (!this.ad || this.ad.podS == null) return null;
      return Math.max(0, this.ad.podS - this.ad.played);
    }

    // What goes on the video, or null for nothing.
    mark() {
      if (!this.ad) return null;
      const { position, of, roll, since, reloadAt } = this.ad;
      return JSON.stringify({ left: this.left(), position, of, roll, since, ...(reloadAt != null ? { reloading: true } : {}) });
    }
  }

  if (typeof window !== "undefined" && typeof document !== "undefined" && typeof module === "undefined"
    && typeof MorPlayerRestart !== "undefined") {
    const players = new Map(); // Twitch's media player -> {tracker, listener, video (the one marked)}
    const note = (text) => document.dispatchEvent(new CustomEvent("mor-note", { detail: `Twitch's player: ${text}` }));
    const position = (player) => {
      try {
        const at = player.getPosition();
        return Number.isFinite(at) ? at : 0;
      } catch (error) {
        return 0;
      }
    };
    // The mark on the player's own video (moved if Twitch gave it another).
    const show = (player, held) => {
      const video = MorPlayerRestart.videoOf(player);
      const mark = held.tracker.mark();
      if (held.video && held.video !== video && held.video.hasAttribute(ATTRIBUTE)) held.video.removeAttribute(ATTRIBUTE);
      held.video = video || null;
      if (!video) return;
      if (mark == null) {
        if (video.hasAttribute(ATTRIBUTE)) video.removeAttribute(ATTRIBUTE);
      } else if (video.getAttribute(ATTRIBUTE) !== mark) {
        video.setAttribute(ATTRIBUTE, mark);
      }
    };
    let scanFailed = false;
    let lost = false; // a failure to follow Twitch's player was said and hasn't been undone
    // A stream playing on the page while no player of Twitch's is found: said once, after a while (the page builds
    // its player in its first seconds), so it is never silent that ads aren't covered.
    const MISSING_MS = 15000;
    let missingSince = null;
    let missingSaid = false;
    const playing = () => [...document.querySelectorAll("video")].some((v) => !v.paused && v.readyState >= 2
      && v.getBoundingClientRect().width > 0);
    const missing = (why) => {
      const now = Date.now();
      if (!playing()) return;
      if (missingSince == null) missingSince = now;
      if (!missingSaid && now - missingSince >= MISSING_MS) {
        missingSaid = true;
        lost = true;
        note(`couldn't be found (${why}): ads aren't covered`);
      }
    };
    const scan = () => {
      let found;
      try {
        const root = MorPlayerRestart.reactRoot(window);
        found = !root ? new Set() : new Set(MorPlayerRestart.findAll(root, (s) => s.props && s.props.mediaPlayerInstance
          && typeof s.props.mediaPlayerInstance.addEventListener === "function").map((s) => s.props.mediaPlayerInstance));
        if (found.size === 0) missing(root ? "no player of Twitch's in its page" : "Twitch's page isn't built as Mor knows it");
        else {
          missingSince = null;
          missingSaid = false; // (missed again later: said again)
        }
        scanFailed = false;
      } catch (error) {
        if (!scanFailed) note(`couldn't be found (${error && error.message}): ads aren't covered`);
        scanFailed = true;
        lost = true;
        return;
      }
      let listenFailed = false;
      for (const player of found) {
        if (players.has(player)) continue;
        const held = { tracker: new Tracker(), listener: null, video: null };
        held.listener = (event) => {
          const said = held.tracker.metadata(read(event) || {}, Date.now(), position(player), location.pathname);
          if (said) note(said);
          show(player, held);
        };
        try {
          player.addEventListener(METADATA, held.listener);
          players.set(player, held);
        } catch (error) {
          if (!lost) note(`its ad events couldn't be listened to (${error && error.message}): ads aren't covered`);
          listenFailed = true;
          lost = true;
        }
      }
      // (after a failure said, the first scan that follows a player of Twitch's again says so: the hub's problem goes)
      if (lost && !listenFailed && players.size > 0 && found.size > 0) {
        note("found: its ads are covered again");
        lost = false;
      }
      for (const [player, held] of players) {
        if (found.has(player)) continue;
        try { player.removeEventListener(METADATA, held.listener); } catch (error) { /* a player taken down */ }
        if (held.video && held.video.hasAttribute(ATTRIBUTE)) held.video.removeAttribute(ATTRIBUTE);
        if (held.tracker.ad) note("its player was replaced during an ad: that player's ad is over");
        players.delete(player);
      }
    };
    // (a new player is listened to at once: a pre-roll's first metadata comes within its first seconds. A player
    // loading a new stream into its video, another channel or itself again, leaves the ad it played: the new stream
    // brings its own ad markers.)
    document.addEventListener("loadstart", (event) => {
      for (const [player, held] of players) {
        if (!held.tracker.ad || held.video !== event.target) continue;
        const said = held.tracker.reloaded(Date.now(), location.pathname);
        note(said || "loaded again during an ad: covered until it plays without one");
        show(player, held);
      }
      scan();
    }, true);
    setInterval(scan, 2000);
    setInterval(() => {
      const now = Date.now();
      for (const [player, held] of players) {
        if (!held.tracker.ad) continue;
        const v = held.video;
        const said = held.tracker.time(position(player), now, Boolean(v && v.paused && v.readyState >= 3));
        if (said) note(said);
        show(player, held);
      }
    }, 250);
  }

  return { read, channelOf, Tracker, ATTRIBUTE, METADATA, GAP_S, LATE_S, PLAYED_PAST_S, RELOAD_CLEAN_S, RELOAD_WAIT_MS };
})();

if (typeof module !== "undefined") module.exports = MorAdState;
