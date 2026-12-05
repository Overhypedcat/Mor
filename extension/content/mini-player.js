// Twitch's small "picture-by-picture" player above the chat, which Twitch opens during an ad break (the ad in the big
// player, the stream in the small one): with the ad blocker on, the big player plays the stream, so the small one
// would only show the ad. content/mini-player.css hides it, and whatever of it Twitch leaves above the chat, while
// the page's root carries data-mor-adblock (set here from the ad blocker's switch); a video in it is muted, as a
// hidden one still sounds. What was hidden goes into the ad blocker's log once, its outermost part's markup named, so
// a part Twitch adds later can be found from a report.
"use strict";

const MorMiniPlayer = (() => {
  const ATTRIBUTE = "data-mor-adblock";
  // (the same parts mini-player.css hides)
  const SELECTOR = '.picture-by-picture-player, .pbyp-player-instance, [class*="picture-by-picture"], [class*="pbyp"], '
    + '[data-a-target*="pbyp"], [data-a-target*="picture-by-picture"], [data-a-player-type="picture-by-picture"]';
  // (never hidden: the main player or anything in it, or anything holding it, the chat or the page; as mini-player.css)
  const KEEP = '[data-a-player-type^="site"], [data-a-player-type^="site"] *';
  const KEEP_INSIDE = '[data-a-player-type^="site"], .chat-shell, .stream-chat, [data-a-target="chat-scroller"], main, nav';
  const LOOK_MS = 1000;
  const UP = 4; // how many of an element's parents are named in the log

  // One element as "tag.class.class[data-a-target=x][data-a-player-type=y]".
  function named(element) {
    if (!element || !element.tagName) return "?";
    const classes = typeof element.className === "string" ? element.className.trim().split(/\s+/).filter(Boolean) : [];
    let out = element.tagName.toLowerCase() + classes.map((c) => "." + c).join("");
    for (const attribute of ["data-a-target", "data-test-selector", "data-a-player-type"]) {
      const value = element.getAttribute && element.getAttribute(attribute);
      if (value) out += `[${attribute}=${value}]`;
    }
    return out;
  }

  // An element and its parents, innermost first: "div.a < div.b < section.c".
  function described(element) {
    const parts = [];
    for (let at = element, i = 0; at && at.tagName && i <= UP; at = at.parentElement, i++) parts.push(named(at));
    return parts.join(" < ");
  }

  // Whether Mor hides this element (what mini-player.css selects, while the switch is on).
  const hidden = (element) => element.matches(SELECTOR) && !element.matches(KEEP) && !element.querySelector(KEEP_INSIDE);
  // The outermost hidden part holding this element, or null.
  function hiddenPart(element) {
    let found = null;
    for (let at = element; at && at.matches; at = at.parentElement) if (hidden(at)) found = at;
    return found;
  }

  const api = { named, described, hidden, hiddenPart, SELECTOR, ATTRIBUTE, KEEP, KEEP_INSIDE };
  if (typeof document === "undefined" || typeof browser === "undefined") return api;

  const root = document.documentElement;
  const show = (on) => {
    if (!root) return;
    if (on) root.setAttribute(ATTRIBUTE, "");
    else root.removeAttribute(ATTRIBUTE);
  };
  show(true); // (on by default, as the ad blocker)
  try {
    browser.storage.local.get("adblock").then((saved) => show(saved.adblock !== false), () => {});
    browser.storage.onChanged.addListener((changes) => {
      if (changes.adblock) show(changes.adblock.newValue !== false);
    });
  } catch (error) { /* the extension is reloading */ }

  // The videos Mor muted: given their sound back when they leave the hidden part (Twitch moving its player) or the
  // ad blocker is switched off; a video the viewer muted is never touched.
  const muted = new Set();
  const silence = (video) => {
    if (video.muted) return;
    video.muted = true;
    muted.add(video);
    // (sound turned on by the viewer or Twitch meanwhile: theirs from then on)
    video.addEventListener("volumechange", () => {
      if (!video.muted) muted.delete(video);
    });
  };
  const giveBack = (all) => {
    for (const video of muted) {
      if (!video.isConnected) muted.delete(video);
      else if (all || !hiddenPart(video)) {
        muted.delete(video);
        video.muted = false;
      }
    }
  };
  // (at once when a hidden video starts, and on every look below)
  document.addEventListener("play", (event) => {
    if (root && root.hasAttribute(ATTRIBUTE) && event.target instanceof HTMLVideoElement && hiddenPart(event.target)) {
      silence(event.target);
    }
  }, true);

  const told = new WeakSet();
  setInterval(() => {
    if (!root || !root.hasAttribute(ATTRIBUTE)) {
      giveBack(true);
      return;
    }
    giveBack(false);
    for (const element of document.querySelectorAll(SELECTOR)) {
      if (!hidden(element)) continue;
      for (const video of element.querySelectorAll("video")) silence(video);
      if (element.tagName === "VIDEO") silence(element);
      if (told.has(element) || hiddenPart(element) !== element) continue;
      told.add(element);
      try {
        browser.runtime.sendMessage({ type: "media-note",
          text: `Hid Twitch's picture-by-picture player: ${described(element)}`.slice(0, 600) }).catch(() => {});
      } catch (error) { /* the extension is reloading */ }
    }
  }, LOOK_MS);
  return api;
})();

if (typeof module !== "undefined") module.exports = MorMiniPlayer;
