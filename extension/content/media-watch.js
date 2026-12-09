// What Twitch's player does with the stream it gets, for the ad blocker's log: the pieces of sound and picture it
// hands its MediaSource (where each sits in time: a jump in one and not the other is sound and picture going out of
// step), what it has buffered, and its video's waits and stalls. It only watches; nothing is changed. Runs before
// the page's own scripts, so the player's first pieces are seen too.
"use strict";

const MorMediaWatch = (() => {
  const JUMP_S = 1; // a piece this much past the one before it on its track (or 2.5 times the usual step, if more),
  // or before it at all, is a jump
  const SUMMARY_MS = 5000; // how often the player's state goes into the log while pieces come in
  const KEPT_NOTES = 60; // the latest notes, for a report
  const KEPT_BUFFERS = 6; // buffers remembered (a player has two: sound and picture)

  // The bookkeeping, apart from the page (tested on its own). note(text) takes each line for the log.
  class Watch {
    constructor(note) {
      this.note = note;
      this.buffers = new Map(); // a SourceBuffer (or any key standing for one) -> {kind, timescale, last, at}
      this.lastAppend = 0;
      this.given = 0; // counts what the buffers were given, so the one given something last is known
    }

    // An init segment: which track this buffer carries from now on.
    init(key, info, now) {
      const track = info.tracks.find((t) => t.kind === "soun" || t.kind === "vide") || info.tracks[0];
      if (!track) return;
      const kind = track.kind === "soun" ? "sound" : track.kind === "vide" ? "picture" : String(track.kind);
      const before = this.buffers.get(key);
      this.buffers.delete(key); // (set again as the newest; a player started again leaves its old ones behind)
      if (this.buffers.size >= KEPT_BUFFERS) this.buffers.delete(this.buffers.keys().next().value);
      this.buffers.set(key, { kind, track: track.id, timescale: track.timescale || 1, last: before ? before.last : null,
        step: before ? before.step : 0, at: now, order: ++this.given });
      if (!before || before.kind !== kind || before.timescale !== track.timescale) {
        this.note(`${kind} track starts (clock ${track.timescale}/s)`);
      }
    }

    // A media segment: its start time on the buffer's track, and a note when it jumps.
    media(key, info, now) {
      const buffer = this.buffers.get(key);
      if (!buffer || info.fragments.length === 0) return;
      this.lastAppend = now;
      // (its own track's piece, if the buffer carries more than one)
      const fragment = info.fragments.find((f) => f.track === buffer.track) || info.fragments[0];
      const time = fragment.time / buffer.timescale;
      if (buffer.last != null) {
        const jump = time - buffer.last;
        if ((buffer.step > 0 && jump > Math.max(JUMP_S, 2.5 * buffer.step)) || jump < 0) { // (the first step is learned)
          const other = this.other(buffer);
          this.note(`${buffer.kind} jumps ${jump > 0 ? "+" : ""}${jump.toFixed(3)} s to ${time.toFixed(3)}`
            + (other && other.last != null ? ` (${other.kind} at ${other.last.toFixed(3)})` : ""));
        }
      }
      if (buffer.last != null && time > buffer.last) buffer.step = time - buffer.last;
      buffer.last = time;
      buffer.at = now;
      buffer.order = ++this.given;
    }

    other(buffer) {
      for (const [kind, b] of Object.entries(this.newest())) if (kind !== buffer.kind) return b;
      return null;
    }

    // Of each kind, the buffer that was given something last: the player playing now (one started again, or another
    // player on the page, leaves its others behind, still remembered).
    newest() {
      const out = {};
      for (const b of this.buffers.values()) if (!out[b.kind] || b.order > out[b.kind].order) out[b.kind] = b;
      return out;
    }

    // The newest piece's time on each track, and how far apart sound and picture are (sound minus picture).
    tracks() {
      const out = {};
      for (const [kind, b] of Object.entries(this.newest())) if (b.last != null) out[kind] = b.last;
      if (out.sound != null && out.picture != null) out.apart = out.sound - out.picture;
      return out;
    }

    active(now) {
      return now - this.lastAppend < SUMMARY_MS;
    }
  }

  // What a video or SourceBuffer has buffered, as "start-end,...": null when it can't say (a SourceBuffer taken out of
  // its MediaSource throws when asked).
  function ranges(holder) {
    const out = [];
    try {
      const timeRanges = holder.buffered;
      for (let i = 0; i < timeRanges.length; i++) out.push(`${timeRanges.start(i).toFixed(2)}-${timeRanges.end(i).toFixed(2)}`);
    } catch (error) {
      return null;
    }
    return out.join(",");
  }

  // The player's video (the biggest one that has anything), described in a few words.
  function describeVideo(video) {
    const player = video.closest && video.closest("[data-a-player-type]");
    let dropped = "";
    try {
      const q = video.getVideoPlaybackQuality();
      dropped = ` dropped ${q.droppedVideoFrames}/${q.totalVideoFrames}`;
    } catch (error) { /* not given */ }
    return `t=${video.currentTime.toFixed(2)} rs=${video.readyState}${video.paused ? " paused" : ""}`
      + ` ${video.videoWidth}x${video.videoHeight} buffered ${ranges(video) || "none"}${dropped}`
      + (player ? ` (${player.getAttribute("data-a-player-type")})` : "");
  }

  function mainVideo() {
    let best = null;
    let bestScore = -1;
    for (const video of document.querySelectorAll("video")) {
      const r = video.getBoundingClientRect();
      const score = video.readyState * 1e7 + r.width * r.height;
      if (score > bestScore) {
        best = video;
        bestScore = score;
      }
    }
    return best;
  }

  if (typeof window === "undefined" || !window.wrappedJSObject || typeof exportFunction !== "function") {
    return { Watch };
  }

  const notes = []; // the latest, for a report
  function note(text) {
    notes.push(`${new Date().toISOString().slice(11, 23)} ${text}`);
    if (notes.length > KEPT_NOTES) notes.shift();
    try {
      browser.runtime.sendMessage({ type: "media-note", text }).catch(() => {});
    } catch (error) { /* the extension is reloading */ }
  }
  const watch = new Watch(note);
  const page = window.wrappedJSObject;
  const sourceBuffers = new Map(); // kind -> the page's SourceBuffer carrying it, for what it has buffered

  // The first bytes of a piece the page hands over (its own ArrayBuffer or view), copied out of the page.
  function head(data, length) {
    const buffer = data.buffer || data;
    const offset = data.buffer ? data.byteOffset : 0;
    const size = Math.min(data.byteLength, length);
    const view = new page.Uint8Array(buffer, offset, size);
    const out = new Uint8Array(size);
    try {
      out.set(view); // (one copy)
    } catch (error) {
      for (let i = 0; i < size; i++) out[i] = view[i];
    }
    return out;
  }

  // A piece's few bytes that say where it is: a media segment's are near its start; an init segment (it starts
  // with ftyp or moov) is read further.
  function pieceHead(data) {
    const first = head(data, 512);
    const box = first.length >= 8 ? String.fromCharCode(first[4], first[5], first[6], first[7]) : "";
    return box === "ftyp" || box === "moov" ? head(data, 4096) : first;
  }
  let failed = false; // (the first failure to read a piece is said; the pieces go on to the player regardless)

  try {
    const proto = page.SourceBuffer.prototype;
    const original = proto.appendBuffer;
    exportFunction(function appendBuffer(data) {
      try {
        const info = MorMp4.read(pieceHead(data));
        const now = Date.now();
        if (info.tracks.length) {
          watch.init(this, info, now);
          const b = watch.buffers.get(this);
          if (b) sourceBuffers.set(b.kind, this); // (the newest of its kind, for the summary's buffered ranges)
        } else {
          watch.media(this, info, now);
        }
      } catch (error) {
        if (!failed) note(`can't read the player's pieces: ${error.message}`);
        failed = true;
      }
      return original.call(this, data);
    }, proto, { defineAs: "appendBuffer" });
  } catch (error) {
    note(`can't watch the player's pieces: ${error.message}`);
  }

  setInterval(() => {
    const now = Date.now();
    if (!watch.active(now)) return;
    const parts = [];
    for (const [kind, sb] of [...sourceBuffers]) {
      const buffered = ranges(sb);
      if (buffered === null) { // (a player started again: its old buffer is gone)
        sourceBuffers.delete(kind);
        watch.buffers.delete(sb);
      }
      else parts.push(`${kind} buffered ${buffered || "none"}`);
    }
    const t = watch.tracks(); // (after the buffers gone are forgotten)
    const video = mainVideo();
    note(`player ${video ? describeVideo(video) : "no video"}; newest pieces sound ${t.sound != null ? t.sound.toFixed(3) : "-"}`
      + ` picture ${t.picture != null ? t.picture.toFixed(3) : "-"}`
      + (t.apart != null ? ` (sound-picture ${t.apart >= 0 ? "+" : ""}${t.apart.toFixed(3)} s)` : "")
      + (parts.length ? `; ${parts.join("; ")}` : ""));
  }, SUMMARY_MS);

  // the video's waits, stalls and changes of size (a quality switch), as they happen
  for (const type of ["waiting", "stalled", "play", "pause", "playing", "seeking", "seeked", "resize", "error", "emptied",
    "loadstart"]) {
    document.addEventListener(type, (event) => {
      if (!(event.target instanceof HTMLVideoElement)) return;
      const video = event.target;
      const error = type === "error" && video.error ? ` (${video.error.code}: ${video.error.message})` : "";
      note(`video ${type}${error} ${describeVideo(video)}`);
    }, true);
  }

  return {
    Watch,
    // for a report: what was last seen
    snapshot() {
      const video = mainVideo();
      return { video: video ? describeVideo(video) : null, tracks: watch.tracks(), notes: notes.slice() };
    },
  };
})();

if (typeof module !== "undefined") module.exports = MorMediaWatch;
