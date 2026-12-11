// The Twitch tab's script against a fake page and sound graph: the filter starts on the player's video, carries on
// when an ad blocker swaps the video element, and starts afresh for another channel.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

class Node {
  constructor(name) { this.name = name; this.to = []; }
  connect(other) { this.to.push(other); return other; }
  disconnect() { this.to = []; }
}

function load() {
  const sent = [];
  const notes = []; // (what the page told the log: media-note)
  const listeners = [];
  const videos = [];
  const sources = [];
  const nodes = [];
  const page = { href: "https://www.twitch.tv/someone" };
  // sound.can: whether an AudioContext can start (false: resume() is never answered, as Firefox does before a
  // click and with no speaker connected); sound.clicked: the page has been clicked
  const sound = { can: true, clicked: false };
  const clock = { ahead: 0 };
  const contexts = [];
  const pageListeners = {};
  // As Firefox: a window whose sound couldn't start once stays stuck, for every context made in it later too.
  const pageWindow = { stuck: false };
  const frames = [];
  const rows = [];
  const banners = [];
  const intervals = [];
  const makeContext = (win = pageWindow) => ({
    state: (win.stuck = win.stuck || !sound.can) ? "suspended" : "running",
    closed: false,
    window: win,
    destination: new Node("speakers"),
    audioWorklet: { addModule: async () => {} },
    resume() {
      if (!sound.can) win.stuck = true;
      if (win.stuck) return new Promise(() => {});
      this.state = "running";
      return Promise.resolve();
    },
    close() { this.closed = true; return Promise.resolve(); },
    createMediaElementSource(v) {
      const s = new Node(`source of ${v.id}`);
      s.video = v;
      sources.push(s);
      return s;
    },
  });
  const context = makeContext();
  class Clock extends Date { static now() { return Date.now() + clock.ahead; } }
  function AudioWorkletNode(context, processor, options) {
    const n = new Node(processor === "mor-guard" ? "guard" : "filter");
    n.options = options;
    n.port = { messages: [], postMessage(m) { this.messages.push(m); }, onmessage: null };
    nodes.push(n);
    return n;
  }
  const document = {
    querySelectorAll: (sel) => (sel === "video" ? videos
      : sel === "video[data-mor-ad]" ? videos.filter((v) => v.attrs && v.attrs["data-mor-ad"] != null) : []),
    addEventListener: (kind, fn) => { (pageListeners[kind] = pageListeners[kind] || []).push(fn); },
    createElement: (tag) => {
      assert.strictEqual(tag, "iframe");
      const win = { stuck: false };
      const frame = {
        isConnected: false, style: {}, attributes: {},
        setAttribute(name, value) { this.attributes[name] = value; },
        remove() { this.isConnected = false; },
        contentWindow: {
          AudioContext: function () { const made = makeContext(win); contexts.push(made); return made; },
          AudioWorkletNode,
        },
      };
      frames.push(frame);
      return frame;
    },
    documentElement: { append: (frame) => { frame.isConnected = true; } },
    body: { nodeType: 1, id: "body" },
  };
  // What the page started is done: no wait of its left, and a few turns after for what follows them (promises).
  // Never a guess at how long that takes on a busy machine; given up on, loudly, after 2 s.
  const waits = { count: 0 };
  const settle = async () => {
    const end = Date.now() + 2000;
    for (let quiet = 0; quiet < 3;) {
      await new Promise((r) => setTimeout(r, 2));
      quiet = waits.count ? 0 : quiet + 1;
      if (Date.now() > end) throw new Error("the page's waits never ended");
    }
  };
  // the extension's storage (the Ear condom's setting), and the hub's graph connecting to the page
  const stored = {};
  const storageListeners = [];
  const connectListeners = [];
  const observers = [];
  const sandbox = {
    browser: {
      runtime: {
        connect: () => ({ postMessage: (m) => sent.push(m), onMessage: { addListener: (fn) => listeners.push(fn) } }),
        getURL: (p) => `moz-extension://x/${p}`,
        sendMessage: async (m) => { notes.push(m); },
        onConnect: { addListener: (fn) => connectListeners.push(fn) },
      },
      storage: {
        local: { get: async (keys) => Object.fromEntries(keys.filter((k) => k in stored).map((k) => [k, stored[k]])) },
        onChanged: { addListener: (fn) => storageListeners.push(fn) },
      },
    },
    location: page,
    document,
    MediaSource: { isTypeSupported: () => true },
    AudioContext: function () {
      const made = contexts.length ? makeContext() : Object.assign(context, { state: makeContext().state });
      contexts.push(made);
      return made;
    },
    AudioWorkletNode,
    navigator: { userActivation: { get hasBeenActive() { return sound.clicked; } },
      mediaDevices: { addEventListener: (kind, fn) => { (pageListeners[`device:${kind}`] = pageListeners[`device:${kind}`] || []).push(fn); } } },
    WeakMap, Date: Clock, Math, URL, Promise, Error, JSON, ArrayBuffer, Uint8Array, Int16Array, console,
    setInterval: (fn) => { intervals.push(fn); return 0; },
    // (watching the page for changes: kept, to call as the page would)
    MutationObserver: class { constructor(fn) { this.fn = fn; this.on = null; } observe(target) { this.on = target; observers.push(this); } disconnect() { this.on = null; } },
    rows,
    banners,
    // (the wait for the sound's start, cut short; counted, for settle below)
    setTimeout: (fn) => { waits.count += 1; return setTimeout(() => { waits.count -= 1; fn(); }, 1); },
    getComputedStyle: (e) => (e && e.shown) || { opacity: "0", visibility: "visible", position: "relative" },
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
  };
  sandbox.window = sandbox;
  // (the window's own listeners: the clicks kept from the page under a covered ad)
  const windowListeners = {};
  sandbox.addEventListener = (kind, fn, capture) => { (windowListeners[kind] = windowListeners[kind] || []).push({ fn, capture }); };
  sandbox.leave = () => { for (const { fn } of windowListeners.pagehide || []) fn({ type: "pagehide" }); };
  sandbox.HTMLVideoElement = class {};
  document.visibilityState = "visible";
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../lib/shared.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../content/autoplay.js"), "utf8"), sandbox);
  // the player's row needs a real page; here it's a stand-in that draws nothing
  vm.runInContext("var PlayerRow = { Row: class { constructor(onRetry) { this.onRetry = onRetry; rows.push(this); } "
    + "place() {} remove() {} update(model) { this.model = model; } } };", sandbox);
  // the banner draws nothing here: what it was told is kept (its time and words are ad-banner.js's own, tested there)
  sandbox.RealAdBanner = require("../content/ad-banner.js");
  vm.runInContext("var AdBanner = { textAt: RealAdBanner.textAt, coverText: RealAdBanner.coverText, twitchLeft: RealAdBanner.twitchLeft, coverWhy: RealAdBanner.coverWhy, "
    + "Banner: class { constructor() { banners.push(this); this.time = null; } "
    + "show(container, text, below) { this.container = container; this.text = text; this.below = below; } "
    + "cover(container, time, why) { this.coverOn = container; this.time = time; this.why = why; } }, "
    + "typing: RealAdBanner.typing, hotkey: RealAdBanner.hotkey, COVER_STOPS: RealAdBanner.COVER_STOPS, COVER_KEYS: RealAdBanner.COVER_KEYS };", sandbox);
  // starting Twitch's player again (content/player-restart.js, tested on its own): what it was asked
  vm.runInContext("var restarted = []; var pausePlayed = []; var played = []; var MorPlayerRestart = { "
    + "restart: (video, page) => { restarted.push(video); "
    + "return video ? { ok: true, how: 'setSrc' } : { ok: false, why: 'no stream is playing on the page' }; }, "
    + "pausePlay: (video, page) => { pausePlayed.push(video); "
    + "return video ? { ok: true, how: 'pause/play' } : { ok: false, why: 'no stream is playing on the page' }; }, "
    + "play: (video, page) => { played.push(video); return { ok: true, how: \"Twitch's player\" }; } };", sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../content/twitch.js"), "utf8"), sandbox);
  const video = (id, size = 1000) => {
    // Twitch's player around it, its controls, their right group; header: Twitch's own header over the player;
    // notice: its "Includes Paid Promotion" notice; adCountdown: its own ad count
    const within = { header: null, notice: null, adCountdown: null, isConnected: true, contains: (node) => !!node && node.inside === id,
      querySelector: (selector) => (selector === ".top-bar" ? within.header : selector === ".disclosure-card" ? within.notice
        : selector === '[data-a-target="video-ad-countdown"]' ? within.adCountdown : within),
      getAttribute: () => (id === "preview" ? "frontpage" : "site"), getBoundingClientRect: () => ({ top: 10 }) };
    return { id, paused: false, readyState: 4, muted: false, currentTime: 100, plays: 0, attrs: {},
      getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
      play() { this.plays += 1; return Promise.resolve(); },
      buffered: { length: 1, start: () => 70, end: () => 103 }, // (the picture 3 s behind the newest video it has)
      getBoundingClientRect: () => ({ width: size, height: size / 2 }), closest: () => within };
  };
  return {
    leave: () => sandbox.leave(),
    observers, mutate: () => { for (const o of observers) if (o.on) o.fn([]); },
    sandbox, sent, notes, pageListeners, videos, sources, nodes, context, contexts, frames, page, video, sound, clock, banners, intervals,
    // a click as the window sees it first: whether the page would get it
    clickOn: (target, type = "click") => {
      let stopped = false;
      const event = { type, target, cancelable: true, stopImmediatePropagation: () => { stopped = true; },
        preventDefault: () => {} };
      for (const { fn, capture } of windowListeners[type] || []) if (capture) fn(event);
      return !stopped;
    },
    row: () => { intervals[1](); return rows[0]; }, // the player's row, as last drawn
    starts: () => sent.filter((m) => m.type === "filter-start").length,
    settle,
    say: async (m) => { for (const fn of listeners) fn(m); await settle(); },
    click: async () => {
      sound.clicked = true;
      for (const fn of pageListeners.pointerdown || []) fn({});
      await settle();
    },
    problems: () => sent.filter((m) => m.type === "audio").map((m) => m.problem),
    deviceChange: async () => { for (const fn of pageListeners["device:devicechange"] || []) fn({}); await settle(); },
    restarted: () => sandbox.restarted,
    pausePlayed: () => sandbox.pausePlayed,
    played: () => sandbox.played,
    autoplay: () => intervals[3](), // (the check for a stream left paused at its start)
    // the hub setting the Ear condom
    store: async (values) => {
      const changes = {};
      for (const [key, value] of Object.entries(values)) {
        changes[key] = { oldValue: stored[key], newValue: value };
        stored[key] = value;
      }
      for (const fn of storageListeners) fn(changes, "local");
      await settle();
    },
    // the hub's graph watching: its port, with what it got
    watch: () => {
      const got = [];
      const disconnected = [];
      const port = { name: "mor-levels", postMessage: (m) => got.push(m),
        onDisconnect: { addListener: (fn) => disconnected.push(fn) } };
      for (const fn of connectListeners) fn(port);
      return { got, close: () => { for (const fn of disconnected) fn(); } };
    },
    dispatch: (kind, target) => { for (const fn of pageListeners[kind] || []) fn({ target }); },
  };
}

test("the sound can't start before a click: said, not waited for without end, and a click starts the filter", async () => {
  const t = load();
  t.sound.can = false;
  t.videos.push(t.video("a"));
  await t.say({ type: "filter", on: true });
  assert.match(t.problems().at(-1), /^Click the stream \| /);
  assert.strictEqual(t.sent.filter((m) => m.type === "filter-start").length, 0);
  t.sound.can = true; // (a click is what lets it)
  await t.click();
  assert.strictEqual(t.sent.filter((m) => m.type === "filter-start").length, 1);
  assert.strictEqual(t.problems().at(-1), null);
  const used = t.contexts.at(-1);
  assert.deepStrictEqual(t.sources[0].to, [t.nodes[0]]);
  assert.deepStrictEqual(t.nodes[0].to, [used.destination]);
});

test("no speaker connected: said, and the filter starts by itself once there is one", async () => {
  const t = load();
  t.sound.can = false;
  t.sound.clicked = true;
  t.videos.push(t.video("a"));
  await t.say({ type: "filter", on: true });
  assert.match(t.problems().at(-1), /^No sound output \| /);
  t.sound.can = true; // the headphones connect
  await t.say({ type: "filter", on: true }); // (a tick, too soon: not tried over and over)
  assert.strictEqual(t.sent.filter((m) => m.type === "filter-start").length, 0);
  t.clock.ahead = 6000;
  await t.say({ type: "filter", on: true }); // (a tick)
  assert.strictEqual(t.sent.filter((m) => m.type === "filter-start").length, 1);
  assert.strictEqual(t.problems().at(-1), null);
  // the page's own never starts once it couldn't: the new one is of a hidden inner frame, a window of its own
  assert.strictEqual(t.contexts.length, 2);
  assert.strictEqual(t.contexts[0].closed, true);
  assert.strictEqual(t.frames.length, 1);
  assert.strictEqual(t.frames[0].isConnected, true);
  assert.strictEqual(t.frames[0].style.display, "none");
  assert.notStrictEqual(t.contexts[1].window, t.contexts[0].window);
  assert.deepStrictEqual(t.nodes[0].to, [t.contexts[1].destination]);
});

test("still no speaker at the next try: that frame is given up too, none pile up", async () => {
  const t = load();
  t.sound.can = false;
  t.sound.clicked = true;
  t.videos.push(t.video("a"));
  await t.say({ type: "filter", on: true });
  // tried again after 5 s, then 10, then 20 (each wait twice the last, up to a minute): ticks between wait
  for (const ahead of [6000, 12000, 17000, 30000, 37000]) {
    t.clock.ahead = ahead;
    await t.say({ type: "filter", on: true }); // (a tick)
  }
  assert.strictEqual(t.starts(), 0);
  assert.match(t.problems().at(-1), /^No sound output \| /);
  assert.strictEqual(t.frames.length, 3);
  assert.strictEqual(t.frames.filter((f) => f.isConnected).length, 1); // the one being tried
  t.sound.can = true;
  t.clock.ahead = 78000;
  await t.say({ type: "filter", on: true });
  assert.strictEqual(t.starts(), 1);
  assert.strictEqual(t.frames.filter((f) => f.isConnected).length, 1);
});

test("the retry button tries the sound's start again at once; the hub's does too", async () => {
  const t = load();
  t.sound.can = false;
  t.sound.clicked = true;
  t.videos.push(t.video("a"));
  await t.say({ type: "filter", on: true });
  assert.strictEqual(t.row().model.running, true); // the button can be pressed while the sound hasn't started
  t.sound.can = true;
  t.row().onRetry(); // (well before the next try by itself)
  await t.settle();
  assert.strictEqual(t.starts(), 1);
  assert.ok(!t.sent.some((m) => m.type === "retry")); // nothing to look for afresh yet

  const u = load();
  u.sound.can = false;
  u.videos.push(u.video("a"));
  await u.say({ type: "filter", on: true });
  u.sound.can = true;
  await u.say({ type: "start-again" });
  assert.strictEqual(u.starts(), 1);
});

test("the page removing the frame the sound plays through: said, as only loading the page again helps", async () => {
  const t = load();
  t.sound.can = false;
  t.sound.clicked = true;
  t.videos.push(t.video("a"));
  await t.say({ type: "filter", on: true });
  t.sound.can = true;
  t.clock.ahead = 6000;
  await t.say({ type: "filter", on: true });
  assert.strictEqual(t.starts(), 1);
  t.frames[0].isConnected = false;
  await t.say({ type: "filter", on: true }); // (a tick)
  assert.match(t.problems().at(-1), /^Reload the page \| /);
  assert.ok(t.sent.some((m) => m.type === "filter-stop"));
  assert.strictEqual(t.row().model.running, false); // nothing the retry button could do
  t.clock.ahead = 60000;
  await t.say({ type: "filter", on: true });
  assert.strictEqual(t.starts(), 1);
});

test("a context that has run is kept: its videos' sound is tied to it", async () => {
  const t = load();
  t.videos.push(t.video("a"));
  await t.say({ type: "filter", on: true });
  await t.say({ type: "filter", on: false });
  t.context.state = "suspended";
  t.sound.can = false;
  t.sound.clicked = true;
  await t.say({ type: "filter", on: true });
  assert.match(t.problems().at(-1), /^No sound output \| /);
  assert.strictEqual(t.contexts.length, 1);
  assert.strictEqual(t.context.closed, false);
});

test("the filter starts on the player's video, and its sound goes through it to the speakers", async () => {
  const t = load();
  t.videos.push(t.video("a"));
  await t.say({ type: "filter", on: true });
  const starts = t.sent.filter((m) => m.type === "filter-start");
  assert.strictEqual(starts.length, 1);
  const [source] = t.sources;
  const [node] = t.nodes;
  assert.deepStrictEqual(source.to, [node]);
  assert.deepStrictEqual(node.to, [t.context.destination]);
});

test("an ad blocker swapping the video: the same filter carries on with the new one", async () => {
  const t = load();
  const first = t.video("a");
  t.videos.push(first);
  await t.say({ type: "filter", on: true });
  const sid = t.sent.find((m) => m.type === "filter-start").sid;
  t.videos.length = 0;
  t.videos.push(t.video("b")); // the player reloaded into a new element
  await t.say({ type: "filter", on: true }); // (any tick)
  assert.strictEqual(t.sent.filter((m) => m.type === "filter-start").length, 1); // no new session: no new search
  assert.ok(!t.sent.some((m) => m.type === "filter-stop"));
  const [oldSource, newSource] = t.sources;
  const [node] = t.nodes;
  assert.strictEqual(t.nodes.length, 1);
  assert.deepStrictEqual(newSource.to, [node]); // the new video's sound into the same filter
  assert.deepStrictEqual(oldSource.to, [t.context.destination]); // the old one straight out, as Twitch plays it
  // the helper's news still reaches the filter
  await t.say({ type: "playing", sid, seq: 2, playing: null });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(node.port.messages.at(-1))), { type: "playing", seq: 2, playing: null });
});

