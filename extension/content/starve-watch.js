// Whether the stream being watched keeps running out of video: the connection it comes through is too slow for its
// quality. The background then moves the 1440p unlock's tunnel to another VPN server (user, 2026-12-14: the stream
// froze on a slow free server and played fine without the VPN). Only the time the video waits for data while it
// should be playing counts: not its start (it hasn't played yet), not a pause of the viewer's, not an ad break (the
// stream waits on empty pieces then: the waiting is dropped while the ad blocker's label is up, and the background,
// which knows the break, leaves out a report that comes in one anyway).
const MorStarve = (() => {
  const WINDOW_MS = 30000; // the stretch the waiting is added up over
  const STARVED_MS = 5000; // this much waiting in it is too slow (his report: a slow server ~6 s in 15 s, a good one
  // under 1 s at a time, minutes apart)
  const LONGEST_STEP_MS = 1000; // a gap between two looks counts this much at most (a throttled timer, a sleep)
  const READY = 3; // HAVE_FUTURE_DATA: under it the video has run out

  class Watch {
    constructor() {
      this.video = null;
      this.started = false; // the video played in this load (before that, waiting is its start)
      this.last = null; // the last look's time
      this.waits = []; // [{at, ms}] the waiting seen in the window
    }

    // The video started loading a stream anew (Twitch's player reloads after a long wait): its start isn't counted,
    // the waiting before it still is.
    loaded(video) {
      if (video === this.video) this.started = false;
    }

    // A look at the stream's video now. viewerPaused: the viewer has it paused; inBreak: an ad break is on (what
    // was counted is dropped). -> {starvedMs, windowMs} once the waiting in the window reaches STARVED_MS (then
    // counted afresh), else null.
    sample(video, now, viewerPaused = false, inBreak = false) {
      if (video !== this.video) {
        this.video = video;
        this.started = false;
        this.last = null;
        this.waits = [];
      }
      const step = this.last === null ? 0 : Math.max(0, Math.min(now - this.last, LONGEST_STEP_MS));
      this.last = now;
      if (!video) return null;
      if (inBreak) {
        this.waits = [];
        return null;
      }
      if (video.readyState >= READY && !video.paused) this.started = true;
      if (this.started && video.readyState < READY && !viewerPaused && !video.ended && step > 0) {
        this.waits.push({ at: now, ms: step });
      }
      while (this.waits.length && this.waits[0].at <= now - WINDOW_MS) this.waits.shift();
      const starvedMs = this.waits.reduce((sum, w) => sum + w.ms, 0);
      if (starvedMs < STARVED_MS) return null;
      this.waits = [];
      return { starvedMs, windowMs: WINDOW_MS };
    }
  }

  return { Watch, WINDOW_MS, STARVED_MS };
})();

if (typeof module !== "undefined") module.exports = MorStarve;
