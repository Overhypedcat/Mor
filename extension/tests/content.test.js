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
    querySelectorAll: (sel) => (sel === "video" ? videos : []),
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
    return { id, paused: false, readyState: 4, muted: false, currentTime: 100, plays: 0,
      play() { this.plays += 1; return Promise.resolve(); },
      buffered: { length: 1, start: () => 70, end: () => 103 }, // (the picture 3 s behind the newest video it has)
      getBoundingClientRect: () => ({ width: size, height: size / 2 }), closest: () => within };
  };
  return {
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

test("an ad no copy could replace is covered black with its time left, its sound off, and both undone after", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].coverOn, stream.closest());
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:27", "24 s past the newest video, the picture 3 s behind it");
  assert.strictEqual(t.banners[0].text, null, "no label under the cover");
  assert.strictEqual(stream.muted, true);
  stream.currentTime = 126; // 26 s on
  t.clock.ahead = 26000;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:01");
  stream.currentTime = 128.5; // over on screen, but the newest video isn't buffered yet when counted: kept 2 s more
  t.clock.ahead = 28500;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:01");
  stream.currentTime = 131.5; // the cover comes off and the sound comes back by itself
  t.clock.ahead = 31500;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
});

test("a stream waiting on an ad with no ad-free copy is covered, counted by the clock, and says why", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0,
    cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead, held: true } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:24", "the picture stands still: nothing behind it to add");
  assert.strictEqual(t.banners[0].why, t.sandbox.RealAdBanner.coverWhy(true));
  t.clock.ahead = 10000; // (the video's own time stands still meanwhile)
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:14");
  t.clock.ahead = 30000; // past its count while still told held: kept on, at no time left
  await t.say({ type: "ads", banner: null, until: 0,
    cover: { channel: "someone", endsInMs: -6000, at: Date.now() + 30000, held: true } }); // (its newest video past the ad's end)
  assert.strictEqual(t.banners[0].time, "Ad over, waiting for the stream");
  await t.say({ type: "ads", banner: null, until: 0, cover: null }); // a copy plays, or the break is over
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
});

test("an ad that plays says why it's covered, in other words than a waiting stream", () => {
  const AdBanner = require("../content/ad-banner.js");
  assert.match(AdBanner.coverWhy(false), /hides the ad and mutes it/);
  assert.match(AdBanner.coverWhy(true), /the stream waits until the ad is over/);
});

test("the music filter rests while the stream stalls or is covered, and goes on when it plays", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "filter", on: true });
  const port = t.nodes[0].port;
  const last = () => port.messages.filter((m) => m.type === "paused").at(-1).paused;
  assert.strictEqual(last(), false);
  t.dispatch("waiting", stream);
  assert.strictEqual(last(), true);
  t.dispatch("playing", stream);
  assert.strictEqual(last(), false);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(last(), true);
  await t.say({ type: "ads", banner: null, until: 0, cover: null });
  stream.currentTime = 200;
  t.clock.ahead = 100000;
  t.intervals[2]();
  assert.strictEqual(last(), false);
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

test("while an ad is covered, nothing on the player takes a click, nor its hotkeys; after, all of them again", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  // (elements of the page: on the player or not, in its control bar or not)
  const element = (inside, controls = false) => ({ nodeType: 1, inside,
    closest: (selector) => (controls && selector.includes("player-controls") ? {} : null) });
  const picture = element("stream");
  const pause = element("stream", true);
  const chat = element(null);
  assert.ok(t.clickOn(picture), "no cover: the page gets the click");
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  for (const type of ["click", "dblclick", "mousedown", "pointerdown", "mouseup", "pointerup", "auxclick", "wheel"]) {
    assert.ok(!t.clickOn(picture, type), `the ad and Twitch's click layer get no ${type}`);
  }
  assert.ok(!t.clickOn(pause), "nor Twitch's control bar: it's a cover");
  const page = t.sandbox.document.body;
  const chatBox = { nodeType: 1, isContentEditable: true, closest: () => null };
  const menu = { nodeType: 1, closest: () => null };
  assert.ok(!t.clickOn(page, "keydown"), "a hotkey (space, m, f) pressed with nothing focused doesn't reach Twitch");
  assert.ok(!t.clickOn(picture, "keydown"), "nor one pressed on the player");
  assert.ok(t.clickOn(chatBox, "keydown"), "typing in the chat still works");
  assert.ok(t.clickOn(menu, "keydown"), "keys in the page's menus (Escape, arrows) still work");
  assert.ok(t.clickOn(chat), "nothing off the player is touched");
  assert.ok(t.clickOn({ inside: "stream" }), "not an element (the window, a text node's stand-in)");
  stream.currentTime = 131.5; // the ad over: the cover comes off
  t.clock.ahead = 31500;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  assert.ok(t.clickOn(picture), "the player takes clicks again");
  assert.ok(t.clickOn(pause), "its control bar too");
  assert.ok(t.clickOn(page, "keydown"), "and its hotkeys");
});