test("both videos up at once: the bigger one is the stream", async () => {
  const t = load();
  t.videos.push(t.video("preview", 200), t.video("stream", 1200));
  await t.say({ type: "filter", on: true });
  assert.strictEqual(t.sources[0].video.id, "stream");
});

test("another channel is another stream: the filter starts afresh", async () => {
  const t = load();
  t.videos.push(t.video("a"));
  await t.say({ type: "filter", on: true });
  t.page.href = "https://www.twitch.tv/someone_else";
  await t.say({ type: "filter", on: true });
  assert.strictEqual(t.sent.filter((m) => m.type === "filter-stop").length, 1);
  assert.strictEqual(t.sent.filter((m) => m.type === "filter-start").length, 2);
  assert.strictEqual(t.sent.filter((m) => m.type === "page").at(-1).channel, "someone_else");
});

test("switched off: the sound goes straight through again", async () => {
  const t = load();
  t.videos.push(t.video("a"));
  await t.say({ type: "filter", on: true });
  await t.say({ type: "filter", on: false });
  assert.ok(t.sent.some((m) => m.type === "filter-stop"));
  assert.deepStrictEqual(t.sources[0].to, [t.context.destination]);
});

test("the ad blocker's banner shows on the player while an ad is blocked, and goes at its end by itself", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(t.video("preview", 200), stream);
  await t.say({ type: "ads", banner: null, until: 0 });
  assert.strictEqual(t.banners.length, 0); // nothing to show: nothing made
  await t.say({ type: "ads", banner: "Blocking ads (480p)", until: Date.now() + 15000 });
  assert.strictEqual(t.banners[0].text, "Blocking ads (480p)");
  assert.strictEqual(t.banners[0].container, stream.closest()); // on the stream's player, not the preview's
  assert.strictEqual(t.banners[0].below, 0);
  // Twitch's header over the player (theatre mode, the mouse on it): the banner goes under it, and back up after
  const header = { parentElement: stream.closest(), querySelector: () => ({}), getBoundingClientRect: () => ({ bottom: 114 }),
    shown: { opacity: "1", visibility: "visible", display: "block" } };
  stream.closest().header = header;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].below, 104);
  header.shown = { opacity: "0", visibility: "visible", display: "block" };
  t.intervals[2]();
  assert.strictEqual(t.banners[0].below, 0);
  stream.closest().header = null;
  // Twitch's "Includes Paid Promotion" notice at the same corner: the banner goes under it too
  const notice = { parentElement: stream.closest(), getBoundingClientRect: () => ({ bottom: 56 }),
    shown: { opacity: "1", visibility: "visible", display: "block" } };
  stream.closest().notice = notice;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].below, 46);
  stream.closest().notice = null;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].below, 0);
  t.clock.ahead = 16000; // no playlist with an ad since: its end has passed
  t.intervals[2]();
  assert.strictEqual(t.banners[0].text, null);
  t.clock.ahead = 0;
  await t.say({ type: "ads", banner: "Blocking ads", until: Date.now() + 15000 });
  assert.strictEqual(t.banners[0].text, "Blocking ads");
  await t.say({ type: "ads", banner: null, until: 0 }); // the break is over
  assert.strictEqual(t.banners[0].text, null);
  assert.strictEqual(t.banners.length, 1);
});

