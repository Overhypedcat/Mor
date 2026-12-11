// Mor in a Twitch tab: tells the background which channel's live stream the page shows, shows the ad blocker's
// banner on the player, and, with the music filter on for that channel, sends the player's sound through the
// filter (audio/filter-worklet.js) on its way to the speakers, and with the Ear condom on, through its limiter
// (audio/guard-worklet.js) after that. Each stream (a new channel, a new player) is a fresh filter, as each stream starts with nothing
// learned. Off, the sound goes straight through as Twitch plays it.
"use strict";

(() => {
  const CHUNK = 512 * 1024; // bytes per piece of a song's copy (helper/mor_helper/session.py)
  const port = browser.runtime.connect({ name: "mor-tab" });
  const hevc = typeof MediaSource !== "undefined"
    && MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L153.B0"');

  let channel = null;
  let wanted = false; // the music filter is on for this channel
  const START_WAIT_MS = 3000; // how long the sound's start is waited for before it's said to be stuck
  const START_AGAIN_MS = 5000; // ...and how long until it's tried again by itself
  let context = null; // the AudioContext: one for the page, once it has run
  let ran = false; // the context has run (videos' sound is tied to it from then on)
  let couldnt = false; // a context couldn't start: the page's own never will, new ones are made in inner frames
  let frame = null; // the hidden inner frame the context was made in, if it wasn't the page's own
  let frameLost = false; // the page removed that frame after its context had run: only a reload helps
  let scope = null; // the window the context is of (the page's, or the frame's): its nodes are made there
  let tryAt = 0; // the sound couldn't start: not tried again before this time (a click tries at once)
  let startFailures = 0; // ...and how many times in a row it couldn't: each wait twice the last, up to 15 s
  const START_AGAIN_MAX_MS = 15000; // (and maybe at once when a speaker or headphones connect: devicechange below)
  let moduleReady = null;
  const sources = new WeakMap(); // video -> its MediaElementAudioSourceNode (one per element, ever)
  let video = null; // the player's video element the sound is taken from
  let node = null; // the filter's AudioWorkletNode, while on
  // the Ear condom (one setting for all of Twitch, in storage): {on, db (the limit)}, and its AudioWorkletNode
  const GUARD_DB = -6; // (measured: a stream's ordinary sound at Twitch's full volume peaks around -12 dB)
  let guard = { on: false, db: GUARD_DB };
  let guardNode = null;
  const watchers = new Set(); // the hub's graphs watching its levels (ports)
  let sid = null;
  let copy = null; // a song's copy on its way: {id, length, buffer, got, parts}
  let audioProblem = null;
  let stalled = false; // the video waits for data (tellPaused)
  let covered = false; // the ad cover is on (tellPaused)
  // as the background last said
  let filterState = { state: "listening", problem: null, step: null, retryAt: 0, stepUntil: 0, problemUntil: 0 };
  // the retry button: the song looked for afresh, or, with the sound not started, its start tried again at once
  const row = new PlayerRow.Row(() => {
    if (sid) tell({ type: "retry", sid });
    else startAgain();
  });

  let ads = null; // the ad blocker's banner, as the background last said: {banner, until}
  let banner = null; // made when there's first something to show
  let silenced = null; // the video whose sound Mor turned off for a covered ad: {video, byMor (it was on before)}
  // the covered ad as last told: {told (the message's), cover (the one counted to), video, endAt (the clock's moment
  // its count runs out, null when its end isn't given), byClock (a held stream: told.held), lead (how far its
  // picture was behind its newest video, the most measured), waited (how long the viewer kept it paused), looked
  // (the clock at the last look), shown (its cover on at the last look)}. The count goes
  // by the clock: Twitch's player can stand still on an ad for most of it.
  let covering = null;
  let labelWatch = null; // watching a covered player's container for Twitch's ad label: {container, observer}
  // A line in the ad blocker's log about the cover (once per change)
  let coverNoted = "";
  function noteCover(text) {
    if (text === coverNoted) return;
    coverNoted = text;
    if (text) browser.runtime.sendMessage({ type: "media-note", text }).catch(() => {});
  }
  // the player types (data-a-player-type) Twitch's ad label was seen on, on this page: from then on, on those, it
  // alone says an ad is on screen
  const twitchAdSeen = new Set();
  const playerType = (v) => { const p = v && v.closest("[data-a-player-type]"); return (p && p.getAttribute("data-a-player-type")) || ""; };
  // Twitch's player playing an ad in this player container: {left: the break's seconds left as it counts them, or
  // null when its label shows no count}, or null
  function twitchAd(container) {
    const count = container.querySelector('[data-a-target="video-ad-countdown"]');
    const label = container.querySelector('[data-a-target="video-ad-label"]');
    const left = count ? AdBanner.twitchLeft(count.textContent) : null;
    if (left != null) return { left };
    return label && String(label.textContent || "").trim() ? { left: null } : null;
  }
  let breakEnd = null; // storage debugBreakEnd, for trying out (see "restart-player")
  let pausePlayAfterCover = null; // the channel whose break ended while its ad was still covered
  let coverPausedByViewer = false; // the player paused while covered (a media key): not played again under it
  let shielded = null; // the covered player's container: nothing on it reaches the page (AdBanner.COVER_STOPS)
  const COVER_MARGIN_MS = 2000; // the cover stays this long past the end it counts to (the newest segment isn't
  // buffered yet when the time is counted)
  const COVER_STALE_MS = 15000; // a cover with no end given, not told again for this long, is dropped
  // a new count up to COVER_LONGER_MS later or COVER_EVEN_MS sooner than the running one leaves it running
  const COVER_EVEN_MS = 3000;
  const COVER_LONGER_MS = 1000;
  // a player still standing still on the ad when its time is up stays covered at most this long past its count
  const COVER_LATE_MS = 60000;
  // Twitch's ad count missing from its player this long or less is still the one shown
  const TWITCH_GAP_MS = 3000;
  // Twitch's count at 0:00 ends the cover unless Mor's own count has more than this left
  const TWITCH_END_SLACK_MS = 5000;
  const BUFFER_GAP_S = 0.1; // the picture this close before a buffered stretch plays on into it
  const LEAD_MAX_MS = 20000; // Twitch's live player keeps a few seconds ahead of its picture, a struggling one 14 s

  function tell(message) {
    try { port.postMessage(message); } catch (error) { /* the background is reloading: it asks again */ }
  }

  function setAudioProblem(text) {
    if (text === audioProblem) return;
    audioProblem = text;
    tell({ type: "audio", problem: text });
  }

  // the page

  function checkPage() {
    const now = Mor.pageChannel(location.href);
    if (now !== channel) {
      channel = now;
      stopFilter();
      tell({ type: "page", channel, hevc });
    }
  }

  // The stream's video: the biggest one showing (Twitch also has small previews that play on hover).
  function playerVideo() {
    let best = null, bestArea = 0;
    for (const v of document.querySelectorAll("video")) {
      const r = v.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea) { best = v; bestArea = area; }
    }
    return best;
  }

  // the sound's way

  // Firefox leaves resume() unanswered, for good, while the sound can't start: no click on the page yet, or no
  // speaker or headphone connected (Bluetooth ones not yet on). So it's waited for only so long, said, and tried
  // again (tick, every START_AGAIN_MS, at a click and at the retry button), with a new AudioContext while none
  // has ever run (no video's sound is tied to it yet).
  //
  // A page's AudioContexts of one rate share what plays them, and once that couldn't start it never does, for
  // any of them, however many are made later and even with sound back (measured, Firefox 159): only another
  // window's start then. So after the first that couldn't, each new one is made in a hidden inner frame of its
  // own, which is a window of its own, as a page loaded again would be.
  function dropContext() {
    try { context.close().catch(() => {}); } catch (error) { /* it never started: nothing to close */ }
    context = null;
    if (frame) frame.remove();
    frame = null;
    scope = null;
  }

  function makeContext() {
    scope = window;
    if (couldnt) {
      frame = document.createElement("iframe");
      frame.setAttribute("data-mor", "sound");
      frame.style.display = "none";
      document.documentElement.append(frame);
      scope = frame.contentWindow;
    }
    context = new scope.AudioContext({ sampleRate: 48000 });
    moduleReady = Promise.all(["audio/filter-worklet.js", "audio/guard-worklet.js"]
      .map((file) => context.audioWorklet.addModule(browser.runtime.getURL(file))));
  }

  async function ready() {
    if (context && !ran && context.state !== "running") dropContext();
    if (!context) makeContext();
    const mine = context;
    await moduleReady;
    if (mine.state !== "running") {
      let resumed;
      try { resumed = mine.resume().catch(() => {}); } catch (error) { /* told below */ }
      await Promise.race([resumed, new Promise((resolve) => setTimeout(resolve, START_WAIT_MS))]);
    }
    if (mine.state !== "running") {
      couldnt = true;
      const clicked = typeof navigator !== "undefined" && navigator.userActivation
        && navigator.userActivation.hasBeenActive;
      setAudioProblem(clicked
        ? "No sound output | Firefox couldn't start Mor's sound: is a speaker or headphone connected? Mor tries "
          + "again by itself"
        : "Click the stream | Firefox lets Mor hear the stream only after a click on the page");
      return false;
    }
    ran = true;
    setAudioProblem(null);
    return true;
  }

  function sourceOf(v) {
    if (!sources.has(v)) sources.set(v, context.createMediaElementSource(v));
    return sources.get(v);
  }

  // The video's sound through the filter and the Ear condom, as they're on, to the speakers.
  function wire() {
    const source = sourceOf(video);
    source.disconnect();
    const outlet = guardNode || context.destination;
    if (node) {
      node.disconnect();
      source.connect(node).connect(outlet);
    } else {
      source.connect(outlet);
    }
    if (guardNode) {
      guardNode.disconnect();
      guardNode.connect(context.destination);
    }
  }

  // A video Mor no longer takes the sound of: straight through, as Twitch plays it.
  function release(v) {
    const source = v && context && sources.get(v);
    if (source) {
      source.disconnect();
      source.connect(context.destination);
    }
  }

  // The sound taken from this video from now on (the same, a new one, or none: null).
  function takeFrom(v) {
    if (v !== video) release(video);
    video = v;
    if (v) wire();
  }

  function startFilter(v) {
    if (!wanted || channel === null || v !== playerVideo()) return; // changed while getting ready
    stopFilter();
    sid = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    node = new scope.AudioWorkletNode(context, "mor-filter", { numberOfInputs: 1, numberOfOutputs: 1,
      outputChannelCount: [2] });
    const mine = sid;
    node.port.onmessage = (event) => fromWorklet(mine, event.data);
    stalled = false;
    takeFrom(v);
    tellPaused();
    tell({ type: "filter-start", sid });
  }

  // The same channel's stream in another video element (an ad blocker swapping or reloading the player): the
  // filter carries on with it, the song it's taking out and what it learned of the streamer's sound included. It
  // finds the song's new place in the copy it has; Shazam is only asked when the song isn't anywhere in it. (The Ear
  // condom moves with it.)
  function moveTo(v) {
    takeFrom(v);
    stalled = false;
    tellPaused();
  }

  function stopFilter() {
    if (sid) tell({ type: "filter-stop", sid });
    sid = null;
    copy = null;
    if (node) {
      node.port.onmessage = null;
      node.port.postMessage({ type: "stop" });
      node.disconnect();
      node = null;
    }
    if (video && context) takeFrom(guardNode ? video : null);
    else video = null;
  }

  // The video the Ear condom alone takes the sound of: the stream being watched in one of Twitch's own players
  // (the main one, the small one in the corner of another page, the popout, the mobile site's), never a bigger
  // preview or the front page's carousel; while none plays, the one it has.
  const GUARD_PLAYERS = /^(site|popout|mobile|embed)/;
  function guardVideo() {
    const videos = pageVideos();
    const pick = videos.filter((v) => v.playing && GUARD_PLAYERS.test(v.type || ""))
      .reduce((best, v) => (!best || v.area > best.area ? v : best), null);
    if (pick) return pick.video;
    return video && videos.some((v) => v.video === video) ? video : null;
  }

  // Whether a video's sound can be taken without it going silent: Firefox gives an AudioContext only silence for a
  // video played straight from another site (Twitch's clips may be), and that video stays silent until the page is
  // loaded again. Streams and videos play from the page's own MediaSource (blob:).
  function capturable(v) {
    const src = v.currentSrc || "";
    if (!src || src.startsWith("blob:") || v.crossOrigin) return true;
    try {
      return new URL(src, location.href).origin === new URL(location.href).origin;
    } catch (error) {
      return false;
    }
  }

  // What keeps the Ear condom from working in this tab, or null; and what else the hub's card should say of it
  // (a note: "Starting", "Stream muted"), or null.
  let guardProblem = null;
  let guardNote = null;
  function setGuardProblem(text) {
    if (text === guardProblem) return;
    guardProblem = text;
    tell({ type: "guard", problem: guardProblem, note: guardNote });
  }
  function setGuardNote(text) {
    if (text === guardNote) return;
    guardNote = text;
    tell({ type: "guard", problem: guardProblem, note: guardNote });
  }

  function startGuard(v) {
    // (changed while getting ready: chosen as tick chooses it)
    if (!guard.on || v !== (wanted && channel !== null ? playerVideo() : guardVideo())) return;
    const options = { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
      processorOptions: { limitDb: guard.db } };
    // (made in the page's window: an object of the content script's can't be cloned into it as it is)
    guardNode = new scope.AudioWorkletNode(context, "mor-guard",
      typeof cloneInto === "function" ? cloneInto(options, scope) : options);
    const mine = guardNode;
    guardNode.port.onmessage = (event) => {
      if (mine !== guardNode || event.data.type !== "level") return;
      for (const watcher of watchers) {
        try { watcher.postMessage(event.data); } catch (error) { watchers.delete(watcher); } // (the hub closed)
      }
      if (!watchers.size) guardNode.port.postMessage({ type: "watch", on: false });
    };
    guardNode.port.postMessage({ type: "watch", on: watchers.size > 0 });
    takeFrom(v);
  }

  function stopGuard() {
    if (!guardNode) return;
    guardNode.port.onmessage = null;
    guardNode.port.postMessage({ type: "stop" });
    guardNode.disconnect();
    guardNode = null;
    if (video && context) takeFrom(node ? video : null);
  }

  // the Ear condom's setting, as stored (the hub sets it), and the hub's graph watching it
  function setGuard(stored) {
    const db = typeof stored.guardDb === "number" ? stored.guardDb : guard.db;
    guard = { on: stored.guardOn === undefined ? guard.on : Boolean(stored.guardOn), db };
    if (guardNode) guardNode.port.postMessage({ type: "limit", db });
    tick();
  }
  browser.storage.local.get(["guardOn", "guardDb"]).then(setGuard, () => {});
  // what an ad break's end does to Twitch's player, for trying out (storage debugBreakEnd: "restart", "none";
  // anything else: pause/play)
  browser.storage.local.get("debugBreakEnd").then((stored) => { breakEnd = stored.debugBreakEnd || null; }, () => {});
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.debugBreakEnd) breakEnd = changes.debugBreakEnd.newValue || null;
  });
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !(changes.guardOn || changes.guardDb)) return;
    setGuard({ guardOn: changes.guardOn ? changes.guardOn.newValue : undefined,
      guardDb: changes.guardDb ? changes.guardDb.newValue : undefined });
  });
  browser.runtime.onConnect.addListener((watcher) => {
    if (watcher.name !== "mor-levels") return;
    watchers.add(watcher);
    if (guardNode) guardNode.port.postMessage({ type: "watch", on: true });
    watcher.onDisconnect.addListener(() => {
      watchers.delete(watcher);
      if (guardNode) guardNode.port.postMessage({ type: "watch", on: watchers.size > 0 });
    });
  });

  function fromWorklet(mine, message) {
    if (mine !== sid) return;
    if (message.type === "heard") tell({ type: "heard", sid, samples: message.samples });
    else if (message.type === "broken") tell({ type: "broken", sid, text: message.text });
    else if (message.type === "removal") {
      tell({ type: "removal", sid, removed: message.removed, clear: message.clear, rate: message.rate, gap: message.gap,
        ears: message.ears, fresh: message.fresh, volumes: message.volumes });
    }
    else if (message.type === "broken-copy") {
      tell({ type: "broken", sid, text: "Copy incomplete | The song's copy didn't arrive whole, the filter waits "
        + "for the next" });
    }
  }

  // the helper's news, through the background

  function onCopyPart(message) {
    if (!copy || copy.id !== message.copy || message.part === 0) {
      copy = { id: message.copy, length: message.length, buffer: new ArrayBuffer(message.length * 4), got: 0,
        parts: message.parts };
    }
    const bytes = Mor.fromBase64(message.data);
    new Uint8Array(copy.buffer).set(bytes, message.part * CHUNK);
    copy.got += 1;
    if (copy.got === copy.parts && node) {
      const { buffer, length } = copy;
      node.port.postMessage({ type: "copy", copy: copy.id, left: new Int16Array(buffer, 0, length),
        right: new Int16Array(buffer, length * 2, length) }, [buffer]);
      copy = { ...copy, buffer: null };
    }
  }

  port.onMessage.addListener((message) => {
    if (message.type === "filter") {
      wanted = message.on;
      if (!wanted) stopFilter();
      else if (message.restart) stopFilter();
      tick();
    } else if (message.type === "start-again") { // the hub's retry button, with the sound not started
      startAgain();
    } else if (message.type === "state") {
      filterState = message.filter;
    } else if (message.type === "ads") {
      ads = message;
      showBanner();
    } else if (message.type === "copy" && message.sid === sid) {
      onCopyPart(message);
    } else if (message.type === "playing" && message.sid === sid && node) {
      node.port.postMessage({ type: "playing", seq: message.seq, playing: message.playing });
    } else if (message.type === "snapshot") { // for a report: how the page is now
      tell({ type: "snapshot", id: message.id, data: snapshot() });
    } else if (message.type === "restart-player") { // an ad break's end: Twitch's player's sound back in step
      const page = window.wrappedJSObject || window;
      const video = watchedVideo();
      const own = video && (video.wrappedJSObject || video);
      // Paused and played at once, in the same session: its sound output starts anew with the picture. Started
      // again instead (setSrc), it would be a new session, which Twitch gives an ad at once (user, 2026-12-09: an
      // extra break after every break). (For trying out: storage debugBreakEnd "restart" or "none".)
      const restarting = breakEnd === "restart";
      // (an ad still covered, its sound off: paused and played once the cover is off, so Twitch's player can't
      // put its own sound back on under the cover; answered then)
      if (!restarting && breakEnd !== "none" && shielded) {
        pausePlayAfterCover = channel;
        return;
      }
      const done = breakEnd === "none" ? { ok: true, how: "nothing (debugBreakEnd)" }
        : restarting ? MorPlayerRestart.restart(own, page, typeof cloneInto === "function" ? cloneInto : undefined)
          : MorPlayerRestart.pausePlay(own, page);
      // (started again, live past the ad: its cover goes now; otherwise its count runs on to the ad's end)
      if (done.ok && restarting) {
        covering = null;
        showBanner();
      }
      tell({ type: "player-restart", ok: done.ok, why: done.why || null, how: done.how || null });
    }
  });

  function snapshot() {
    let media = null;
    try {
      media = typeof MorMediaWatch !== "undefined" && MorMediaWatch.snapshot ? MorMediaWatch.snapshot() : null;
    } catch (error) {
      media = { error: error.message };
    }
    return {
      url: location.href, channel, filterWanted: wanted, sid, audioProblem, filterState, ads,
      guard: { ...guard, running: Boolean(guardNode), watchers: watchers.size },
      sound: { context: context ? context.state : null, rate: context ? context.sampleRate : null, ran, couldnt,
        inFrame: Boolean(frame), frameLost, filterNode: Boolean(node),
        copy: copy ? { id: copy.id, got: copy.got, parts: copy.parts } : null,
        video: video ? { readyState: video.readyState, paused: video.paused, muted: video.muted, volume: video.volume,
          currentTime: video.currentTime } : null },
      media,
    };
  }

  // The sound's start tried again now (a click on the page, the retry button), not at its next time.
  function startAgain() {
    // (asked for within the click itself, which is what Firefox wants: a start being waited for goes on from it)
    if (context && !ran) {
      try { context.resume().catch(() => {}); } catch (error) { /* said by the next try */ }
    }
    tryAt = 0;
    tick();
  }

  // Twitch is a single page: the channel and the player change without the page loading again
  let starting = false;
  async function tick() {
    checkPage();
    if (ran && frame && !frame.isConnected && !frameLost) {
      // (nothing can be done from here: the videos' sound is tied to the context of the frame that's gone)
      frameLost = true;
      setAudioProblem("Reload the page | The page removed what Mor plays the stream's sound through: load the "
        + "page again to hear the stream and filter it");
      // (the nodes are of the frame that's gone: undoing them may throw, which mustn't keep the above from being said)
      try { stopFilter(); } catch (error) { sid = null; node = null; video = null; }
      try { stopGuard(); } catch (error) { guardNode = null; video = null; }
    }
    if (frameLost) return;
    const filtering = wanted && channel !== null;
    if (!filtering && sid) stopFilter();
    if (!guard.on && guardNode) stopGuard();
    if (!guard.on) {
      setGuardProblem(null);
      setGuardNote(null);
    }
    if (!filtering && !guard.on) {
      if (audioProblem && !sid) setAudioProblem(null); // (nothing waits for the sound to start any more)
      tryAt = 0; // (switched on again later: tried at once)
      startFailures = 0;
      return;
    }
    // (with the filter on, its channel page's player, as ever; the Ear condom alone follows the watched stream)
    const v = filtering ? playerVideo() : guardVideo();
    if (!v) return;
    if (!filtering && !capturable(v)) {
      if (guardNode) stopGuard();
      setGuardProblem("Not on this video | Firefox doesn't let Mor hear a video played straight from another site, "
        + "as this one is: its sound isn't turned down");
      return;
    }
    if (guard.on) setGuardProblem(null);
    // (said in the hub, not a problem: why its graph stands at the bottom)
    const mutedByViewer = v.muted || v.volume === 0;
    setGuardNote(guard.on && mutedByViewer && !(silenced && silenced.video === v) ? "Stream muted" : null);
    if (video && v !== video && (sid || guardNode)) moveTo(v);
    const needFilter = filtering && !sid;
    const needGuard = guard.on && !guardNode;
    if (!needFilter && !needGuard) return;
    if (starting || Date.now() < tryAt) return;
    starting = true;
    if (needGuard && !audioProblem) setGuardNote("Starting");
    try {
      if (!(await ready())) {
        startFailures += 1;
        tryAt = Date.now() + Math.min(START_AGAIN_MS * 2 ** (startFailures - 1), START_AGAIN_MAX_MS);
        return;
      }
      startFailures = 0;
      // (asked again: either may have been switched off during the wait)
      if (needFilter && wanted && channel !== null && !sid) startFilter(v);
      if (needGuard && guard.on && !guardNode) startGuard(v);
      if (guardNote === "Starting") setGuardNote(null);
    } catch (error) {
      setAudioProblem(`No stream sound | Mor couldn't reach the stream's sound: ${error.message}`);
      startFailures += 1;
      tryAt = Date.now() + Math.min(START_AGAIN_MS * 2 ** (startFailures - 1), START_AGAIN_MAX_MS);
    } finally {
      starting = false;
      if (guardNote === "Starting" && !guardNode) setGuardNote(null); // (what kept it from starting is said)
    }
  }

  // The filter rests (takes nothing in, so the helper hears nothing) while the stream doesn't play: paused, stalled
  // waiting for video (an ad held back, a player restart, buffering), or under the ad cover: silence or an ad heard
  // there would cost Shazam requests and put the song's place off by the time it lasted.
  function tellPaused() {
    if (node && video) node.port.postMessage({ type: "paused", paused: video.paused || stalled || covered });
  }
  // (a pause while the cover is on, of a player that was playing, comes from outside the page, a media key: the
  // viewer's, kept until they play again; Twitch's own pauses come when its player stands still on the ad (readyState
  // 2, seen in real breaks) or reloads it (no picture left), and aren't theirs)
  for (const kind of ["pause", "play", "playing"]) {
    document.addEventListener(kind, (event) => {
      const target = event.target;
      if (!shielded || !(target instanceof HTMLVideoElement)
        || (target.closest(".video-player__container") || target.parentElement) !== shielded) return;
      coverPausedByViewer = kind === "pause" && target.paused && target.readyState >= 3;
    }, true);
  }
  for (const kind of ["pause", "play", "playing", "waiting", "emptied"]) {
    document.addEventListener(kind, (event) => {
      if (event.target !== video) return;
      if (kind === "waiting" || kind === "emptied") stalled = true;
      else if (kind === "playing") stalled = false;
      tellPaused();
    }, true);
  }
  // A stream Twitch's player left paused when it loaded is played (MorAutoplay): tried for its first seconds only,
  // never once the viewer paused it (a pause right after their click on the player or a key not typed in a field).
  const starter = new MorAutoplay.Starter();
  // (a video already there when Mor starts counts only if it never played: Mor installed or updated while a stream
  // the viewer paused is open leaves it paused)
  for (const found of document.querySelectorAll("video")) {
    if (!found.played || found.played.length === 0) starter.loaded(found, Date.now(), Mor.pageChannel(location.href));
  }
  document.addEventListener("loadstart", (event) => {
    if (event.target instanceof HTMLVideoElement) starter.loaded(event.target, Date.now(), Mor.pageChannel(location.href));
  }, true);
  document.addEventListener("pause", (event) => {
    if (event.target instanceof HTMLVideoElement) starter.paused(event.target, Date.now());
  }, true);
  document.addEventListener("pointerdown", (event) => {
    const target = event.target;
    if (event.isTrusted && target && typeof target.closest === "function" && target.closest("[data-a-player-type]")) {
      starter.input(Date.now());
    }
  }, true);
  document.addEventListener("keydown", (event) => {
    if (event.isTrusted && !AdBanner.typing(event.target)) starter.input(Date.now());
  }, true);
  function playerNote(text) {
    browser.runtime.sendMessage({ type: "media-note", text }).catch(() => {});
  }
  function autoplay() {
    if (channel === null) return; // (a channel's stream only: not a video, a clip or the front page)
    const v = watchedVideo();
    const player = v && v.closest("[data-a-player-type]");
    if (!player || player.getAttribute("data-a-player-type") !== "site") return;
    const what = starter.next(v, Date.now(), document.visibilityState === "visible");
    const tries = starter.tries(v);
    if (what === "play") {
      const done = MorPlayerRestart.play(v.wrappedJSObject || v, window.wrappedJSObject || window);
      // (Twitch's player not found, or told twice already: the video itself, whose answer says why it won't)
      if (!done.ok || tries > 2) {
        v.play().catch((error) => playerNote(`Playing the stream left paused was refused: ${error && error.name}: `
          + `${error && error.message}`));
      }
      playerNote(`Stream left paused at its start: played by Mor (${done.ok ? done.how : `the video itself; ${done.why}`}), `
        + `try ${tries}`);
    } else if (what === "gave-up") {
      playerNote(`Stream still paused after ${tries} tries to play it: left for the viewer's play button (Firefox may `
        + "block sound playing by itself on twitch.tv: the address bar's site permissions allow it)");
    }
  }
  for (const kind of ["loadeddata", "canplay"]) { // (at once, not on the next tick)
    document.addEventListener(kind, (event) => { if (event.target instanceof HTMLVideoElement) autoplay(); }, true);
  }

  // a click is what lets the page play sound: the filter can start then, if it was waiting for one
  for (const kind of ["pointerdown", "keydown"]) {
    document.addEventListener(kind, () => { if (audioProblem) startAgain(); }, true);
  }
  // a speaker or headphones connecting (Bluetooth earbuds) may be told here, and the sound's start tried again at
  // once (Firefox may not tell it without a microphone permission: the tries every few seconds find it then)
  try {
    navigator.mediaDevices.addEventListener("devicechange", () => { if (audioProblem) startAgain(); });
  } catch (error) { /* no device events here: the tries every few seconds still find it */ }

  // the music filter's row in Twitch's player controls, on a channel's live stream
  function showRow() {
    // (with only the Ear condom on, the row shows only to say what keeps the sound from starting)
    const guardSays = guard.on && Boolean(audioProblem);
    const v = channel ? playerVideo() : guardSays ? guardVideo() : null;
    const container = v && v.closest(".video-player__container");
    const controls = container && container.querySelector(".player-controls");
    const group = controls && controls.querySelector(".player-controls__right-control-group");
    if (!group) {
      row.remove();
      return;
    }
    row.place(group);
    // (the retry button works with the filter started, and on a sound that couldn't start)
    row.update({ on: (wanted && channel !== null) || guardSays, filter: filterState, audio: audioProblem, running: Boolean(sid || (audioProblem && !frameLost)) });
  }

  // the ad blocker's banner, at the top left of the player it's blocking an ad in
  // The video of the stream being watched (Mor.streamVideo), or null.
  function watchedVideo() {
    return Mor.streamVideo(pageVideos());
  }

  // The page's videos as Mor.streamVideo and guardVideo weigh them: [{video, area, playing, type}].
  function pageVideos() {
    return [...document.querySelectorAll("video")].map((video) => {
      const r = video.getBoundingClientRect();
      const player = video.closest("[data-a-player-type]");
      return { video, area: r.width * r.height, playing: !video.paused && video.readyState >= 2,
        type: player ? player.getAttribute("data-a-player-type") : null };
    });
  }

  // and its cover over an ad that no copy could replace: black, the time left in the middle, the ad's sound off
  function showBanner() {
    const now = Date.now();
    const text = AdBanner.textAt(ads, now);
    const told = ads ? ads.cover : null;
    if (!text && !told && !covering && !banner && !silenced) return;
    if (!banner) banner = new AdBanner.Banner();
    const v = text || told || covering ? watchedVideo() : null;
    const container = v && (v.closest(".video-player__container") || v.parentElement);
    // (the count goes by the clock: the ad's end on screen is a moment, the playlist's end of the ad plus the video
    // the player has ahead of its picture; each time it's told, a new moment more than a second later or a few
    // seconds sooner is news, anything closer is the playlist's own unevenness. Told off, the count it has runs
    // out by itself; a cover with no end given goes at once)
    if (told && v && (!covering || covering.told !== told || covering.video !== v)) {
      const byClock = Boolean(told.held);
      // (the same ad's count: also after its cover went, while what's told is past its end: the background tells it
      // a while longer; only an ad ahead again is a new one)
      const same = covering && covering.video === v && covering.byClock === byClock
        && covering.cover.channel === told.channel
        && (covering.shown !== false || told.endsInMs == null || told.endsInMs <= 0);
      // (how far the picture is behind its newest video: measured while the player plays, the most seen for the
      // ad, as its buffer rises and falls a segment with each one fetched; while it stands still on the ad its
      // buffer says nothing about where its picture is)
      const standing = v.paused || v.readyState < 3;
      const lead = byClock ? 0 : !same ? leadMs(v) : standing ? covering.lead : Math.max(covering.lead, leadMs(v));
      // (from when the background measured it: it tells the same again when other news of the tab comes; and later
      // by as long as the viewer kept it paused)
      const waited = same ? covering.waited : 0;
      const endAt = told.endsInMs == null ? null : told.at + told.endsInMs + lead + waited;
      const running = same && covering.endAt != null && endAt != null;
      // (past its end after the cover went, nothing told brings it back)
      const keep = running && (covering.shown === false && told.endsInMs <= 0
        || endAt - covering.endAt < COVER_LONGER_MS && covering.endAt - endAt < COVER_EVEN_MS);
      covering = keep ? { ...covering, told, lead }
        : { told, cover: told, video: v, endAt, byClock, lead, waited, twitchSeen: same ? covering.twitchSeen : null };
    } else if (!told && covering && (covering.endAt == null || covering.byClock)) {
      covering = null; // (a held stream told off plays again: its cover goes at once)
    }
    let time = null;
    // (only on the channel it's for: not on a video, a clip or another channel Twitch's page moved on to)
    if (covering && v && covering.video === v && covering.cover.channel === channel) {
      // (paused by the viewer, the ad waits with them: its count stands, while it stays paused or the ad is told)
      if (coverPausedByViewer && (told || v.paused) && covering.endAt != null && covering.looked != null) {
        covering.waited += now - covering.looked;
        covering.endAt += now - covering.looked;
      }
      covering.looked = now;
      const left = covering.endAt == null ? null : covering.endAt - now;
      // (a held stream is covered as long as it's told held, past its count too: it plays again only then; a
      // playing ad's time up while Twitch's player still stands still on it, as long as it's told: it shows the
      // stream again when it plays, from near the live edge, as seen after such stalls)
      const late = !covering.byClock && Boolean(told) && left != null && now - covering.endAt < COVER_LATE_MS
        && (v.paused || v.readyState < 3) && !coverPausedByViewer;
      const on = left == null ? now - covering.cover.at < COVER_STALE_MS
        : left > -COVER_MARGIN_MS || (covering.byClock && Boolean(told)) || late;
      // (Twitch's own ad label under the cover: its player playing an ad, with Twitch's count of the break, its
      // length less what its video has played; its label gone a moment, between its ads or as its player redraws,
      // still counts, its last count counted down by the clock)
      const found = !covering.byClock && container ? twitchAd(container) : null;
      // (at 0:00 its break is over, unless Mor's own count has a good while left: then it's one ad's end, the
      // break's next to come)
      // (a count seen going down before: its 0:00 is the break's end)
      const counted = covering.twitchSeen && covering.twitchSeen.left > 0;
      const shown = found && found.left === 0 && (counted || !(left != null && left > TWITCH_END_SLACK_MS)) ? null : found;
      if (shown) {
        twitchAdSeen.add(playerType(v));
        covering.twitchSeen = { left: shown.left, at: now };
      }
      const heldLeft = covering.twitchSeen && covering.twitchSeen.left != null
        ? covering.twitchSeen.left - (now - covering.twitchSeen.at) / 1000 : null;
      const playing = Boolean(shown) || Boolean(covering.twitchSeen) && now - covering.twitchSeen.at < TWITCH_GAP_MS
        && (heldLeft == null || heldLeft > 0);
      const twitch = shown ? shown.left : playing ? heldLeft : null; // (0: none, Mor's own count shows)
      if (covering.byClock) {
        if (on) time = AdBanner.coverText(left, true);
      } else if (twitchAdSeen.has(playerType(v))) {
        // (Twitch's label seen on this page: covered only while its player plays an ad; an ad in the playlist its
        // player skips or hasn't reached isn't covered)
        // (a minute past Mor's own count at most, the ad told or not: a player standing still on the ad keeps its
        // label up after the playlist has moved on; a label left standing over the stream goes then)
        const bounded = covering.endAt != null ? now - covering.endAt < COVER_LATE_MS : Boolean(told);
        if (playing && bounded) time = AdBanner.coverText(twitch != null && twitch > 0 ? twitch * 1000 : left != null && left > 0 ? left : null);
      } else if (on) {
        // (its label not seen yet on this page: covered by the playlist's word, as before)
        time = AdBanner.coverText(left, late && left <= -COVER_MARGIN_MS);
      }
    }
    if (time == null && covering && (!told || covering.video !== v)) covering = null;
    if (covering) covering.shown = time != null;
    // (an ad told but not shown: Twitch's label is watched for, so the cover comes the moment its player plays it)
    const watchFor = covering && told && time == null && twitchAdSeen.has(playerType(v)) && container ? container : null;
    if ((labelWatch && labelWatch.container) !== watchFor) {
      if (labelWatch) labelWatch.observer.disconnect();
      labelWatch = null;
      if (watchFor) {
        const observer = new MutationObserver(() => { if (twitchAd(watchFor)) showBanner(); });
        observer.observe(watchFor, { childList: true, subtree: true, characterData: true });
        labelWatch = { container: watchFor, observer };
      }
    }
    if (covering && told && !covering.byClock) {
      noteCover(time != null ? "Ad on Twitch's player: covered"
          : twitchAdSeen.has(playerType(v)) ? "Ad in the playlist, Twitch's player not playing it: not covered" : "");
    } else noteCover("");
    banner.cover(container, time, time != null ? AdBanner.coverWhy(covering.byClock) : "");
    shielded = time != null ? container : null;
    if ((time != null) !== covered) {
      covered = time != null;
      tellPaused();
    }
    silence(time != null ? v : null);
    // (nothing on the covered player takes a click, its play button neither: a paused one under the cover, its sound
    // off, is played, or the ad would wait under it past its count)
    // (Twitch's player told first, so its own state and controls agree; a pause made under the cover, by a media
    // key, stays: the count stands with it)
    if (time != null && !covering.byClock && v.paused && v.readyState >= 3 && !coverPausedByViewer) {
      const done = MorPlayerRestart.play(v.wrappedJSObject || v, window.wrappedJSObject || window);
      if (!done.ok) v.play().catch(() => {});
    }
    if (time == null) coverPausedByViewer = false;
    if (time == null && pausePlayAfterCover !== null) {
      const same = pausePlayAfterCover === channel;
      pausePlayAfterCover = null;
      // (Twitch's page moved on to another channel or page under the cover: that stream is gone, nothing to do)
      const target = v || watchedVideo();
      const done = !same ? { ok: true, how: "skipped, the page moved on under the cover" }
        : MorPlayerRestart.pausePlay(target && (target.wrappedJSObject || target), window.wrappedJSObject || window);
      tell({ type: "player-restart", ok: done.ok, why: done.why || null, how: done.how || null });
    }
    banner.show(container, time != null ? null : text, container ? headerReach(container) : 0);
  }

  // While the cover is on, a click or scroll on the player goes no further than here (the window, before the page's
  // own handlers): nothing under the cover can be clicked, the ad's link nor Twitch's controls.
  for (const type of AdBanner.COVER_STOPS) {
    window.addEventListener(type, (event) => {
      const target = event.target;
      if (!shielded || !shielded.isConnected || !target || typeof target.nodeType !== "number"
        || !shielded.contains(target)) return;
      event.stopImmediatePropagation();
      // (a wheel listener on the window is passive in Firefox: kept from the page, the page still scrolls)
      if (event.cancelable && type !== "contextmenu" && type !== "wheel") event.preventDefault();
    }, true);
  }
  // ...nor its hotkeys (the browser's own shortcuts, typing in the chat, keys in the page's menus still work: only
  // the page's handlers are kept from a key on the player or the bare page).
  for (const type of AdBanner.COVER_KEYS) {
    window.addEventListener(type, (event) => {
      if (!shielded || !shielded.isConnected) return;
      const path = typeof event.composedPath === "function" ? event.composedPath() : [];
      if (!AdBanner.hotkey(path[0] || event.target, shielded, document)) return;
      event.stopImmediatePropagation();
    }, true);
  }

  // How far the player's picture is behind the newest video it has (ms): the ad's end reaches the screen this much
  // later than the playlist. Only the stretch the picture plays on counts: Twitch's player can buffer an ad's
  // picture on a clock of its own, thousands of seconds past the stream's.
  function leadMs(video) {
    const buffered = video.buffered;
    const at = video.currentTime;
    if (!buffered) return 0;
    for (let i = 0; i < buffered.length; i++) {
      if (buffered.start(i) <= at + BUFFER_GAP_S && at <= buffered.end(i)) {
        return Math.min(LEAD_MAX_MS, (buffered.end(i) - at) * 1000);
      }
    }
    return 0;
  }

  // The ad's sound off while it's covered, on again after (only if Mor turned it off: the viewer's own mute stays,
  // and an unmute during the ad is the viewer's).
  function silence(video) {
    // (turned on by the viewer during the ad: theirs from then on, a mute after it too)
    if (silenced && silenced.video === video && !video.muted) silenced.byMor = false;
    if (silenced && silenced.video !== video) {
      if (silenced.byMor) silenced.video.muted = false;
      silenced = null;
    }
    if (video && !silenced) {
      silenced = { video, byMor: !video.muted };
      video.muted = true;
    }
  }

  // How far down Twitch's own things at the player's top left reach from the player's top: its header (the
  // channel's picture and name, in theatre mode and fullscreen, while the mouse is on the player) and its "Includes
  // Paid Promotion" notice; 0 while neither is shown.
  function headerReach(container) {
    const bar = container.querySelector(".top-bar");
    const header = bar && bar.querySelector('[class*="stream-info-card"]') ? bar : null;
    return Math.max(reach(container, header), reach(container, container.querySelector(".disclosure-card")));
  }

  function reach(container, element) {
    if (!element) return 0;
    for (let e = element; e && e !== container; e = e.parentElement) {
      const style = getComputedStyle(e);
      if (Number(style.opacity) === 0 || style.visibility === "hidden" || style.display === "none") return 0;
    }
    return Math.max(0, Math.round(element.getBoundingClientRect().bottom - container.getBoundingClientRect().top));
  }

  tell({ type: "page", channel: (channel = Mor.pageChannel(location.href)), hevc });
  setInterval(tick, 500);
  setInterval(showRow, 100);
  setInterval(showBanner, 500);
  setInterval(autoplay, 250);
})();
