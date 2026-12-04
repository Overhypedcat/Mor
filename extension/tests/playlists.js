// Builds playlists shaped like the ones Twitch serves, for the tests.
"use strict";

const START = Date.parse("2026-10-28T12:00:00Z");
const AD_DATERANGE = '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",'
  + 'START-DATE="2026-10-28T12:00:00.000Z",DURATION=30,X-TV-TWITCH-AD-POD-LENGTH="1",'
  + 'X-TV-TWITCH-AD-RADS-TOKEN="abc"';

function master(...urls) {
  const resolutions = ["1920x1080", "1280x720", "852x480"];
  let out = '#EXTM3U\n#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE="1.0"\n';
  urls.forEach((url, i) => {
    out += "#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=" + resolutions[i % resolutions.length]
      + ',CODECS="avc1.64002A,mp4a.40.2",VIDEO="chunked",FRAME-RATE=60.000\n' + url + "\n";
  });
  return out;
}

// A moment as Twitch writes it: no fraction on a whole second.
function instant(ms) {
  return new Date(ms).toISOString().replace(".000Z", "Z");
}

// A media playlist; kinds has one character per segment: 'l' live, 'a' ad.
function media(prefix, firstSequence, kinds, adTags) {
  let out = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n"
    + "#EXT-X-MEDIA-SEQUENCE:" + firstSequence + "\n"
    + "#EXT-X-TWITCH-ELAPSED-SECS:100.0\n";
  if (adTags) out += AD_DATERANGE + "\n";
  let previous = "l";
  for (let i = 0; i < kinds.length; i++) {
    const sequence = firstSequence + i;
    const kind = kinds[i];
    if (kind !== previous) out += "#EXT-X-DISCONTINUITY\n";
    previous = kind;
    out += "#EXT-X-PROGRAM-DATE-TIME:" + instant(time(sequence)) + "\n";
    if (kind === "a") {
      out += "#EXTINF:2.000,Amazon|123\nhttps://edge.example/ads/" + prefix + sequence + ".ts\n";
    } else {
      out += "#EXTINF:2.000,live\n" + segment(prefix, sequence) + "\n";
    }
  }
  out += "#EXT-X-TWITCH-PREFETCH:" + segment(prefix, firstSequence + kinds.length) + "\n";
  return out;
}

// The same playlist with fMP4 segments: an EXT-X-MAP init segment before the first segment.
function withInitSegment(playlist, prefix) {
  return playlist.replace("#EXT-X-TARGETDURATION:6\n", "#EXT-X-TARGETDURATION:6\n" + map(prefix) + "\n");
}

function map(prefix) {
  return '#EXT-X-MAP:URI="https://edge.example/' + prefix + '/init.mp4"';
}

function segment(prefix, sequence) {
  return "https://edge.example/" + prefix + "/" + sequence + ".ts";
}

function time(sequence) {
  return START + sequence * 2000;
}

module.exports = { START, AD_DATERANGE, master, media, withInitSegment, map, segment, time };