test("a break's end pauses and plays the stream being watched (no restart: a new session brings an ad), and is answered", async () => {
  const t = load();
  t.videos.push(t.video("preview", 300), t.video("main", 1000));
  await t.say({ type: "restart-player" });
  assert.strictEqual(t.restarted().length, 0, "not started again");
  assert.strictEqual(t.pausePlayed().length, 1);
  assert.strictEqual(t.pausePlayed()[0].id, "main");
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.sent.filter((m) => m.type === "player-restart"))),
    [{ type: "player-restart", ok: true, why: null, how: "pause/play" }]);
  // (for trying out, the restart can still be had)
  await t.store({ debugBreakEnd: "restart" });
  await t.say({ type: "restart-player" });
  assert.strictEqual(t.restarted().length, 1);
  assert.strictEqual(t.restarted()[0].id, "main");
});

test("the filter's removal goes to the background with the tab's session", async () => {
  const t = load();
  t.videos.push(t.video("stream", 1200));
  await t.say({ type: "filter", on: true });
  const start = t.sent.find((m) => m.type === "filter-start");
  t.nodes[0].port.onmessage({ data: { type: "removal", removed: 12.5, clear: 18, rate: 2e-4, gap: 0.1, ears: [20, 0.4], fresh: [1], volumes: [0.9, 0.01] } });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.sent.at(-1))),
    { type: "removal", sid: start.sid, removed: 12.5, clear: 18, rate: 2e-4, gap: 0.1, ears: [20, 0.4], fresh: [1], volumes: [0.9, 0.01] });
});

