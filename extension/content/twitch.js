// Mor in a Twitch tab: tells the background which channel's live stream the page shows, shows the ad blocker's
// label on the player, and, with the music filter on for that channel, sends the player's sound through the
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
  // as the background last said
  let filterState = { state: "listening", problem: null, step: null, retryAt: 0, stepUntil: 0, problemUntil: 0 };
  // the retry button: the song looked for afresh, or, with the sound not started, its start tried again at once
  const row = new PlayerRow.Row(() => {
    if (sid) tell({ type: "retry", sid });
    else startAgain();
  });

  let ads = null; // the ad blocker's label and switch, as the background last said: {on, banner, until, endsAt}
  let banner = null; // made when there's first something to show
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
      // Paused and played at once, in the same session (vaft's PauseResumePlayer): its sound output starts anew
      // with the picture. (Started again instead, with setSrc, it would be a new session, which Twitch gives an ad
      // at once: the user's logs, December 2026.)
      const done = MorPlayerRestart.pausePlay(own, page, Boolean(video && starter.stoppedItself(video)));
      tell({ type: "player-restart", ok: done.ok, why: done.why || null, how: done.how || null });
    } else if (message.type === "start-player-again") { // the 1440p unlock's qualities, found after the stream started
      const page = window.wrappedJSObject || window;
      const video = watchedVideo();
      const done = MorPlayerRestart.restart(video && (video.wrappedJSObject || video), page,
        typeof cloneInto === "function" ? cloneInto : undefined);
      tell({ type: "player-started-again", ok: done.ok, why: done.why || null, how: done.how || null });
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
    setGuardNote(guard.on && mutedByViewer ? "Stream muted" : null);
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
  // waiting for video (an ad break waited out on the last picture, buffering): silence heard
  // there would cost Shazam requests and put the song's place off by the time it lasted.
  function tellPaused() {
    if (node && video) node.port.postMessage({ type: "paused", paused: video.paused || stalled });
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
    if (!(event.target instanceof HTMLVideoElement)) return;
    starter.loaded(event.target, Date.now(), Mor.pageChannel(location.href));
    starve.loaded(event.target);
  }, true);
  document.addEventListener("pause", (event) => {
    if (event.target instanceof HTMLVideoElement) starter.paused(event.target, Date.now());
  }, true);
  document.addEventListener("playing", (event) => {
    if (event.target instanceof HTMLVideoElement) starter.played(event.target);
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
  // The stream running out of video while it should play (MorStarve): told to the background, which moves the 1440p
  // unlock's tunnel to another VPN server when the stream comes through one (and leaves an ad break's waits out).
  const starve = new MorStarve.Watch();
  function watchStarve() {
    const v = channel === null ? null : watchedVideo();
    const player = v && v.closest("[data-a-player-type]");
    const site = player && player.getAttribute("data-a-player-type") === "site" ? v : null;
    const now = Date.now();
    const inBreak = Boolean(ads && ads.on && ads.banner && now < ads.until);
    const said = starve.sample(site, now, Boolean(site && starter.viewerPaused(site)), inBreak);
    if (said) browser.runtime.sendMessage({ type: "starved", channel, ...said }).catch(() => {});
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

  // the ad blocker's label, at the top left of the player an ad break is on in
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

  // The label: what the ad blocker does in this break, and with the stream waiting on its last picture, the time the
  // ad has left (counted here by the clock, so it ticks between the background's words).
  function showBanner() {
    const now = Date.now();
    const text = ads && ads.on && ads.banner && now < ads.until ? AdBanner.labelText(ads.banner, ads.endsAt, now) : null;
    if (!text && !banner) return;
    if (!banner) banner = new AdBanner.Banner();
    const v = text ? watchedVideo() : null;
    const container = v && (v.closest(".video-player__container") || v.parentElement);
    banner.show(container, text, container ? headerReach(container) : 0);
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
  setInterval(showBanner, 250);
  setInterval(autoplay, 250);
  setInterval(watchStarve, 250);
})();