test("the viewer's own mute stays after a covered ad, and an unmute during it is the viewer's", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  stream.muted = true; // muted by the viewer before the ad
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  await t.say({ type: "ads", banner: null, until: 0, cover: null });
  stream.currentTime = 132; // that ad over on screen
  t.clock.ahead = 32000;
  t.intervals[2]();
  assert.strictEqual(stream.muted, true);
  stream.muted = false;
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(stream.muted, true);
  stream.muted = false; // the viewer turns it on during the ad
  t.intervals[2]();
  assert.strictEqual(stream.muted, false, "not turned off again");
  await t.say({ type: "ads", banner: null, until: 0, cover: null });
  assert.strictEqual(stream.muted, false);
});

test("a covered ad's time counts on while the player is paused, past it the cover waits for the picture, only on its channel", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:27");
  stream.paused = true;
  t.clock.ahead = 10000;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:17", "the clock goes on, whatever the player does");
  assert.ok(t.played().length >= 1, "nothing on the covered player takes a click: a paused one is played (by Twitch's "
    + "player, so its controls agree), its sound off");
  assert.strictEqual(t.played()[0].id, "stream");
  t.clock.ahead = 40000; // its time is up, but the picture still has the ad ahead of it, and it's still told
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad over, waiting for the stream");
  assert.strictEqual(stream.muted, true);
  stream.paused = false;
  stream.currentTime = 130; // the picture past the ad
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:24", "a new count (nothing buffered around the picture now)");
  t.page.href = "https://www.twitch.tv/videos/123"; // Twitch's page moved on to a video, the cover not told off yet
  t.intervals[1](); // (the page's channel is read again)
  t.intervals[0]();
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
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

test("a cover with no end given goes by itself when it isn't told again", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: null, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, "Ad playing, waiting for it to end");
  t.clock.ahead = 16000;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
});

test("a covered ad told off early (a long pause) stays covered until its own count ends", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  await t.say({ type: "ads", banner: null, until: 0, cover: null });
  t.clock.ahead = 10000;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:17");
  assert.strictEqual(stream.muted, true);
  t.clock.ahead = 32000; // (told off: not waited past its count for the picture)
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
});

test("a covered ad's player starting again on the same video doesn't change its count", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  stream.currentTime = 110;
  t.clock.ahead = 10000;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:17");
  stream.currentTime = 0.5; // the player started again
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:17");
  t.clock.ahead = 30000; // its time up, the player playing
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null, "not hours of cover");
  assert.strictEqual(stream.muted, false);
});

test("Twitch's player started again after a covered ad takes the cover off at once", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.store({ debugBreakEnd: "restart" });
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  await t.say({ type: "ads", banner: null, until: 0, cover: null });
  await t.say({ type: "restart-player" });
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
});

test("a pause/play after a covered ad leaves it covered to the end of its count", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  await t.say({ type: "ads", banner: null, until: 0, cover: null });
  await t.say({ type: "restart-player" });
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:27");
  assert.strictEqual(stream.muted, true);
});

test("a covered ad's count that turns out over a second longer is taken at once", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 25500, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:29");
});

test("a covered ad's picture buffered on a clock of its own doesn't lengthen the count", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  const ranges = [[70, 103], [4114, 4477]]; // (Twitch's player buffered the ad's picture far past the stream's time)
  stream.buffered = { length: 2, start: (i) => ranges[i][0], end: (i) => ranges[i][1] };
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:27");
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 23000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:27");
});

test("a covered ad's picture outside every buffered stretch adds nothing ahead of it", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  stream.buffered = { length: 1, start: () => 120, end: () => 150 };
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:24");
});

test("a covered ad's time counts down by the clock, second by second, through the playlist's own unevenness", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  for (let second = 1; second <= 5; second++) {
    t.clock.ahead = second * 1000;
    t.intervals[2]();
    assert.strictEqual(t.banners[0].time, `Ad ends in 0:${27 - second}`);
  }
  // told again, a segment off the running count either way (one the playlist lists before the player has it)
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 18000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:22");
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 19500, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:22");
  // told again: the break's next ad, 15 s more
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 34000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:37");
});