test("a mute the viewer makes after turning the sound on during a covered ad stays theirs", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  stream.muted = false; // on during the ad
  t.intervals[2]();
  stream.muted = true; // and off again, by the viewer
  t.intervals[2]();
  await t.say({ type: "ads", banner: null, until: 0, cover: null });
  assert.strictEqual(stream.muted, true);
});

test("the Ear condom on its own: the stream's sound goes through its limiter, and straight through again when off", async () => {
  const t = load();
  t.videos.push(t.video("a"));
  await t.store({ guardOn: true, guardDb: -24 });
  const [source] = t.sources;
  const guard = t.nodes.find((n) => n.name === "guard");
  assert.ok(guard);
  assert.strictEqual(guard.options.processorOptions.limitDb, -24);
  assert.deepStrictEqual(source.to, [guard]);
  assert.deepStrictEqual(guard.to, [t.context.destination]);
  assert.strictEqual(t.starts(), 0); // the music filter stays off: no helper session
  await t.store({ guardDb: -30 }); // the slider: told at once
  assert.deepStrictEqual(JSON.parse(JSON.stringify(guard.port.messages.at(-1))), { type: "limit", db: -30 });
  await t.store({ guardOn: false });
  assert.deepStrictEqual(source.to, [t.context.destination]);
  assert.deepStrictEqual(guard.to, []);
});

