// The ad blocker's label: a few words at the top left of the player while an ad break is on ("Blocking ads (720p)",
// or "No ad-free feed found, ad ends in 0:42" while the stream waits on its last picture). It lies over the player
// without taking clicks or covering its controls; its size follows the player's.
"use strict";

const AdBanner = (() => {
  const STYLE = `
    :host {
      all: initial; position: absolute; inset: 0; z-index: 10; pointer-events: none;
      container-type: size; overflow: hidden;
    }
    .label {
      position: absolute; top: calc(var(--below, 0px) + clamp(6px, 1.2cqw, 14px)); left: clamp(6px, 1.2cqw, 14px);
      max-width: calc(100% - 2 * clamp(6px, 1.2cqw, 14px)); box-sizing: border-box;
      padding: 0.3em 0.75em; border-radius: 0.75em; background: rgba(0, 0, 0, 0.86); color: #fff;
      font: 500 clamp(12px, 1.15cqw, 16px)/1.35 Inter, "Roobert", "Helvetica Neue", Helvetica, Arial, sans-serif;
      font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      -webkit-font-smoothing: antialiased; user-select: none;
    }
  `;

  // Whether a key pressed on this element is typing (a field, the chat), not a player hotkey.
  function typing(target) {
    return !!(target && (target.isContentEditable
      || (typeof target.closest === "function" && target.closest("input, textarea, select"))));
  }

  // The label's words: the background's (text), and with the ad's end known (endsAt, ms), the time it has left, by the
  // clock: "No ad-free feed found, ad ends in 0:42"; "..., ad ending" once the count has run out before the break.
  function labelText(text, endsAt, now) {
    if (!text) return null;
    if (typeof endsAt !== "number" || !Number.isFinite(endsAt)) return text;
    const seconds = Math.ceil((endsAt - now) / 1000);
    if (seconds <= 0) return `${text}, ad ending`;
    return `${text}, ad ends in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  }

  class Banner {
    constructor() {
      this.host = document.createElement("div");
      this.host.setAttribute("data-mor", "ad-banner");
      // (set on the element itself too: the page's own rules for the player's children come before a shadow
      // root's, and the label must never take a click or a place in the player's layout)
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
      this.below = null; // (set on the first show)
    }

    // Shows text over the player (container: the element the video fills), or takes the label away (null).
    // below: how far down from the player's top Twitch's own header reaches now (px), which the label stays under.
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

  return { Banner, labelText, typing };
})();

if (typeof module !== "undefined") module.exports = AdBanner;