test("a covered ad's time counts down while Twitch's player stands still on the ad, and stays while it still does", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:27");
  // the player stalls on the ad (as seen: 37 s): its picture stands, the playlist moves on 2 s a poll
  stream.readyState = 2;
  stream.paused = true;
  let shown = 27;
  for (let poll = 1; poll <= 12; poll++) {
    t.clock.ahead = poll * 2000;
    await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000 - poll * 2000, at: Date.now() + t.clock.ahead } });
    const now = t.banners[0].time;
    const seconds = now.startsWith("Ad ends in") ? Number(now.slice(-2)) : 0;
    assert.ok(seconds <= shown && seconds >= shown - 2, `poll ${poll}: ${now}, never up, never stuck`);
    shown = seconds;
  }
  t.clock.ahead = 32000; // its time up, the player still standing still on the ad
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad over, waiting for the stream");
  assert.strictEqual(stream.muted, true);
  stream.readyState = 4; // it plays again, from near the live edge
  stream.paused = false;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
});

test("a covered ad whose end came sooner while the player stands still on it stays covered until it plays", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  stream.paused = true; // standing still on the ad
  t.clock.ahead = 20000;
  t.intervals[2]();
  // the stream clearly back: the end cut back 18 s, already past the newest segment
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: -10000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, "Ad over, waiting for the stream", "its frozen picture still on the ad");
  assert.strictEqual(stream.muted, true);
  stream.paused = false; // it plays again
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
});

test("a covered ad's picture playing on a timeline of its own counts at most 20 s of its buffer", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  stream.currentTime = 4114; // (the ad's own picture times, thousands of seconds past the stream's)
  stream.buffered = { length: 1, start: () => 4114, end: () => 4477 };
  t.clock.ahead = 1000;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:26");
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 22000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:42", "playing there: its buffer ahead counted, at most 20 s of it");
});

test("a covered ad whose end came sooner is counted to the new end", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 8000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:11");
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

test("a break's end that comes while its ad is still covered pauses and plays the player once the cover is off", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:27");
  await t.say({ type: "restart-player" });
  assert.strictEqual(t.pausePlayed().length, 0, "not under the cover: Twitch's player could put its sound back on");
  assert.strictEqual(t.sent.filter((m) => m.type === "player-restart").length, 0);
  await t.say({ type: "ads", banner: null, until: 0 });
  stream.currentTime = 131.5; // the ad over: the cover comes off
  t.clock.ahead = 31500;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(t.pausePlayed().length, 1);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.sent.filter((m) => m.type === "player-restart"))),
    [{ type: "player-restart", ok: true, why: null, how: "pause/play" }]);
  t.intervals[2]();
  assert.strictEqual(t.pausePlayed().length, 1, "once");
});

test("a break's end left waiting under a cover is dropped when the page moves on to another channel", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  await t.say({ type: "restart-player" });
  t.page.href = "https://www.twitch.tv/another";
  t.intervals[1](); // (the page's channel is read again)
  t.intervals[0]();
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(t.pausePlayed().length, 0, "the other channel's stream isn't paused and played");
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.sent.filter((m) => m.type === "player-restart"))),
    [{ type: "player-restart", ok: true, why: null, how: "skipped, the page moved on under the cover" }]);
});

test("a pause made under the cover (a media key) stays: the covered player isn't played again until the cover is off", async () => {
  const t = load();
  const stream = Object.setPrototypeOf(t.video("stream", 1200), t.sandbox.HTMLVideoElement.prototype);
  stream.parentElement = stream.closest();
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  const before = t.played().length;
  stream.closest = () => null; // (as the cover's container: its parent)
  stream.paused = true;
  t.dispatch("pause", stream);
  t.intervals[2]();
  assert.strictEqual(t.played().length, before);
  // the viewer plays again (a media key), then Twitch leaves it paused: played again
  stream.paused = false;
  t.dispatch("play", stream);
  stream.paused = true;
  t.intervals[2]();
  assert.strictEqual(t.played().length, before + 1);
  // a pause of Twitch reloading its player (no picture left) isn't the viewer's: played again
  stream.readyState = 0;
  t.dispatch("pause", stream);
  stream.readyState = 4;
  t.intervals[2]();
  assert.strictEqual(t.played().length, before + 2);
});

test("a covered ad's player standing still on it past its time stays covered a minute at most", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  stream.readyState = 2; // stalled, for good
  t.clock.ahead = 80000;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad over, waiting for the stream");
  t.clock.ahead = 88000; // a minute past its count
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
});

test("a covered ad's end told on after its cover went doesn't bring the cover back", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  stream.currentTime = 130;
  t.clock.ahead = 30000;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  // told on for a while past its end, the player's buffer a segment fuller now
  stream.buffered = { length: 1, start: () => 100, end: () => 135 };
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: -2000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
  // a new ad, ahead again: covered again
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 30000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:35");
});