test("the Ear condom with the music filter: filter first, then the limiter, either switched off alone", async () => {
  const t = load();
  t.videos.push(t.video("a"));
  await t.store({ guardOn: true });
  await t.say({ type: "filter", on: true });
  const [source] = t.sources;
  const filter = t.nodes.find((n) => n.name === "filter");
  const guard = t.nodes.find((n) => n.name === "guard");
  assert.deepStrictEqual(source.to, [filter]);
  assert.deepStrictEqual(filter.to, [guard]);
  assert.deepStrictEqual(guard.to, [t.context.destination]);
  await t.say({ type: "filter", on: false }); // the filter off: the limiter stays
  assert.deepStrictEqual(source.to, [guard]);
  await t.say({ type: "filter", on: true });
  const again = t.nodes.filter((n) => n.name === "filter").at(-1);
  assert.deepStrictEqual(source.to, [again]);
  assert.deepStrictEqual(again.to, [guard]);
  await t.store({ guardOn: false }); // the limiter off: the filter stays, to the speakers
  assert.deepStrictEqual(again.to, [t.context.destination]);
  assert.strictEqual(t.starts(), 2);
});

test("the Ear condom moves with the player to a new video, and stays on another channel", async () => {
  const t = load();
  t.videos.push(t.video("a"));
  await t.store({ guardOn: true });
  t.videos.length = 0;
  t.videos.push(t.video("b"));
  await t.say({ type: "state", filter: {} }); // (any tick)
  t.intervals[0]();
  await t.settle();
  const [oldSource, newSource] = t.sources;
  const guard = t.nodes.find((n) => n.name === "guard");
  assert.strictEqual(t.nodes.filter((n) => n.name === "guard").length, 1);
  assert.deepStrictEqual(newSource.to, [guard]);
  assert.deepStrictEqual(oldSource.to, [t.context.destination]);
  t.page.href = "https://www.twitch.tv/another";
  t.intervals[0]();
  await t.settle();
  assert.deepStrictEqual(newSource.to, [guard]);
});

test("the Ear condom waits for a click like the filter, and says so", async () => {
  const t = load();
  t.sound.can = false;
  t.videos.push(t.video("a"));
  await t.store({ guardOn: true });
  assert.match(t.problems().at(-1), /^Click the stream \| /);
  assert.strictEqual(t.sources.length, 0); // the sound isn't taken while it couldn't be played
  t.sound.can = true;
  await t.click();
  assert.ok(t.nodes.some((n) => n.name === "guard"));
  assert.strictEqual(t.problems().at(-1), null);
  await t.store({ guardOn: false });
  t.sound.can = false;
});

test("the hub's graph gets the limiter's levels only while it watches", async () => {
  const t = load();
  t.videos.push(t.video("a"));
  await t.store({ guardOn: true });
  const guard = t.nodes.find((n) => n.name === "guard");
  assert.deepStrictEqual(JSON.parse(JSON.stringify(guard.port.messages.at(-1))), { type: "watch", on: false });
  const hub = t.watch();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(guard.port.messages.at(-1))), { type: "watch", on: true });
  guard.port.onmessage({ data: { type: "level", level: -12, gain: -3 } });
  assert.deepStrictEqual(hub.got, [{ type: "level", level: -12, gain: -3 }]);
  hub.close();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(guard.port.messages.at(-1))), { type: "watch", on: false });
});

