// Reads the little of a fragmented MP4 (what Twitch's player hands its MediaSource) that says where a piece of the
// stream sits in time: an init segment's tracks (sound or picture, and their clock), and a media segment's start
// time on each track. Only the boxes' headers are read; a piece cut short just says less.
"use strict";

const MorMp4 = (() => {
  const CONTAINERS = new Set(["moov", "trak", "mdia", "moof", "traf"]);

  function u32(bytes, at) {
    return ((bytes[at] << 24) >>> 0) + (bytes[at + 1] << 16) + (bytes[at + 2] << 8) + bytes[at + 3];
  }

  function type(bytes, at) {
    return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
  }

  // Calls visit(type, bodyStart, bodyEnd) for each box, going into the containers above.
  function walk(bytes, start, end, visit) {
    let at = start;
    while (at + 8 <= end) {
      let size = u32(bytes, at);
      const name = type(bytes, at + 4);
      let header = 8;
      if (size === 1) {
        if (at + 16 > end) return;
        size = u32(bytes, at + 8) * 2 ** 32 + u32(bytes, at + 12);
        header = 16;
      } else if (size === 0) {
        size = end - at;
      }
      if (size < header) return; // (not a box: the rest isn't read)
      const bodyEnd = Math.min(end, at + size);
      visit(name, at + header, bodyEnd);
      if (CONTAINERS.has(name)) walk(bytes, at + header, bodyEnd, visit);
      at += size;
    }
  }

  // -> {tracks: [{id, kind ("soun", "vide", ...), timescale}], fragments: [{track, time}]}: an init segment has
  // tracks, a media segment fragments (time in its track's clock units).
  function read(bytes) {
    const tracks = [];
    const fragments = [];
    let track = null;
    let fragmentTrack = null;
    walk(bytes, 0, bytes.length, (name, at, end) => {
      if (name === "trak") {
        track = { id: null, kind: null, timescale: null };
        tracks.push(track);
      } else if (name === "tkhd" && track && end - at >= 24) {
        track.id = u32(bytes, at + (bytes[at] === 1 ? 20 : 12));
      } else if (name === "mdhd" && track && end - at >= 24) {
        track.timescale = u32(bytes, at + (bytes[at] === 1 ? 20 : 12));
      } else if (name === "hdlr" && track && end - at >= 12) {
        track.kind = type(bytes, at + 8);
      } else if (name === "tfhd" && end - at >= 8) {
        fragmentTrack = u32(bytes, at + 4);
      } else if (name === "tfdt" && end - at >= 8) {
        const time = bytes[at] === 1 ? (end - at >= 12 ? u32(bytes, at + 4) * 2 ** 32 + u32(bytes, at + 8) : null)
          : u32(bytes, at + 4);
        if (time != null) fragments.push({ track: fragmentTrack, time });
      }
    });
    return { tracks, fragments };
  }

  return { read };
})();

if (typeof module !== "undefined") module.exports = MorMp4;
