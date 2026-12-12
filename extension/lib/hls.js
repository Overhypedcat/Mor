// Twitch's live playlists, as the ad blocker reads and rewrites them: the ad markers, a media playlist split into
// its segments, the list of qualities, and the stitcher that hands the player one continuous playlist while its
// segments come from Twitch's own playlist or an ad-free one. No browser APIs here.
"use strict";

const MorHls = (() => {
  const UNKNOWN_TIME = Number.NEGATIVE_INFINITY;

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

  // the ad markers Twitch places in its playlists

  const SIGNIFIERS = ["stitched-ad", "EXT-X-CUE-OUT", "twitch-stitched", 'CLASS="twitch-maf-ad"'];
  // (not twitch-trigger: every stream carries it from its start, ad or not)
  const AD_SEGMENT_URL_PATTERNS = ["/adsquared/"]; // always an ad
  // What Twitch serves for missing or still transcoding segments: ads during a stitched ad, but they also show
  // up when a stream hiccups or the streamer reconnects.
  const PLACEHOLDER_URL_PATTERNS = ["/_404/", "/processing"];
  // DATERANGE classes that aren't ads by themselves. Quartile markers can outlive the ad they belong to.
  const NON_AD_CLASSES = new Set(["twitch-session", "twitch-stream-source", "twitch-assignment",
    "twitch-ad-quartile", "twitch-trigger"]);
  const AD_WORDS = new Set(["ad", "ads", "advert", "stitched", "maf", "break", "midroll", "preroll", "sponsor",
    "cue", "scte35", "splice", "commercial", "quartile", "trigger"]);

  function hasAdTags(text) {
    return SIGNIFIERS.some((s) => text.includes(s));
  }

  // Markers of an ad stitched into the stream itself. Only then are segments without a "live" title ads; maf-ad
  // and trigger markers alone show up on streams without any ad playing.
  function hasStitchedAdTags(text) {
    return text.includes("stitched-ad") || text.includes("twitch-stitched") || text.includes("EXT-X-CUE-OUT");
  }

  function parseTime(value) {
    const at = Date.parse(value.trim());
    return Number.isNaN(at) ? UNKNOWN_TIME : at;
  }

  // Whether a stitched ad break is announced to start after the newest segment (its start newestMs): the prefetch
  // hints then point at the break's first ad segments, so they go. A break announced without a readable start, or
  // one that has begun, doesn't count: its ad segments, once there, say so themselves.
  function breakAhead(text, newestMs) {
    if (newestMs === UNKNOWN_TIME || !hasStitchedAdTags(text)) return false;
    for (const line of lines(text)) {
      if (!line.startsWith("#EXT-X-DATERANGE") || !hasStitchedAdTags(line)) continue;
      const start = /START-DATE="([^"]+)"/.exec(line);
      if (!start) continue;
      const at = parseTime(start[1]);
      if (at !== UNKNOWN_TIME && at > newestMs) return true;
    }
    return false;
  }

  // Twitch's trigger marker: every stream carries it, it isn't an ad.
  function isTriggerLine(line) {
    return line.includes('CLASS="twitch-trigger"') && !hasStitchedAdTags(line) && !line.includes("twitch-maf-ad");
  }

  // A tag line that tells the player an ad is playing. Dropped from rewritten playlists, so the player doesn't
  // show its own ad screen.
  function isAdTagLine(line) {
    if (!line.startsWith("#")) return false;
    return hasAdTags(line) || line.startsWith("#EXT-X-CUE-IN") || line.includes("X-TV-TWITCH-AD");
  }

  function isPrefetchTag(line) {
    return line.startsWith("#EXT-X-TWITCH-PREFETCH:") || line.startsWith("#EXT-X-PRELOAD-HINT:");
  }

  // Twitch's playlist as it is, without the lines that tell the player an ad is on, and without the prefetch hints
  // when dropPrefetch. Everything else (numbering, low latency hints, parts) stays exactly as Twitch sent it.
  function withoutAdTags(text, dropPrefetch) {
    let out = "";
    let changed = false;
    for (const line of lines(text)) {
      const adLine = isAdTagLine(line) && !isTriggerLine(line);
      if (adLine || (dropPrefetch && isPrefetchTag(line))) {
        changed = true;
        continue;
      }
      out += line + "\n";
    }
    return changed ? out : text;
  }

  function hasAdWord(name) {
    return name.toLowerCase().split(/[^a-z0-9]+/).some((word) => AD_WORDS.has(word));
  }

  // Tags and DATERANGE classes that look ad related. When a playlist has these but no known ad marker, Twitch has
  // most likely changed how ads are marked.
  function suspiciousMarkers(text) {
    const markers = new Set();
    for (const line of lines(text)) {
      // CUE-IN closes a known CUE-OUT and can stay in the window after the CUE-OUT has left it.
      if (!line.startsWith("#EXT") || line.startsWith("#EXT-X-CUE-IN")) continue;
      const colon = line.indexOf(":");
      const tag = colon >= 0 ? line.slice(0, colon) : line;
      if (hasAdWord(tag.slice(1))) markers.add(tag);
      let dateRangeClass = null;
      if (tag === "#EXT-X-DATERANGE") {
        const m = /CLASS="([^"]+)"/.exec(line);
        if (m) dateRangeClass = m[1];
      }
      if (dateRangeClass != null && NON_AD_CLASSES.has(dateRangeClass)) continue;
      if (dateRangeClass != null && hasAdWord(dateRangeClass)) markers.add(`CLASS="${dateRangeClass}"`);
      if (line.includes("X-TV-TWITCH-AD")) markers.add("X-TV-TWITCH-AD attribute");
    }
    return [...markers];
  }

  function isAdSegmentUrl(url) {
    return AD_SEGMENT_URL_PATTERNS.some((p) => url.includes(p));
  }

  function isPlaceholderUrl(url) {
    return PLACEHOLDER_URL_PATTERNS.some((p) => url.includes(p));
  }

  // a live media playlist: header, segments, trailing tags

  const SEGMENT_TAGS = ["#EXTINF", "#EXT-X-PROGRAM-DATE-TIME", "#EXT-X-DISCONTINUITY", "#EXT-X-DATERANGE",
    "#EXT-X-BYTERANGE", "#EXT-X-KEY", "#EXT-X-CUE", "#EXT-X-SCTE35", "#EXT-X-PART:", "#EXT-X-GAP", "#EXT-X-BITRATE"];
  const TRAILER_TAGS = ["#EXT-X-TWITCH-PREFETCH:", "#EXT-X-PRELOAD-HINT:", "#EXT-X-RENDITION-REPORT", "#EXT-X-ENDLIST"];

  function isSegmentTag(line) {
    return SEGMENT_TAGS.some((t) => line.startsWith(t));
  }

  function isTrailerTag(line) {
    return TRAILER_TAGS.some((t) => line.startsWith(t));
  }

  function resolveUriAttribute(line, baseUrl) {
    if (baseUrl == null) return line;
    const m = /URI="([^"]*)"/.exec(line);
    if (!m) return line;
    const at = m.index + 5;
    return line.slice(0, at) + resolve(baseUrl, m[1]) + line.slice(at + m[1].length);
  }

  function wholeNumber(value, fallback) {
    const text = value.trim();
    return /^-?\d+$/.test(text) ? Number(text) : fallback;
  }

  // tags: the tag lines that belong to the segment, in order, EXTINF included. map: the EXT-X-MAP line in effect.
  function makeSegment(tags, uri, map, sequence, liveTitlesInUse) {
    let live = false;
    let discontinuity = false;
    let programDateTime = UNKNOWN_TIME;
    for (const tag of tags) {
      if (tag.startsWith("#EXTINF")) {
        live = tag.includes(",live"); // Twitch titles content segments "live"; stitched ads carry an ad title
      } else if (tag.startsWith("#EXT-X-DISCONTINUITY") && !tag.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE")) {
        discontinuity = true;
      } else if (tag.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) {
        programDateTime = parseTime(tag.slice("#EXT-X-PROGRAM-DATE-TIME:".length));
      }
    }
    // The title, and the placeholder addresses Twitch also uses when a stream hiccups, are only trusted while a
    // stitched ad is announced: neither a format change at Twitch, an unrelated marker nor a reconnecting streamer
    // can turn ordinary segments into "ads".
    const ad = (liveTitlesInUse && (!live || isPlaceholderUrl(uri))) || isAdSegmentUrl(uri);
    return { tags, uri, map, sequence, live, discontinuity, programDateTime, ad };
  }

  // baseUrl: where the playlist came from; relative addresses are made whole against it, so the playlist can be
  // served from another address. Null keeps them as they are.
  function parseMedia(text, baseUrl = null) {
    const header = [];
    const segmentParts = [];
    const trailer = [];
    let pending = [];
    let mediaSequence = 0;
    let discontinuitySequence = 0;
    let inSegments = false;
    let map = null;
    for (const rawLine of lines(text)) {
      const line = rawLine.trim();
      if (line === "") continue;
      if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
        mediaSequence = wholeNumber(line.slice("#EXT-X-MEDIA-SEQUENCE:".length), 0);
      } else if (line.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE:")) {
        discontinuitySequence = wholeNumber(line.slice("#EXT-X-DISCONTINUITY-SEQUENCE:".length), 0);
      } else if (line.startsWith("#EXT-X-MAP")) {
        map = resolveUriAttribute(line, baseUrl); // in effect for every segment after it
      } else if (line.startsWith("#")) {
        if (isTrailerTag(line)) {
          trailer.push(line.startsWith("#EXT-X-TWITCH-PREFETCH:")
            ? "#EXT-X-TWITCH-PREFETCH:" + resolve(baseUrl, line.slice("#EXT-X-TWITCH-PREFETCH:".length))
            : resolveUriAttribute(line, baseUrl));
        } else if (inSegments || isSegmentTag(line)) {
          inSegments = true;
          pending.push(line);
        } else {
          header.push(line);
        }
      } else {
        segmentParts.push([pending, resolve(baseUrl, line), map]);
        pending = [];
        inSegments = true;
      }
    }
    // Tags left after the last address (a DATERANGE for the next segment) stay with the trailer.
    trailer.unshift(...pending);
    const stitched = hasStitchedAdTags(text); // a segment without a "live" title is only an ad while one is announced
    const segments = segmentParts.map(([tags, uri, m], i) => makeSegment(tags, uri, m, mediaSequence + i, stitched));
    return { header, segments, trailer, mediaSequence, discontinuitySequence, hasAdTags: hasAdTags(text),
      hasStitchedAdTags: stitched };
  }

  function hasAdSegments(playlist) {
    return playlist.segments.some((s) => s.ad);
  }

  function hasAds(playlist) {
    return playlist.hasAdTags || hasAdSegments(playlist);
  }

  // the playlist that lists one media playlist per quality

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

  // the stitcher

  const NATIVE = "native";
  const MAX_REMEMBERED_SEGMENTS = 600;
  // Polls in a row where a source had live segments but all were held back as already played. After this many the
  // time check is dropped: a source whose clock lags must not stall the stream for good.
  const MAX_EMPTY_POLLS = 3;
  // About a minute of polls; then Twitch's playlist takes over whatever is left in the window.
  const HAND_BACK_MAX_WAITS = 30;

  function addTo(pattern, text, offset, prefix) {
    if (offset === 0) return text;
    return text.replace(pattern, (whole, digits) => prefix + (Number(digits) + offset));
  }

  // A playlist's numbers moved by these offsets (its media and discontinuity sequence, rendition reports).
  function shifted(text, sequence, discontinuity) {
    let out = addTo(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/gm, text, sequence, "#EXT-X-MEDIA-SEQUENCE:");
    out = addTo(/LAST-MSN=(\d+)/g, out, sequence, "LAST-MSN=");
    if (/^#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/m.test(out)) {
      out = addTo(/^#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/gm, out, discontinuity, "#EXT-X-DISCONTINUITY-SEQUENCE:");
    } else if (discontinuity > 0) { // (none given: it's 0, and the player's has gone past that)
      const media = /^#EXT-X-MEDIA-SEQUENCE:(\d+)/m.exec(out);
      if (media) {
        const end = out.indexOf("\n", media.index + media[0].length);
        const at = end < 0 ? out.length : end + 1;
        out = out.slice(0, at) + "#EXT-X-DISCONTINUITY-SEQUENCE:" + discontinuity + "\n" + out.slice(at);
      }
    }
    return out;
  }

  // When the newest segment starts (epoch ms), or UNKNOWN_TIME.
  function newestTime(playlist) {
    for (let i = playlist.segments.length - 1; i >= 0; i--) {
      const at = playlist.segments[i].programDateTime;
      if (at !== UNKNOWN_TIME) return at;
    }
    return UNKNOWN_TIME;
  }

  // Serves one continuous media playlist to the player while the segments come from different sources (Twitch's
  // own playlist or an ad-free one) and ad segments are removed.
  //
  // Every segment keeps the number it was first served with, new segments get the next number, and a discontinuity
  // is marked where the source changes or ads were cut out. Segments of a new source that aren't newer than what
  // was already served are skipped, so a switch doesn't play anything twice. Until the first ad, Twitch's playlist
  // goes through untouched.
  // A tag's START-DATE written as SEGMENT_DATE is dated at the segment it is put before, once that is known: a
  // marker dated earlier than its segment fires while the player still plays what comes before it (an ad shown
  // uncovered for a segment), one dated later fires late.
  const SEGMENT_DATE = "@mor-segment-date@";
  function datedAt(tags, time) {
    if (!tags.includes(SEGMENT_DATE)) return tags;
    const iso = new Date(Number.isFinite(time) && time !== UNKNOWN_TIME ? time : Date.now()).toISOString();
    return tags.split(SEGMENT_DATE).join(iso);
  }
  class Stitcher {
    // numbering: Twitch's numbers to the player's, shared by every quality of a stream ({sequenceOffset,
    // discontinuityOffset}): a break cut on one quality moves them for all, so a switch of quality lands on the
    // same numbers for the same moment.
    constructor(numbering = { sequenceOffset: 0, discontinuityOffset: 0 }) {
      this.numbering = numbering;
      this.sequenceByUri = new Map();
      this.discontinuities = new Set();
      this.seenAdUris = new Set();
      this.extraTags = new Map(); // number -> tag lines put before that segment (process: firstTag, carried ad markers)
      this.pendingTags = []; // ...waiting for the next new segment
      this.lastNewestSequence = -1; // the newest segment number of the last playlist handed out
      this.carriedTags = new Set(); // ad marker lines already carried to a later segment (each goes once)
      this.rewriting = false;
      this.nextSequence = null;
      this.lastProgramDateTime = UNKNOWN_TIME;
      // a source let through from behind (it lags): the moment it has reached, by its own clock
      this.laggingSource = null;
      this.laggingClock = UNKNOWN_TIME;
      this.lastSource = null;
      this.pendingDiscontinuity = false;
      this.discontinuityBase = 0;
      this.discontinuityBaseSequence = 0;
      this.lastOutput = null;
      this.emptyPolls = 0;
      this.handBackWaits = 0;
      // Twitch's numbers to the player's: what a stitched stretch left them apart (0 until a break)
      this.sequenceOffset = 0;
      this.discontinuityOffset = 0;
    }

    // Whether the playlist has a segment this stitcher already served, which means the same stream.
    recognises(playlist) {
      return playlist.segments.some((s) => this.sequenceByUri.has(s.uri));
    }

    // Twitch's own playlist for the player, as Twitch sent it but for the ad markers (and the prefetch hints when
    // a break is announced ahead): no ad segments are in it, and no ad break is being blocked on this quality.
    // After a stitched stretch the player's numbering goes on where it was: Twitch's numbers are shifted by what
    // the stitching left them apart (never a jump, which the player would answer by playing segments again,
    // skipping them, or waiting). Its segments are remembered, so a break that comes later carries on from them.
    // keepAdTags: an ad in it is going to the player as Twitch sent it (no ad-free stream to be had).
    passThrough(playlist, text, keepAdTags = false) {
      if (!this.rewriting && (this.sequenceOffset !== this.numbering.sequenceOffset
          || this.discontinuityOffset !== this.numbering.discontinuityOffset)) {
        // Another quality's break moved the stream's numbers: this one follows them from here.
        this.sequenceOffset = this.numbering.sequenceOffset;
        this.discontinuityOffset = this.numbering.discontinuityOffset;
        this.sequenceByUri.clear();
        this.discontinuities.clear();
        this.nextSequence = null;
      }
      if (this.nextSequence === null) this.start(playlist);
      if (this.rewriting) {
        // Leaving a stitched stretch: the same segments keep the numbers the player knows them by.
        const first = playlist.segments.length === 0 ? undefined : this.sequenceByUri.get(playlist.segments[0].uri);
        this.sequenceOffset = first !== undefined ? first - playlist.segments[0].sequence
          : this.nextSequence - playlist.mediaSequence;
        this.discontinuityOffset = this.discontinuitySequenceAt(playlist.mediaSequence + this.sequenceOffset)
          - playlist.discontinuitySequence;
        this.rewriting = false;
        this.pendingTags = [];
        this.carriedTags.clear();
        this.laggingSource = null; // (a lagging source's clock is this break's)
        this.laggingClock = UNKNOWN_TIME;
        this.handBackWaits = 0;
        this.numbering.sequenceOffset = this.sequenceOffset;
        this.numbering.discontinuityOffset = this.discontinuityOffset;
      }
      this.remember(playlist);
      this.pendingDiscontinuity = false;
      this.emptyPolls = 0;
      if (this.sequenceByUri.size > 2 * MAX_REMEMBERED_SEGMENTS) {
        this.forgetOldSegments();
        this.dropDiscontinuitiesBefore(this.nextSequence - MAX_REMEMBERED_SEGMENTS);
      }
      let out = keepAdTags ? text : withoutAdTags(text, breakAhead(text, newestTime(playlist)));
      if (this.sequenceOffset !== 0 || this.discontinuityOffset !== 0) {
        out = shifted(out, this.sequenceOffset, this.discontinuityOffset);
      }
      this.lastOutput = out;
      return out;
    }

    // Whether Twitch's own playlist can take over from the stitched one now without the player seeing a number go
    // back or skip: its first segment is one the player has (at a known number), its segments follow on from it,
    // and every discontinuity the player was given from there on is one Twitch's playlist has too. Until then the
    // stitched playlist goes on. After HAND_BACK_MAX_WAITS polls it takes over all the same.
    readyToHandBack(playlist) {
      if (!this.rewriting) return true;
      if (++this.handBackWaits > HAND_BACK_MAX_WAITS || playlist.segments.length === 0) return true;
      const first = this.sequenceByUri.get(playlist.segments[0].uri);
      if (first === undefined) return false;
      const twitchsOwn = new Set();
      for (let i = 0; i < playlist.segments.length; i++) {
        const segment = playlist.segments[i];
        const number = this.sequenceByUri.get(segment.uri);
        if (number !== undefined && number !== first + i) return false; // (the player has them in another order)
        if (segment.discontinuity) twitchsOwn.add(first + i);
      }
      for (const at of this.discontinuities) {
        if (at >= first && !twitchsOwn.has(at)) return false; // one of ours (an ad cut, a backup) still in the window
      }
      return true;
    }

    // source: NATIVE for Twitch's own playlist, else a name for the ad-free one it came from.
    // keepAds: the ad's segments stay, their markers too (nothing ad-free to play in their place: Twitch's player
    // plays the ad and knows it does): Twitch's playlist as it is, or, mid-stitch, with the ad's segments numbered on
    // like the rest.
    // firstTag: a tag line put before the next new segment served (this poll's or, with none new, a later one's),
    // kept with it while it's served.
    // Takes back tags still waiting for a new segment that match (a "stream is back" marker meant for a copy's first
    // segment, when the ad goes to the player again instead).
    // -> how many were taken back.
    // An ad's own markers in text are not carried to a later segment: Mor announces that ad itself, dated at the
    // segment it is put on (theirs would be dated at the break's start, long played).
    forgetAdTags(text) {
      for (const line of lines(text)) if (isAdTagLine(line)) this.carriedTags.add(line);
    }

    dropPending(match) {
      const before = this.pendingTags.length;
      this.pendingTags = this.pendingTags.filter((tag) => !match(tag));
      return before - this.pendingTags.length;
    }

    process(playlist, text, source, keepAds = false, firstTag = null) {
      if (this.nextSequence === null) this.start(playlist);
      if (firstTag != null) this.pendingTags.push(firstTag);
      const adSegments = hasAdSegments(playlist);
      if (!this.rewriting && source === NATIVE && (!adSegments || keepAds)) {
        return this.passThrough(playlist, text, adSegments);
      }
      if (adSegments) this.handBackWaits = 0; // (a new break: the wait to hand back starts again)
      this.rewriting = true;
      let sourceChanged = this.lastSource !== null && this.lastSource !== source;
      let window = [];
      let windowSequences = [];
      let reachedLastSegment = false;
      let numbered = false; // a segment the player hasn't had got its number this poll
      const count = playlist.segments.length;
      for (let i = 0; i < count; i++) {
        const segment = playlist.segments[i];
        reachedLastSegment = false;
        if (segment.ad && !keepAds) {
          if (!this.seenAdUris.has(segment.uri)) {
            this.seenAdUris.add(segment.uri);
            this.pendingDiscontinuity = true;
          }
          continue;
        }
        let sequence = this.sequenceByUri.get(segment.uri);
        if (sequence === undefined) {
          // What this source has to be past: a lagging source let through goes by its own clock from then on;
          // every other source (Twitch's own after the break included) by the latest moment served.
          const seen = source === this.laggingSource ? this.laggingClock : this.lastProgramDateTime;
          const behind = segment.programDateTime !== UNKNOWN_TIME && seen !== UNKNOWN_TIME
            && segment.programDateTime <= seen;
          // After MAX_EMPTY_POLLS a lagging source gets its newest segment through, not its whole window
          // (played already, at other numbers).
          if (behind && (this.emptyPolls < MAX_EMPTY_POLLS || i < count - 1)) {
            // (an ad's markers on a segment left out go with the next one served: Twitch's player knows its ad by
            // them alone)
            if (keepAds) {
              for (const tag of segment.tags) {
                if (!isAdTagLine(tag) || this.carriedTags.has(tag)) continue;
                if (this.carriedTags.size >= MAX_REMEMBERED_SEGMENTS) this.carriedTags.clear();
                this.carriedTags.add(tag);
                this.pendingTags.push(tag);
              }
            }
            continue;
          }
          sequence = this.nextSequence++;
          numbered = true;
          this.sequenceByUri.set(segment.uri, sequence);
          if (this.pendingTags.length > 0) {
            this.extraTags.set(sequence, datedAt(this.pendingTags.join("\n"), segment.programDateTime));
            this.pendingTags = [];
          }
          // (let through from behind: a jump in the picture)
          if (segment.discontinuity || this.pendingDiscontinuity || sourceChanged || behind) {
            this.discontinuities.add(sequence);
          }
          this.pendingDiscontinuity = false;
          sourceChanged = false;
          this.lastSource = source;
          if (behind) {
            this.laggingSource = source;
            this.laggingClock = segment.programDateTime;
          } else if (segment.programDateTime !== UNKNOWN_TIME) {
            if (source === this.laggingSource) this.laggingClock = Math.max(this.laggingClock, segment.programDateTime);
            this.lastProgramDateTime = Math.max(this.lastProgramDateTime, segment.programDateTime);
          }
        }
        window.push(segment);
        windowSequences.push(sequence);
        reachedLastSegment = i === count - 1;
      }
      // Only the newest run of numbers that follow each other is kept.
      let start = windowSequences.length - 1;
      while (start > 0 && windowSequences[start - 1] === windowSequences[start] - 1) start--;
      if (start > 0) {
        window = window.slice(start);
        windowSequences = windowSequences.slice(start);
      }
      this.forgetOldSegments();
      // (only segments it already had, older than its newest: the last playlist again, never one that goes backwards)
      if (window.length > 0 && !numbered && this.lastOutput !== null
        && windowSequences[windowSequences.length - 1] < this.lastNewestSequence) return this.lastOutput;
      if (window.length === 0) {
        // Nothing new to play yet: the last playlist again, so the player keeps waiting. Only polls where live
        // content was held back by the time check count, not polls of nothing but ads.
        if (playlist.segments.some((s) => keepAds || !s.ad)) this.emptyPolls++;
        if (this.lastOutput !== null) return this.lastOutput;
        return this.render(playlist, window, windowSequences, false);
      }
      this.emptyPolls = 0;
      // Prefetch hints can point at upcoming ad segments, so they go while ad segments are in it or a break is
      // announced to start after its newest segment; otherwise they stay (without them the player only learns of
      // new segments from the next playlist, and one slow playlist empties its buffer: a stall).
      const keepPrefetch = !adSegments && reachedLastSegment && !breakAhead(text, newestTime(playlist));
      this.lastOutput = this.render(playlist, window, windowSequences, keepPrefetch, keepAds);
      this.lastNewestSequence = windowSequences[windowSequences.length - 1];
      return this.lastOutput;
    }

    // A quality's first playlist: numbered as the stream's other qualities are now.
    start(playlist) {
      if (!this.rewriting) {
        this.sequenceOffset = this.numbering.sequenceOffset;
        this.discontinuityOffset = this.numbering.discontinuityOffset;
      }
      this.nextSequence = playlist.mediaSequence + this.sequenceOffset;
      this.discontinuityBase = playlist.discontinuitySequence + this.discontinuityOffset;
      this.discontinuityBaseSequence = playlist.mediaSequence + this.sequenceOffset;
    }

    // Twitch's segments as the player knows them (Twitch's numbers, shifted after a stitched stretch).
    remember(playlist) {
      for (const segment of playlist.segments) {
        const number = segment.sequence + this.sequenceOffset;
        if (!this.sequenceByUri.has(segment.uri)) {
          this.sequenceByUri.set(segment.uri, number);
          if (segment.discontinuity) this.discontinuities.add(number);
        }
        this.nextSequence = Math.max(this.nextSequence, number + 1);
        if (segment.programDateTime !== UNKNOWN_TIME) {
          this.lastProgramDateTime = Math.max(this.lastProgramDateTime, segment.programDateTime);
        }
      }
      this.discontinuityBase = playlist.discontinuitySequence + this.discontinuityOffset;
      this.discontinuityBaseSequence = playlist.mediaSequence + this.sequenceOffset;
      this.lastSource = NATIVE;
    }

    dropDiscontinuitiesBefore(sequence) {
      for (const at of this.discontinuities) if (at < sequence) this.discontinuities.delete(at);
    }

    forgetOldSegments() {
      const oldest = this.nextSequence - MAX_REMEMBERED_SEGMENTS;
      for (const [uri, number] of this.sequenceByUri) if (number < oldest) this.sequenceByUri.delete(uri);
      for (const number of this.extraTags.keys()) if (number < oldest) this.extraTags.delete(number);
      if (oldest > this.discontinuityBaseSequence) {
        this.discontinuityBase = this.discontinuitySequenceAt(oldest);
        this.discontinuityBaseSequence = oldest;
        this.dropDiscontinuitiesBefore(oldest);
      }
      // Oldest first. Clearing them all would make the ads still in the window look new, and mark a
      // discontinuity (a glitch in the picture) where there is none.
      for (const uri of this.seenAdUris) {
        if (this.seenAdUris.size <= MAX_REMEMBERED_SEGMENTS) break;
        this.seenAdUris.delete(uri);
      }
    }

    discontinuitySequenceAt(firstSequence) {
      if (firstSequence <= this.discontinuityBaseSequence) return this.discontinuityBase;
      let between = 0;
      for (const at of this.discontinuities) if (at >= this.discontinuityBaseSequence && at < firstSequence) between++;
      return this.discontinuityBase + between;
    }

    // keepAdTags: the ad's markers stay with its segments (Twitch's player plays the ad).
    render(playlist, window, sequences, keepPrefetch, keepAdTags = false) {
      let out = "";
      for (const line of playlist.header) {
        if (isAdTagLine(line) && !keepAdTags) continue;
        out += line + "\n";
      }
      const firstSequence = sequences.length === 0 ? this.nextSequence : sequences[0];
      out += "#EXT-X-MEDIA-SEQUENCE:" + firstSequence + "\n";
      const discontinuitySequence = this.discontinuitySequenceAt(firstSequence);
      if (discontinuitySequence > 0) out += "#EXT-X-DISCONTINUITY-SEQUENCE:" + discontinuitySequence + "\n";
      let map = null;
      for (let i = 0; i < window.length; i++) {
        const segment = window[i];
        if (this.discontinuities.has(sequences[i])) out += "#EXT-X-DISCONTINUITY\n";
        if (this.extraTags.has(sequences[i])) out += this.extraTags.get(sequences[i]) + "\n";
        // The init segment comes before the first segment that uses it, and again when a switch to another
        // source brings a different one.
        if (segment.map != null && segment.map !== map) {
          map = segment.map;
          out += map + "\n";
        }
        for (const tag of segment.tags) {
          if (tag.startsWith("#EXT-X-DISCONTINUITY") || tag.startsWith("#EXT-X-PART:")) continue;
          if (isAdTagLine(tag) && !keepAdTags) continue;
          out += tag + "\n";
        }
        out += segment.uri + "\n";
      }
      for (const line of playlist.trailer) {
        if (isPrefetchTag(line) && !keepPrefetch) continue;
        if (!isTrailerTag(line)) continue;
        out += line + "\n";
      }
      return out;
    }
  }

  // Turns the newest segments of a live media playlist into a stitched ad, the way Twitch marks one: a stitched-ad
  // DATERANGE and an ad source DATERANGE dated at the first ad segment (Twitch's player takes the markers in date
  // order: one dated before the stream's own "live" source marker would be ended by it at once), and segments that
  // aren't titled "live". Only for trying the ad blocker out on a stream without ads.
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

  return { SEGMENT_DATE, datedAt, UNKNOWN_TIME, NATIVE, HAND_BACK_MAX_WAITS, MAX_REMEMBERED_SEGMENTS, lines, attributes, urlKey, resolve,
    hasAdTags, hasStitchedAdTags, breakAhead, isTriggerLine, isAdTagLine, isPrefetchTag, isTrailerTag, withoutAdTags,
    suspiciousMarkers, hasAdWord, isAdSegmentUrl, isPlaceholderUrl, parseTime, parseMedia, hasAdSegments, hasAds,
    parseMaster, variantByUrl, closestVariant, shifted, newestTime, Stitcher, fakeAd, FAKE_AD_ID };
})();

if (typeof module !== "undefined") module.exports = MorHls;