test("the Ear condom alone follows the watched stream, never a bigger preview, and ends the processors it stops", async () => {
  const t = load();
  const stream = t.video("stream", 600);
  stream.paused = false;
  t.videos.push(stream);
  await t.store({ guardOn: true });
  const guard = t.nodes.find((n) => n.name === "guard");
  assert.deepStrictEqual(t.sources[0].to, [guard]);
  const preview = t.video("preview", 1200); // the front page's carousel: bigger, playing, not the stream
  t.videos.push(preview);
  t.intervals[0]();
  await t.settle();
  assert.strictEqual(t.sources.length, 1); // its sound isn't taken
  await t.store({ guardOn: false });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(guard.port.messages.at(-1))), { type: "stop" });
  await t.say({ type: "filter", on: true });
  await t.say({ type: "filter", on: false });
  const filter = t.nodes.find((n) => n.name === "filter");
  assert.ok(filter.port.messages.some((m) => m.type === "stop"));
});

test("a video played straight from another site isn't taken (it would go silent): the hub is told why", async () => {
  const t = load();
  t.page.href = "https://www.twitch.tv/someone/clip/x";
  const clip = t.video("clip");
  clip.currentSrc = "https://production.assets.clips.twitchcdn.net/x.mp4";
  t.videos.push(clip);
  await t.store({ guardOn: true });
  assert.strictEqual(t.sources.length, 0);
  const told = t.sent.filter((m) => m.type === "guard").at(-1);
  assert.match(told.problem, /^Not on this video \| /);
  clip.currentSrc = "blob:https://www.twitch.tv/1"; // a stream again
  t.intervals[0]();
  await t.settle();
  assert.strictEqual(t.sources.length, 1);
  assert.strictEqual(t.sent.filter((m) => m.type === "guard").at(-1).problem, null);
});

test("the Ear condom's card is told the stream is muted, and that it's starting while the sound starts", async () => {
  const t = load();
  t.videos.push(t.video("a"));
  t.videos[0].muted = true;
  await t.store({ guardOn: true });
  const notes = t.sent.filter((m) => m.type === "guard").map((m) => m.note);
  assert.ok(notes.includes("Starting"));
  assert.strictEqual(notes.at(-1), "Stream muted");
  t.videos[0].muted = false;
  t.intervals[0]();
  await t.settle();
  assert.strictEqual(t.sent.filter((m) => m.type === "guard").at(-1).note, null);
});

test("with only the Ear condom on, the player's row shows what keeps the sound from starting, and only that", async () => {
  const t = load();
  t.sound.can = false;
  t.videos.push(t.video("a"));
  await t.store({ guardOn: true });
  assert.strictEqual(t.row().model.on, true);
  assert.match(t.row().model.audio, /^Click the stream/);
  t.sound.can = true;
  await t.click();
  assert.strictEqual(t.row().model.on, false);
  await t.store({ guardOn: false });
});

test("headphones connecting start the sound at once, not at the next try", async () => {
  const t = load();
  t.sound.can = false;
  t.sound.clicked = true;
  t.videos.push(t.video("a"));
  await t.say({ type: "filter", on: true });
  t.clock.ahead = 1000;
  await t.say({ type: "filter", on: true }); // (a tick: too soon to try again)
  assert.strictEqual(t.starts(), 0);
  t.sound.can = true; // the earbuds connect
  await t.deviceChange();
  assert.strictEqual(t.starts(), 1);
  assert.strictEqual(t.problems().at(-1), null);
});

test("the Ear condom alone starts on the stream in Twitch's small player though a bigger video plays", async () => {
  const t = load();
  t.page.href = "https://www.twitch.tv/";
  const stream = t.video("stream", 300); // the corner player, its type "site"
  const preview = t.video("preview", 1200); // the front page's carousel
  t.videos.push(preview, stream);
  await t.store({ guardOn: true });
  const guard = t.nodes.find((n) => n.name === "guard");
  assert.ok(guard);
  assert.strictEqual(t.sources.length, 1);
  assert.strictEqual(t.sources[0].video, stream);
});

test("switched off and on again after the sound couldn't start: tried at once, not after the last wait", async () => {
  const t = load();
  t.sound.can = false;
  t.sound.clicked = true;
  t.videos.push(t.video("a"));
  await t.store({ guardOn: true });
  await t.store({ guardOn: false });
  t.sound.can = true;
  t.clock.ahead = 1000;
  await t.store({ guardOn: true });
  assert.ok(t.nodes.some((n) => n.name === "guard"));
});

