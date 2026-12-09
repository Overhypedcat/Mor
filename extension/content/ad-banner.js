// The ad blocker's banner: a few words at the top left of the player ("Waiting for ad-free feed") while the picture
// waits for an ad-free copy; and its cover: black over the whole player, with the time left in the middle, while
// an ad no copy could replace plays. Both lie over the player without taking clicks; while the cover is on, the
// page script keeps every click, scroll and player hotkey on the player from reaching the page (user, 2026-12-09:
// "its a cover", nothing under it works: not the ad's link, not Twitch's controls). Its size follows the player's.
"use strict";

const AdBanner = (() => {
  const STYLE = `
    :host {
      all: initial; position: absolute; inset: 0; z-index: 10; pointer-events: none;
      container-type: size; overflow: hidden;
    }
    :host([hidden]) { display: none; }
    .cover {
      position: absolute; inset: 0; background: #000; display: none;
      align-items: center; justify-content: center;
    }
    .cover.on { display: flex; }
    .words { display: flex; flex-direction: column; align-items: center; gap: 0.6em; padding: 0 1.5em; }
    .time {
      color: #fff; text-align: center;
      font: 500 clamp(13px, 2.6cqw, 34px)/1.3 Inter, "Roobert", "Helvetica Neue", Helvetica, Arial, sans-serif;
      font-variant-numeric: tabular-nums; -webkit-font-smoothing: antialiased; user-select: none;
    }
    .why {
      color: rgba(255, 255, 255, 0.72); text-align: center; max-width: 46em;
      font: 400 clamp(11px, 1.3cqw, 17px)/1.45 Inter, "Roobert", "Helvetica Neue", Helvetica, Arial, sans-serif;
      -webkit-font-smoothing: antialiased; user-select: none;
    }
    .why:empty { display: none; }
    .label {
      position: absolute; top: calc(var(--below, 0px) + clamp(6px, 1.2cqw, 14px)); left: clamp(6px, 1.2cqw, 14px);
      max-width: calc(100% - 2 * clamp(6px, 1.2cqw, 14px)); box-sizing: border-box;
      padding: 0.3em 0.75em; border-radius: 0.75em; background: rgba(0, 0, 0, 0.86); color: #fff;
      font: 500 clamp(12px, 1.15cqw, 16px)/1.35 Inter, "Roobert", "Helvetica Neue", Helvetica, Arial, sans-serif;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      -webkit-font-smoothing: antialiased; user-select: none;
    }
  `;

  // What is kept from the page on the covered player while the cover is on: every click and scroll on it (the ad's
  // link, Twitch's click layer, its control bar and menus alike) ...
  const COVER_STOPS = ["click", "dblclick", "auxclick", "mousedown", "mouseup", "pointerdown", "pointerup",
    "touchstart", "touchend", "contextmenu", "wheel"];
  // ...and the keys that work the player (Twitch's hotkeys: space, k, m, f, arrows...): those pressed on the player
  // or on the page itself (nothing focused), never typed into a field (the chat), nor in a menu or dialog of the
  // page (Escape, arrows there go on working).
  const COVER_KEYS = ["keydown", "keypress", "keyup"];

  // Whether a key pressed on this element is typing (a field, the chat), not a player hotkey.
  function typing(target) {
    return !!(target && (target.isContentEditable
      || (typeof target.closest === "function" && target.closest("input, textarea, select"))));
  }

  // Whether a key pressed on target (the event's first target, inside shadow roots too) works the covered player:
  // pressed on the player, or on the page with nothing focused, and not typed into a field.
  function hotkey(target, player, page) {
    if (!target || typing(target)) return false;
    return target === page.body || target === page.documentElement || !!(player && player.contains(target));
  }

  // What the banner says now: the words the background sent, until their end (no playlist with an ad since).
  function textAt(ads, now) {
    return ads && ads.banner && now < ads.until ? ads.banner : null;
  }

  // How much of the ad is left on screen (ms), or null when it can't be told; <= 0 when it's over on screen.
  // cover: {endsInMs: the ad left past the stream's newest segment}; lead: how far the player's picture was behind
  // the newest video it had when the cover was told (ms); played: how much the picture has played since (ms). (The
  // player's own progress, not the clock: paused, stalled or playing out a held-back ad, the time stands with it.)
  function coverLeft(cover, lead, played) {
    if (!cover || cover.endsInMs == null) return null;
    return cover.endsInMs + lead - played;
  }

  // Why the player is black, under the time: Twitch puts its ads into the stream itself, and the cover says what
  // Mor did about this one (held: the stream waits on it cut out; else it plays under the black, its sound off).
  const WHY_HELD = "Twitch put an ad into the stream here. Mor cut it out, but Twitch has no ad-free copy of the "
    + "stream to show in its place right now, so the stream waits until the ad is over.";
  const WHY_PLAYED = "Twitch put an ad into the stream here, and has no ad-free copy of the stream to show in its "
    + "place right now. Mor hides the ad and mutes it until it is over.";

  function coverWhy(held) {
    return held ? WHY_HELD : WHY_PLAYED;
  }

  // The cover's words: "Ad ends in 0:32", or, with its end not given, that it waits for it.
  // held: the stream waits on the ad; past its count it waits only for Twitch to send the stream again.
  function coverText(left, held = false) {
    if (held && left != null && left <= 0) return "Ad over, waiting for the stream";
    if (left == null) return held ? "Waiting for the ad to end" : "Ad playing, waiting for it to end";
    const seconds = Math.max(1, Math.ceil(left / 1000));
    return `Ad ends in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  }

  class Banner {
    constructor() {
      this.host = document.createElement("div");
      this.host.setAttribute("data-mor", "ad-banner");
      // (set on the element itself too: the page's own rules for the player's children come before a shadow
      // root's, and the banner must never take a click or a place in the player's layout)
      for (const [name, value] of [["position", "absolute"], ["inset", "0"], ["pointer-events", "none"],
        ["margin", "0"], ["padding", "0"], ["border", "0"], ["background", "none"], ["z-index", "10"],
        ["display", "block"], ["overflow", "hidden"], ["container-type", "size"]]) {
        this.host.style.setProperty(name, value, "important");
      }
      const root = this.host.attachShadow({ mode: "closed" });
      const style = document.createElement("style");
      style.textContent = STYLE;
      this.label = document.createElement("div");
      this.label.className = "label";
      this.label.setAttribute("role", "status");
      this.coverBox = document.createElement("div");
      this.coverBox.className = "cover";
      this.time = document.createElement("div");
      this.time.className = "time";
      this.time.setAttribute("role", "timer");
      this.why = document.createElement("div");
      this.why.className = "why";
      const words = document.createElement("div");
      words.className = "words";
      words.append(this.time, this.why);
      this.coverBox.append(words);
      root.append(style, this.coverBox, this.label);
      this.drawn = null;
      this.timeDrawn = null;
    }

    // Covers the player black with the time left in the middle (time: its words) and why under it, or takes the
    // cover off (null). The label stays hidden meanwhile.
    cover(container, time, why = "") {
      if (!container || time == null) {
        if (this.coverBox.classList.contains("on")) this.coverBox.classList.remove("on");
        this.label.hidden = false;
        if (this.timeDrawn !== null) this.timeDrawn = null;
        if (!this.drawn) this.remove();
        return;
      }
      if (this.host.parentElement !== container) container.append(this.host);
      this.coverBox.classList.add("on");
      this.label.hidden = true;
      if (time !== this.timeDrawn) {
        this.timeDrawn = time;
        this.time.textContent = time;
      }
      if (this.why.textContent !== why) this.why.textContent = why;
    }

    // Shows text over the player (container: the element the video fills), or takes the banner away (null).
    // below: how far down from the player's top Twitch's own header reaches now (px), which the banner stays under.
    show(container, text, below = 0) {
      if (!container || !text) {
        this.drawn = null;
        this.label.textContent = "";
        if (this.timeDrawn === null) this.remove();
        return;
      }
      if (this.host.parentElement !== container) container.append(this.host);
      this.label.hidden = this.timeDrawn !== null;
      if (below !== this.below) {
        this.below = below;
        this.label.style.setProperty("--below", `${below}px`);
      }
      if (text !== this.drawn) {
        this.drawn = text;
        this.label.textContent = text;
      }
    }

    remove() {
      if (this.host.parentElement) this.host.remove();
      this.drawn = null;
      this.timeDrawn = null;
      this.coverBox.classList.remove("on");
    }
  }

  return { Banner, textAt, coverLeft, coverText, coverWhy, typing, hotkey, COVER_STOPS, COVER_KEYS };
})();

if (typeof module !== "undefined") module.exports = AdBanner;
