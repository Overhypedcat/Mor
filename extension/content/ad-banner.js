// The ad blocker's banner: a few words at the top left of the player ("Blocking ads (480p)") while an ad is being
// kept out of the stream. It lies over the player without taking clicks, and its size follows the player's.
"use strict";

const AdBanner = (() => {
  const STYLE = `
    :host {
      all: initial; position: absolute; inset: 0; z-index: 10; pointer-events: none;
      container-type: size; overflow: hidden;
    }
    :host([hidden]) { display: none; }
    .label {
      position: absolute; top: calc(var(--below, 0px) + clamp(6px, 1.2cqw, 14px)); left: clamp(6px, 1.2cqw, 14px);
      max-width: calc(100% - 2 * clamp(6px, 1.2cqw, 14px)); box-sizing: border-box;
      padding: 0.3em 0.75em; border-radius: 0.75em; background: rgba(0, 0, 0, 0.86); color: #fff;
      font: 500 clamp(10px, 0.95cqw, 13px)/1.35 Inter, "Roobert", "Helvetica Neue", Helvetica, Arial, sans-serif;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      -webkit-font-smoothing: antialiased; user-select: none;
    }
  `;

  // What the banner says now: the words the background sent, until their end (no playlist with an ad since).
  function textAt(ads, now) {
    return ads && ads.banner && now < ads.until ? ads.banner : null;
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
      root.append(style, this.label);
      this.drawn = null;
    }

    // Shows text over the player (container: the element the video fills), or takes the banner away (null).
    // below: how far down from the player's top Twitch's own header reaches now (px), which the banner stays under.
    show(container, text, below = 0) {
      if (!container || !text) {
        this.remove();
        return;
      }
      if (this.host.parentElement !== container) container.append(this.host);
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
    }
  }

  return { Banner, textAt };
})();

if (typeof module !== "undefined") module.exports = AdBanner;