test("a channel's stream left paused when it loaded is played; one the viewer paused, or a preview, is left alone", async () => {
  const t = load();
  await t.settle();
  const main = Object.setPrototypeOf(t.video("main", 1000), t.sandbox.HTMLVideoElement.prototype);
  main.paused = true;
  t.videos.push(main);
  t.dispatch("loadstart", main);
  t.autoplay();
  assert.strictEqual(t.played().length, 1, "played at once");
  assert.strictEqual(t.played()[0].id, "main");
  assert.ok(t.notes.some((m) => m.type === "media-note" && /left paused at its start: played by Mor/.test(m.text)));
  main.paused = false; // it plays
  t.autoplay();
  // the viewer pauses it (a key, then the pause): left paused
  t.dispatch("loadstart", main);
  main.paused = false;
  t.autoplay();
  for (const fn of t.pageListeners.keydown || []) fn({ isTrusted: true, target: { closest: () => null } });
  main.paused = true;
  t.dispatch("pause", main);
  t.clock.ahead = 2000;
  t.autoplay();
  assert.strictEqual(t.played().length, 1, "the viewer's pause stays");
  // a preview on the front page isn't the stream: never played
  const preview = Object.setPrototypeOf(t.video("preview", 2000), t.sandbox.HTMLVideoElement.prototype);
  preview.paused = true;
  t.videos.splice(0, t.videos.length, preview);
  t.dispatch("loadstart", preview);
  t.autoplay();
  assert.strictEqual(t.played().length, 1);
});


// the ad cover: on while Twitch's player says it plays an ad (content/ad-state.js marks that player's video)

// Twitch's player says (or stops saying) it plays an ad on video: its mark, as content/ad-state.js writes it.
function mark(t, video, fields) {
  if (fields == null) delete video.attrs["data-mor-ad"];
  else video.attrs["data-mor-ad"] = JSON.stringify({ left: 30, position: 1, of: 2, roll: "midroll", since: 1, ...fields });
  t.mutate();
}
const on = { type: "ads", on: true, banner: null, until: 0 };

test("an ad Twitch's player plays is covered black on that player, its sound off, and both undone when it says it's over", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say(on);
  mark(t, stream, { left: 27 });
  assert.strictEqual(t.banners[0].coverOn, stream.closest());
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:27");
  assert.strictEqual(t.banners[0].why, "", "nothing told of the search yet: the count alone");
  await t.say({ ...on, cover: "Waiting for an ad-free feed" });
  assert.strictEqual(t.banners[0].why, "Waiting for an ad-free feed", "under the count: the search as the background tells it");
  await t.say({ ...on, cover: "No ad-free feed found: Twitch's copies have the ad too" });
  assert.strictEqual(t.banners[0].why, "No ad-free feed found: Twitch's copies have the ad too");
  await t.say(on);
  assert.strictEqual(t.banners[0].text, null, "no label under the cover");
  assert.strictEqual(stream.muted, true);
  assert.ok(t.notes.some((n) => n.text === "Ad on Twitch's player (midroll, 2 ads): covered"));
  mark(t, stream, null);
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
  assert.ok(t.notes.some((n) => n.text === "Ad over on Twitch's player: cover off"));
});

test("the cover goes on the very video Twitch's player plays its ad on, never on another one that plays", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  const other = t.video("other", 1500); // (bigger and playing, as Twitch's small player or a preview can be)
  t.videos.push(stream, other);
  await t.say(on);
  mark(t, stream, {});
  stream.paused = true; // Twitch's player standing still on the ad
  stream.readyState = 2;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].coverOn, stream.closest());
  assert.strictEqual(stream.muted, true);
  assert.strictEqual(other.muted, false);
});

test("a hidden player's ad (its small player above the chat) isn't covered", async () => {
  const t = load();
  const hidden = t.video("hidden", 0);
  t.videos.push(t.video("stream", 1200), hidden);
  await t.say(on);
  mark(t, hidden, {});
  assert.strictEqual(t.banners.length ? t.banners[0].time : null, null);
});

test("the cover's count is Twitch's: its label's when it shows one, and it only ever goes down", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say(on);
  mark(t, stream, { left: 40 });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:40");
  stream.closest().adCountdown = { textContent: "Ad 1 of 2 (0:38)" };
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:38", "Twitch's own label");
  stream.closest().adCountdown = { textContent: "Ad (0:39)" }; // (its label a moment behind the count)
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:38", "never up again");
  stream.closest().adCountdown = { textContent: "Ad (0:00)" }; // (its label before its count began)
  mark(t, stream, { left: 37 });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:37", "a 0:00 isn't its end: the player's word is");
  stream.closest().adCountdown = null;
  mark(t, stream, { left: 37 }); // the player stands still: so does the count
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:37");
});

test("a new break's count starts afresh; one with no length given says it plays", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say(on);
  mark(t, stream, { left: 5, since: 1 });
  mark(t, stream, null);
  mark(t, stream, { left: 60, since: 2 });
  assert.strictEqual(t.banners[0].time, "Ad ends in 1:00");
  mark(t, stream, { left: null, since: 3 });
  assert.strictEqual(t.banners[0].time, "Ad playing, waiting for it to end");
});

test("with the ad blocker off nothing is covered", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ ...on, on: false });
  mark(t, stream, {});
  assert.strictEqual(t.banners.length ? t.banners[0].time : null, null);
  assert.strictEqual(stream.muted, false);
  // switched off during a covered ad: the cover goes
  await t.say(on);
  mark(t, stream, {});
  assert.strictEqual(stream.muted, true);
  await t.say({ ...on, on: false });
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
});

test("the music filter rests while the stream stalls or is covered, and goes on when it plays", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "filter", on: true });
  await t.say(on);
  const port = t.nodes[0].port;
  const last = () => port.messages.filter((m) => m.type === "paused").at(-1).paused;
  assert.strictEqual(last(), false);
  t.dispatch("waiting", stream);
  assert.strictEqual(last(), true);
  t.dispatch("playing", stream);
  assert.strictEqual(last(), false);
  mark(t, stream, {});
  assert.strictEqual(last(), true);
  mark(t, stream, null);
  assert.strictEqual(last(), false);
});

