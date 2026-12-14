// Plays a stream that Twitch's player left paused when it loaded (user, 2026-12-09: "when I load into streams the
// video player is always paused and I need to click play"). Only right after a stream starts loading in the player
// being watched, never once the viewer paused it themselves, and a few tries at most, so it never fights the viewer
// or the player.
const MorAutoplay = (() => {
  const START_MS = 15000; // how long after a stream starts loading (with its tab shown) a pause is taken as Twitch's
  const TRY_EVERY_MS = 1000; // between two tries
  const TRIES = 5;
  const INPUT_MS = 1000; // a pause this soon after the viewer's click or key is theirs: left alone
  const READY = 3; // HAVE_FUTURE_DATA: the player has enough to play (before that, it's still loading, not paused)

  class Starter {
    constructor() {
      this.loads = new WeakMap(); // video -> {since, channel, tries, lastTry, viewer, done}
      this.lastInput = -Infinity;
    }

    // A stream starts loading in this video (its loadstart, or the video as found when Mor starts), on this channel.
    // Twitch loading its player again on the same channel (after a break, after an error) keeps a viewer's pause.
    loaded(video, now, channel = null) {
      const before = this.loads.get(video);
      const viewer = Boolean(before && before.viewer && before.channel === channel);
      this.loads.set(video, { since: now, channel, tries: 0, lastTry: -Infinity, viewer, done: false });
    }

    // The viewer clicked or pressed a key (a trusted event) somewhere on the page.
    input(now) {
      this.lastInput = now;
    }

    // The video paused: the viewer's own pause if it came right after their click or key (it stays paused). One that
    // came with no input while the video had run out of picture (readyState under HAVE_FUTURE_DATA) is Twitch's
    // player stopping itself (a break waited out on empty pieces); any other (a media key, earbuds) is the viewer's.
    paused(video, now) {
      const load = this.loads.get(video);
      if (!load) return;
      if (now - this.lastInput < INPUT_MS) load.viewer = true;
      load.starved = !load.viewer && video.readyState < 3;
    }

    // The video plays again (the viewer's pause, if it was one, is over; a later pause is weighed afresh).
    played(video) {
      const load = this.loads.get(video);
      if (load) {
        load.viewer = false;
        load.starved = false;
      }
    }

    // Whether this video is paused because Twitch's player stopped itself when it ran out of picture.
    stoppedItself(video) {
      const load = video && this.loads.get(video);
      return Boolean(load && load.starved && !load.viewer && video.paused);
    }

    // The viewer paused this video another way (a media key): theirs, as a paused() one.
    byViewer(video) {
      const load = this.loads.get(video);
      if (load) {
        load.viewer = true;
        load.starved = false;
      }
    }

    // Whether the viewer has this video's stream paused.
    viewerPaused(video) {
      const load = video && this.loads.get(video);
      return Boolean(load && load.viewer && video.paused);
    }

    // What to do now for the stream being watched: "play" (a try is due), "gave-up" (once: still paused after every
    // try), or null. visible: the tab is shown (a tab in the background isn't played; its time starts when shown).
    next(video, now, visible) {
      const load = video && this.loads.get(video);
      if (!load || load.done) return null;
      if (!video.paused) {
        load.done = true; // (it plays, shown or not: nothing more to do for this load)
        load.viewer = false; // (played again: the viewer's pause is over, a later load is Twitch's again)
        return null;
      }
      if (load.viewer) return null;
      if (!visible) {
        load.since = now;
        return null;
      }
      if (video.readyState < READY || now - load.lastTry < TRY_EVERY_MS) {
        if (now - load.since > START_MS) load.done = true; // (never ready in time: a dead stream isn't kept trying)
        return null;
      }
      if (load.tries >= TRIES || now - load.since > START_MS) {
        load.done = true;
        return load.tries > 0 ? "gave-up" : null;
      }
      load.tries += 1;
      load.lastTry = now;
      return "play";
    }

    // How many tries this load has had.
    tries(video) {
      const load = video && this.loads.get(video);
      return load ? load.tries : 0;
    }
  }

  return { Starter, START_MS, TRY_EVERY_MS, TRIES, INPUT_MS };
})();

if (typeof module !== "undefined") module.exports = MorAutoplay;
