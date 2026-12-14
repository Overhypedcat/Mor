// Twitch's live playlists, as the ad blocker reads them: their lines and tags, the list of qualities, and the quality
// of another feed that matches the player's. No browser APIs here.
"use strict";

const MorHls = (() => {
  // A playlist's lines: line breaks \n or \r\n, the empty lines at its end dropped.
  function lines(text) {
    const pieces = text.split("\n");
    // (a \r only goes with the \n after it: the last piece has none)
    const out = pieces.map((line, i) => (i < pieces.length - 1 && line.endsWith("\r") ? line.slice(0, -1) : line));
    while (out.length > 0 && out[out.length - 1] === "") out.pop();
    if (out.length === 0) return text === "" ? [""] : [];
    return out;
  }

  // An attribute list such as RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2".
  function attributes(line) {
    const colon = line.indexOf(":");
    const list = line.startsWith("#") && colon >= 0 ? line.slice(colon + 1) : line;
    const out = {};
    const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
    let m;
    while ((m = re.exec(list))) {
      let value = m[2];
      if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
      out[m[1]] = value;
    }
    return out;
  }

  // A playlist's address without its query string, which the player may build afresh.
  function urlKey(url) {
    if (url == null) return "";
    const trimmed = url.trim();
    const query = trimmed.indexOf("?");
    return query >= 0 ? trimmed.slice(0, query) : trimmed;
  }

  function resolve(baseUrl, uri) {
    if (baseUrl == null || uri.startsWith("http://") || uri.startsWith("https://")) return uri;
    try {
      return new URL(uri, baseUrl).toString();
    } catch (error) {
      return uri;
    }
  }

  // the list of qualities

  function area(variant) {
    const m = /^(\d+)x(\d+)$/.exec(variant.resolution || "");
    return m ? Number(m[1]) * Number(m[2]) : -1;
  }

  function equalFrameRate(a, b) {
    if (a == null || b == null) return a == null && b == null;
    const x = Number(a), y = Number(b);
    if (Number.isNaN(x) || Number.isNaN(y)) return a === b;
    return Math.round(x) === Math.round(y);
  }

  // -> [{url, resolution ('1920x1080', or null for sound only), frameRate, codecs}]
  function parseMaster(text) {
    const all = lines(text);
    const variants = [];
    for (let i = 0; i < all.length - 1; i++) {
      if (!all[i].startsWith("#EXT-X-STREAM-INF")) continue;
      const url = all[i + 1].trim();
      if (url === "" || url.startsWith("#")) continue;
      const a = attributes(all[i]);
      variants.push({ url, resolution: a.RESOLUTION == null ? null : a.RESOLUTION,
        frameRate: a["FRAME-RATE"] == null ? null : a["FRAME-RATE"], codecs: a.CODECS == null ? null : a.CODECS });
    }
    return variants;
  }

  function variantByUrl(variants, url) {
    const key = urlKey(url);
    return variants.find((v) => urlKey(v.url) === key) || null;
  }

  // The variant that best matches the quality the player is on: same size and frame rate, then same size, then
  // the closest count of pixels; at each, one in the player's own video codec first (an H.264 copy handed to a
  // player on HEVC, or the other way round, can make it stall).
  function closestVariant(variants, target) {
    if (target.resolution == null) return variants.find((v) => v.resolution == null) || null;
    const family = videoCodec(target.codecs);
    const better = (variant, held) => held == null
      || (family != null && videoCodec(variant.codecs) === family && videoCodec(held.codecs) !== family);
    let exact = null;
    let sameResolution = null;
    let closest = null;
    let closestDifference = Infinity;
    const targetArea = area(target);
    for (const variant of variants) {
      if (variant.resolution == null) continue;
      if (variant.resolution === target.resolution) {
        if (equalFrameRate(variant.frameRate, target.frameRate)) {
          if (better(variant, exact)) exact = variant;
        } else if (better(variant, sameResolution)) {
          sameResolution = variant;
        }
      }
      const difference = Math.abs(area(variant) - targetArea);
      if (difference < closestDifference || (difference === closestDifference && better(variant, closest))) {
        closestDifference = difference;
        closest = variant;
      }
    }
    return exact || sameResolution || closest;
  }

  // A variant's video codec family ("avc1", "hvc1", "av01"), from its CODECS, or null.
  function videoCodec(codecs) {
    if (!codecs) return null;
    for (const codec of codecs.split(",")) {
      const name = codec.trim().split(".")[0].toLowerCase();
      if (name === "avc1" || name === "avc3") return "avc1";
      if (name === "hvc1" || name === "hev1") return "hvc1";
      if (name === "av01") return "av01";
    }
    return null;
  }

  // Turns the newest segments of a live media playlist into a stitched ad, the way Twitch marks one: a stitched-ad
  // DATERANGE and an ad source DATERANGE dated at the first ad segment, and segments that aren't titled "live".
  // Only for trying the ad blocker out on a stream without ads.
  const FAKE_AD_ID = "stitched-ad-test";

  function fakeAd(text, count) {
    const all = lines(text);
    const live = all.filter((line) => line.startsWith("#EXTINF") && line.includes(",live")).length;
    if (live === 0 || count <= 0) return text;
    const firstConverted = live - Math.min(count, live);
    // the first ad segment's date: its PROGRAM-DATE-TIME, else now
    let date = null;
    let pending = null;
    let seen = 0;
    for (const line of all) {
      if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) pending = line.slice("#EXT-X-PROGRAM-DATE-TIME:".length).trim();
      if (line.startsWith("#EXTINF") && line.includes(",live")) {
        if (seen++ === firstConverted) { date = pending; break; }
        pending = null;
      }
    }
    const start = date && !Number.isNaN(Date.parse(date)) ? new Date(Date.parse(date)).toISOString() : new Date().toISOString();
    const markers = `#EXT-X-DATERANGE:ID="${FAKE_AD_ID}",CLASS="twitch-stitched-ad",START-DATE="${start}",DURATION=30,`
      + 'X-TV-TWITCH-AD-POD-LENGTH="1",X-TV-TWITCH-AD-POD-POSITION="0",X-TV-TWITCH-AD-POD-FILLED-DURATION="30",'
      + 'X-TV-TWITCH-AD-ROLL-TYPE="MIDROLL"\n'
      + `#EXT-X-DATERANGE:ID="source-test",CLASS="twitch-stream-source",START-DATE="${start}",END-ON-NEXT=YES,`
      + 'X-TV-TWITCH-STREAM-SOURCE="Amazon|test-ad"';
    let out = "";
    let markerAdded = false;
    seen = 0;
    for (let line of all) {
      const segmentTag = line.startsWith("#EXTINF") || line.startsWith("#EXT-X-PROGRAM-DATE-TIME");
      if (!markerAdded && segmentTag) {
        out += markers + "\n";
        markerAdded = true;
      }
      if (line.startsWith("#EXTINF") && line.includes(",live")) {
        if (seen++ >= firstConverted) line = line.replace(",live", ",Amazon|test-ad");
      }
      out += line + "\n";
    }
    return out;
  }

  return { lines, attributes, urlKey, resolve, parseMaster, variantByUrl, closestVariant, fakeAd, FAKE_AD_ID };
})();

if (typeof module !== "undefined") module.exports = MorHls;