test("the viewer's own mute stays after a covered ad; under the cover the sound stays off", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say(on);
  stream.muted = true; // muted by the viewer before the ad
  mark(t, stream, {});
  mark(t, stream, null);
  assert.strictEqual(stream.muted, true);
  stream.muted = false;
  mark(t, stream, { since: 2 });
  assert.strictEqual(stream.muted, true);
  stream.muted = false; // Twitch's player turns it on under the cover (the viewer can't reach it there)
  t.intervals[2]();
  assert.strictEqual(stream.muted, true, "off again");
  mark(t, stream, null);
  assert.strictEqual(stream.muted, false, "on again after");
});

test("a page left under the cover gets its sound back first", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say(on);
  mark(t, stream, {});
  assert.strictEqual(stream.muted, true);
  t.leave();
  assert.strictEqual(stream.muted, false);
});

test("a stream the viewer paused, which Twitch's player loads again into an ad, isn't played by the cover", async () => {
  const t = load();
  const stream = Object.setPrototypeOf(t.video("stream", 1200), t.sandbox.HTMLVideoElement.prototype);
  t.videos.push(stream);
  await t.say(on);
  t.dispatch("loadstart", stream);
  for (const fn of t.pageListeners.keydown || []) fn({ isTrusted: true, target: t.sandbox.document.body }); // (space)
  stream.paused = true;
  t.dispatch("pause", stream); // the viewer paused it
  t.dispatch("loadstart", stream); // Twitch's player loads the same channel again, into a pre-roll
  mark(t, stream, {});
  t.intervals[2]();
  assert.strictEqual(t.played().length, 0);
});

test("while an ad is covered, nothing on the player takes a click, nor its hotkeys; after, all of them again", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say(on);
  const element = (inside, controls = false) => ({ nodeType: 1, inside,
    closest: (selector) => (controls && selector.includes("player-controls") ? {} : null) });
  const picture = element("stream");
  const pause = element("stream", true);
  const chat = element(null);
  assert.ok(t.clickOn(picture), "no cover: the page gets the click");
  mark(t, stream, {});
  for (const type of ["click", "dblclick", "mousedown", "pointerdown", "mouseup", "pointerup", "auxclick", "wheel"]) {
    assert.ok(!t.clickOn(picture, type), `the ad and Twitch's click layer get no ${type}`);
  }
  assert.ok(!t.clickOn(pause), "nor Twitch's control bar: it's a cover");
  const page = t.sandbox.document.body;
  const chatBox = { nodeType: 1, isContentEditable: true, closest: () => null };
  const menu = { nodeType: 1, closest: () => null };
  assert.ok(!t.clickOn(page, "keydown"), "a hotkey pressed with nothing focused doesn't reach Twitch");
  assert.ok(!t.clickOn(picture, "keydown"), "nor one pressed on the player");
  assert.ok(t.clickOn(chatBox, "keydown"), "typing in the chat still works");
  assert.ok(t.clickOn(menu, "keydown"), "keys in the page's menus still work");
  assert.ok(t.clickOn(chat), "nothing off the player is touched");
  mark(t, stream, null);
  assert.ok(t.clickOn(picture), "the player takes clicks again");
  assert.ok(t.clickOn(pause), "its control bar too");
  assert.ok(t.clickOn(page, "keydown"), "and its hotkeys");
});

test("a break's end that comes while its ad is still covered pauses and plays the player once the cover is off", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say(on);
  mark(t, stream, {});
  await t.say({ type: "restart-player" });
  assert.strictEqual(t.pausePlayed().length, 0, "not under the cover: Twitch's player could put its sound back on");
  mark(t, stream, null);
  assert.strictEqual(t.pausePlayed().length, 1);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.sent.filter((m) => m.type === "player-restart"))),
    [{ type: "player-restart", ok: true, why: null, how: "pause/play" }]);
  t.intervals[2]();
  assert.strictEqual(t.pausePlayed().length, 1, "once");
});

test("a pause made under the cover (a media key) stays; a player Twitch left paused on the ad is played", async () => {
  const t = load();
  const stream = Object.setPrototypeOf(t.video("stream", 1200), t.sandbox.HTMLVideoElement.prototype);
  stream.parentElement = stream.closest();
  t.videos.push(stream);
  await t.say(on);
  mark(t, stream, {});
  const before = t.played().length;
  stream.closest = () => null; // (as the cover's container: its parent)
  stream.paused = true;
  t.dispatch("pause", stream);
  t.intervals[2]();
  assert.strictEqual(t.played().length, before, "the viewer's pause");
  stream.paused = false;
  t.dispatch("play", stream);
  stream.paused = true; // Twitch leaves it paused
  t.intervals[2]();
  assert.strictEqual(t.played().length, before + 1);
});

test("a report's snapshot names the marked videos and the cover", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say(on);
  mark(t, stream, { left: 20 });
  await t.say({ type: "snapshot", id: 7 });
  const data = t.sent.filter((m) => m.type === "snapshot").at(-1).data;
  assert.strictEqual(data.adVideos.length, 1);
  assert.strictEqual(JSON.parse(data.adVideos[0].mark).left, 20);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(data.cover)), { since: 1, value: 20, shown: true });
});

test("a covered ad standing still says so: paused by the viewer, or Twitch's player loading it", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say(on);
  mark(t, stream, { left: 27 });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:27");
  t.clock.ahead = 2500; // (its picture hasn't moved)
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad loading, 0:27 left");
  stream.currentTime = 101;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:27");
  stream.paused = true; // (a media key)
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad paused, 0:27 left");
});