test("a covered ad's count takes the player's buffer as it grows while it plays", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:27");
  stream.buffered = { length: 1, start: () => 70, end: () => 110 }; // (10 s ahead of its picture now)
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:34");
});

test("a covered ad's count stands while the viewer keeps it paused; Twitch's own stall pause isn't theirs", async () => {
  const t = load();
  const stream = Object.setPrototypeOf(t.video("stream", 1200), t.sandbox.HTMLVideoElement.prototype);
  stream.parentElement = stream.closest();
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  stream.closest = () => null; // (as the cover's container: its parent)
  stream.readyState = 2; // Twitch's player standing still on the ad pauses itself
  stream.paused = true;
  t.dispatch("pause", stream);
  t.clock.ahead = 40000;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad over, waiting for the stream");
  // a new ad; playing, then the viewer pauses it (a media key)
  stream.readyState = 4;
  stream.paused = false;
  t.dispatch("play", stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() + t.clock.ahead } });
  const shown = t.banners[0].time;
  stream.paused = true;
  t.dispatch("pause", stream);
  for (const ahead of [45000, 50000, 60000]) {
    t.clock.ahead = ahead;
    await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000 - (ahead - 40000), at: Date.now() + t.clock.ahead } });
    assert.strictEqual(t.banners[0].time, shown, "the ad waits with the viewer");
  }
  stream.paused = false; // played again: counted on
  t.dispatch("play", stream);
  t.clock.ahead = 65000;
  t.intervals[2]();
  assert.notStrictEqual(t.banners[0].time, shown);
  assert.match(t.banners[0].time, /^Ad ends in 0:2[0-9]$/);
});

test("a covered ad's count told again later with the same measure doesn't move", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  const at = Date.now();
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at } });
  for (const ahead of [1500, 1900, 3800]) { // (other news of the tab: the same poll's count, told again)
    t.clock.ahead = ahead;
    await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at } });
    assert.strictEqual(t.banners[0].time, `Ad ends in 0:${String(Math.ceil((27000 - ahead) / 1000)).padStart(2, "0")}`);
  }
});

test("a covered ad's count doesn't swing with the player's buffer rising and falling a segment", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() } });
  const seen = [];
  for (let poll = 1; poll <= 10; poll++) {
    t.clock.ahead = poll * 2000;
    stream.currentTime = 100 + poll * 2;
    const ahead = poll % 3 === 0 ? 1 : 5; // (a late poll now and then: two new segments the player doesn't have yet)
    stream.buffered = { length: 1, start: () => 70, end: () => stream.currentTime + ahead };
    await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000 - poll * 2000, at: Date.now() + t.clock.ahead } });
    seen.push(Number(t.banners[0].time.slice(-2)));
  }
  for (let i = 1; i < seen.length; i++) assert.strictEqual(seen[i], seen[i - 1] - 2, `evenly down: ${seen}`);
});

test("a covered ad paused by the viewer, told off meanwhile, counts out only what was left once it plays", async () => {
  const t = load();
  const stream = Object.setPrototypeOf(t.video("stream", 1200), t.sandbox.HTMLVideoElement.prototype);
  stream.parentElement = stream.closest();
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() } });
  stream.closest = () => null; // (as the cover's container: its parent)
  t.clock.ahead = 10000;
  t.intervals[2]();
  stream.paused = true; // the viewer pauses (a media key), 17 s of the ad left
  t.dispatch("pause", stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: null }); // the playlist past the ad
  t.clock.ahead = 100000;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:17", "its frozen ad frame stays covered");
  stream.paused = false; // played again
  t.dispatch("play", stream);
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:17");
  t.clock.ahead = 119500; // what was left, counted out
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null, "not black over the stream for long");
  assert.strictEqual(stream.muted, false);
});

test("a covered ad shows Twitch's own count when its player shows one, standing when it stands", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  const player = stream.closest();
  player.adCountdown = { textContent: "Ad 1 of 3 : (0:58)" };
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:58");
  for (const ahead of [2000, 4000, 30000]) { // (Twitch's player standing still on the ad: its count stands too)
    t.clock.ahead = ahead;
    await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000 - ahead, at: Date.now() + ahead } });
    assert.strictEqual(t.banners[0].time, "Ad ends in 0:58");
  }
  player.adCountdown.textContent = "Ad 2 of 3 : (0:41)";
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:41");
  assert.strictEqual(stream.muted, true);
  player.adCountdown.textContent = ""; // its ad over: Mor's own count, run out by now
  t.clock.ahead = 34000; // (past the moment its label may be gone for)
  t.intervals[2]();
  assert.notStrictEqual(t.banners[0].time, "Ad ends in 0:41");
  await t.say({ type: "ads", banner: null, until: 0, cover: null });
  t.clock.ahead = 120000;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
});

test("Twitch's own count keeps the ad covered when it plays on past Mor's count, never at 0:00", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  const player = stream.closest();
  player.adCountdown = { textContent: "Ad (0:20)" };
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() } });
  t.clock.ahead = 40000; // a long stall, then the ad plays on: Mor's count ran out, Twitch's hasn't
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: -3000, at: Date.now() + 40000 } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:20");
  player.adCountdown.textContent = "Ad (0:00)"; // its label lingering at the end, the stream back
  t.clock.ahead = 43000; // (Mor's own count's margin past its end)
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
});

test("Twitch's own count gone a moment doesn't switch the cover to Mor's count and back", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  const player = stream.closest();
  player.adCountdown = { textContent: "Ad 1 of 3 : (0:50)" };
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:50");
  player.adCountdown = null; // (between its ads)
  t.clock.ahead = 1000;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:49", "counted on by the clock");
  player.adCountdown = { textContent: "Ad 2 of 3 : (0:49)" };
  t.clock.ahead = 1500;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:49");
});

test("Twitch's own count gone at a break's end leaves no black over the stream", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  const player = stream.closest();
  player.adCountdown = { textContent: "Ad (0:30)" };
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() } });
  t.clock.ahead = 28000;
  player.adCountdown.textContent = "Ad (0:02)";
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:02");
  player.adCountdown = null; // the stream back, still told a while
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: -2000, at: Date.now() + 28000 } });
  t.clock.ahead = 29000;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:01");
  t.clock.ahead = 31500; // (Twitch's held count over, and Mor's own margin)
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
});

test("Twitch's own count out, Mor's longer count isn't taken up again", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  const player = stream.closest();
  player.adCountdown = { textContent: "Ad (0:20)" };
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 19000, at: Date.now() } });
  t.clock.ahead = 19000;
  player.adCountdown.textContent = "Ad (0:01)";
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:01");
  player.adCountdown.textContent = "Ad (0:00)";
  t.clock.ahead = 20000;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null, "not Mor's own 0:02");
  assert.strictEqual(stream.muted, false);
});

test("Twitch's count, seen going down, ends the cover at 0:00 even with Mor's own count further", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  const player = stream.closest();
  player.adCountdown = { textContent: "Ad (0:15)" };
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 45000, at: Date.now() } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:15");
  t.clock.ahead = 15000;
  player.adCountdown.textContent = "Ad (0:00)";
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
});

test("Twitch's ad label keeps the cover after the ad is told off, a minute past Mor's count at most", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  const player = stream.closest();
  player.adCountdown = { textContent: "Ad (0:15)" };
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 12000, at: Date.now() } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:15");
  await t.say({ type: "ads", banner: null, until: 0, cover: null }); // no longer told, its label still up
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:15", "a player standing still on the ad keeps it up");
  t.clock.ahead = 76000; // a minute past Mor's own count: a label left standing over the stream
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
});

test("once Twitch's ad label has been seen, an ad its player doesn't play isn't covered, and is the moment it does", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  const player = stream.closest();
  player.adCountdown = { textContent: "Ad (0:20)" }; // a first break, played: covered by Twitch's word
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 18000, at: Date.now() } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:20");
  player.adCountdown = null;
  await t.say({ type: "ads", banner: null, until: 0, cover: null });
  t.clock.ahead = 120000;
  t.intervals[2]();
  assert.strictEqual(t.banners[0].time, null);
  // a second break in the playlist, Twitch's player skipping it: the stream plays on, not covered
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 30000, at: Date.now() + 120000 } });
  assert.strictEqual(t.banners[0].time, null);
  assert.strictEqual(stream.muted, false);
  assert.ok(t.notes.some((m) => m.type === "media-note" && /not playing it: not covered/.test(m.text)));
  // its player reaches an ad: covered at once, not at the next look
  player.adCountdown = { textContent: "Ad (0:15)" };
  t.mutate();
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:15");
  assert.strictEqual(stream.muted, true);
});

test("before Twitch's ad label has been seen on the page, the playlist's ad is covered", async () => {
  const t = load();
  const stream = t.video("stream", 1200);
  t.videos.push(stream);
  await t.say({ type: "ads", banner: null, until: 0, cover: { channel: "someone", endsInMs: 24000, at: Date.now() } });
  assert.strictEqual(t.banners[0].time, "Ad ends in 0:27");
  assert.strictEqual(stream.muted, true);
});
