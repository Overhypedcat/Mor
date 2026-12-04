// The background against a fake Firefox: the helper's connection, the music filter's routing, and the 1440p
// unlock's decisions (which playlist the player gets, which requests go through the tunnel, when they stop).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Playlists = require("./playlists.js");

const MASTER_DIRECT = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080,FRAME-RATE=60.000,IVS-NAME="1080p60"
https://a/1080`;
const MASTER_TUNNEL = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=2560x1440,FRAME-RATE=60.000,IVS-NAME="1440p60"
https://b/1440
#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080,FRAME-RATE=60.000,IVS-NAME="1080p60"
https://b/1080`;

function event() {
  const listeners = [];
  return { listeners, addListener: (fn) => listeners.push(fn),
    removeListener: (fn) => { if (listeners.includes(fn)) listeners.splice(listeners.indexOf(fn), 1); },
    fire: (...a) => listeners.slice().map((fn) => fn(...a)) };
}

function fakePort(name, sender) {
  const port = { name, sender, sent: [], onMessage: event(), onDisconnect: event(),
    postMessage: (m) => port.sent.push(m), disconnect: () => { port.disconnected = true; } };
  return port;
}

function load({ cookie = "tok", nativeFails = false, nativeMissing = false } = {}) {
  const opened = [];
  const natives = [];
  const filters = [];
  const reloaded = [];
  const stored = {};
  const browser = {
    storage: { local: { get: async () => ({ ...stored }), set: async (v) => Object.assign(stored, v) },
      onChanged: event() },
    runtime: {
      onConnect: event(), onMessage: event(), onInstalled: event(), getURL: (p) => `moz-extension://x/${p}`,
      connectNative: () => {
        if (nativeFails) throw new Error("No such native application mor_helper");
        const port = fakePort("native");
        natives.push(port);
        // as Firefox does it: the port opens, then closes at once saying why
        if (nativeMissing) setTimeout(() => port.onDisconnect.fire({ error: { message: "No such native application mor_helper" } }), 1);
        return port;
      },
    },
    tabs: { onRemoved: event(), onUpdated: event(), reload: async (id) => {
        reloaded.push(id);
        if (!reloaded.held) {
          Promise.resolve().then(() => {
            browser.tabs.onUpdated.fire(id, { status: "loading" });
            browser.tabs.onUpdated.fire(id, { status: "complete" });
          });
        }
      },
      create: async (props) => opened.push(props.url),
      get: async (id) => ({ id, cookieStoreId: "firefox-default" }) },
    cookies: { get: async () => (cookie ? { value: cookie } : null) },
    webRequest: {
      onBeforeRequest: event(), onHeadersReceived: event(),
      filterResponseData: () => {
        const f = { written: [], write: (d) => f.written.push(d), close: () => { f.closed = true; } };
        filters.push(f);
        return f;
      },
    },
    proxy: { onRequest: event(), onError: event() },
  };
  // the background's waits (letting the helper go, an unlock's longest wait) never hold the tests open
  const unrefTimeout = (fn, ms) => { const t = setTimeout(fn, ms); t.unref(); return t; };
  const context = { browser, console, setTimeout: unrefTimeout, clearTimeout, Date, URL, TextDecoder, TextEncoder, btoa, atob,
    Promise, Error, AbortController, fetch: (url, init) => api.fetch(url, init) };
  vm.createContext(context);
  for (const file of ["../lib/shared.js", "../lib/hls.js", "../background/adblock.js", "../background/main.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, file), "utf8"), context, { filename: file });
  }
  const api = {
    browser, natives, filters, reloaded, stored, context, opened,
    tab(id, channel) {
      const port = fakePort("mor-tab", { tab: { id } });
      browser.runtime.onConnect.fire(port);
      port.onMessage.fire({ type: "page", channel, hevc: true });
      return port;
    },
    helperSays(message) { natives.at(-1).onMessage.fire(message); },
    ask(message) { return browser.runtime.onMessage.listeners[0](message); },
    usher(tabId, channel) {
      return browser.webRequest.onBeforeRequest.listeners[0]({ url: `https://usher.ttvnw.net/api/v2/channel/hls/${channel}.m3u8?x=1`,
        tabId, requestId: "r" + tabId, cookieStoreId: "firefox-default" });
    },
    route(tabId, url) { return browser.proxy.onRequest.listeners[0]({ tabId, url }); },
    // a live playlist the tab's player asks for: -> its response filter, or null when it isn't looked at
    playlist(tabId, url) {
      const before = filters.length;
      browser.webRequest.onBeforeRequest.listeners[2]({ url, tabId, requestId: "p" + filters.length });
      return filters.length > before ? filters.at(-1) : null;
    },
    fetched: [],
    fetch: async (url) => { throw new Error(`no answer for ${url}`); },
  };
  return api;
}

// objects made inside the background's sandbox have its prototypes: compared as plain data
const plain = (x) => JSON.parse(JSON.stringify(x));
const same = (actual, expected) => assert.deepStrictEqual(plain(actual), plain(expected));

// what a tab was told, without the player row's state updates and the ad blocker's banner in between
const told = (port) => port.sent.filter((m) => m.type !== "state" && m.type !== "ads");

const tick = () => new Promise((r) => setTimeout(r, 5));

async function answerUnlock(m, master, extra = {}) {
  await tick();
  const ask = m.natives.at(-1).sent.find((x) => x.type === "unlock");
  m.helperSays({ type: "unlock", id: ask.id, master, port: 5555, server: "wg-NL-FREE-1", error: master ? null : "No VPN server answered", ...extra });
  return ask;
}

async function finish(filter, text) {
  filter.ondata({ data: new TextEncoder().encode(text).buffer });
  await filter.onstop();
  return new TextDecoder().decode(filter.written[0]);
}

test("a stream with more through the VPN gets the tunnel's playlist, and its video goes through the tunnel", async () => {
  const m = load();
  m.tab(1, "someone");
  m.usher(1, "someone");
  const ask = await answerUnlock(m, MASTER_TUNNEL);
  same([ask.channel, ask.token], ["someone", "tok"]);
  const played = await finish(m.filters[0], MASTER_DIRECT);
  assert.strictEqual(played, MASTER_TUNNEL);
  same(m.route(1, "https://euc1.playlist.ttvnw.net/v1/playlist/x"),
    { type: "socks", host: "127.0.0.1", port: 5555, proxyDNS: true });
  assert.strictEqual(m.route(1, "https://usher.ttvnw.net/api/v2/channel/hls/x.m3u8").type, "direct");
  assert.strictEqual(m.route(2, "https://euc1.playlist.ttvnw.net/v1/playlist/x").type, "direct"); // other tabs
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  same({ ...state.tab.unlock }, { via: true, server: "wg-NL-FREE-1", extra: ["1440p60"] });
});

test("nothing more through the VPN: Twitch's own playlist, nothing tunneled, the tunnel let go", async () => {
  const m = load();
  m.tab(1, "someone");
  m.usher(1, "someone");
  await answerUnlock(m, MASTER_DIRECT);
  const played = await finish(m.filters[0], MASTER_DIRECT);
  assert.strictEqual(played, MASTER_DIRECT);
  assert.strictEqual(m.route(1, "https://euc1.playlist.ttvnw.net/v1/playlist/x").type, "direct");
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(state.tab.unlock.nothingLocked, true);
});

test("a failed ask plays the stream normally and says why", async () => {
  const m = load();
  m.tab(1, "someone");
  m.usher(1, "someone");
  await answerUnlock(m, null);
  assert.strictEqual(await finish(m.filters[0], MASTER_DIRECT), MASTER_DIRECT);
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(state.tab.unlock.error, "No VPN server answered");
});

test("without a Twitch login nothing is asked, and the hub says what's needed", async () => {
  const m = load({ cookie: null });
  m.tab(1, "someone");
  m.usher(1, "someone");
  await tick();
  assert.strictEqual(await finish(m.filters[0], MASTER_DIRECT), MASTER_DIRECT);
  assert.ok(!m.natives.some((p) => p.sent.some((x) => x.type === "unlock")));
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.match(state.tab.unlock.error, /^Not logged in \| Log in to Twitch/);
});

test("leaving the channel takes the tab off the tunnel; the last one off stops it", async () => {
  const m = load();
  m.tab(1, "someone");
  m.usher(1, "someone");
  await answerUnlock(m, MASTER_TUNNEL);
  await finish(m.filters[0], MASTER_DIRECT);
  m.browser.tabs.onUpdated.fire(1, { url: "https://www.twitch.tv/someone?x=1" }); // same channel: stays
  assert.strictEqual(m.route(1, "https://a.hls.ttvnw.net/v1/segment/x").type, "socks");
  m.browser.tabs.onUpdated.fire(1, { url: "https://www.twitch.tv/directory" });
  assert.strictEqual(m.route(1, "https://a.hls.ttvnw.net/v1/segment/x").type, "direct");
  assert.ok(m.natives.at(-1).sent.some((x) => x.type === "tunnel-stop"));
});

test("a page going away doesn't take the next page's stream off the tunnel", async () => {
  const m = load();
  const old = m.tab(1, null);
  m.tab(1, "someone");
  m.usher(1, "someone");
  await answerUnlock(m, MASTER_TUNNEL);
  await finish(m.filters[0], MASTER_DIRECT);
  old.onDisconnect.fire();
  assert.strictEqual(m.route(1, "https://a.hls.ttvnw.net/v1/segment/x").type, "socks");
});

test("switching the unlock off takes tabs off the tunnel and starts their streams again", async () => {
  const m = load();
  m.tab(1, "someone");
  m.usher(1, "someone");
  await answerUnlock(m, MASTER_TUNNEL);
  await finish(m.filters[0], MASTER_DIRECT);
  const state = await m.ask({ type: "toggle-unlock", tabId: 1 });
  assert.strictEqual(state.unlockOn, false);
  assert.strictEqual(m.route(1, "https://a.hls.ttvnw.net/v1/segment/x").type, "direct");
  same(m.reloaded, [1]);
  assert.strictEqual(m.stored.unlock, false);
});

test("the music filter: off for every channel at first, switched on per channel and kept", async () => {
  const m = load();
  const port = m.tab(1, "someone");
  same(told(port).at(-1), { type: "filter", on: false });
  const other = m.tab(2, "someone_else");
  let state = await m.ask({ type: "toggle-filter", tabId: 1 });
  assert.strictEqual(state.tab.filterOn, true);
  same(m.stored.filterOn, ["someone"]);
  same(told(port).at(-1), { type: "filter", on: true });
  same(told(other).at(-1), { type: "filter", on: false }); // other channels stay off
  state = await m.ask({ type: "toggle-filter", tabId: 1 });
  assert.strictEqual(state.tab.filterOn, false);
  same(m.stored.filterOn, []);
});

test("the hub opened on another tab shows the Twitch tab Mor is filtering, which keeps going there", async () => {
  const m = load();
  m.tab(1, "idle_channel");
  const port = m.tab(2, "someone");
  await m.ask({ type: "toggle-filter", tabId: 2 });
  port.onMessage.fire({ type: "filter-start", sid: "s1" });
  const elsewhere = 99; // a tab that isn't Twitch
  let state = await m.ask({ type: "hub-state", tabId: elsewhere });
  assert.strictEqual(state.tabId, 2);
  assert.strictEqual(state.tab.channel, "someone");
  assert.strictEqual(state.tab.filterOn, true);
  assert.strictEqual(await m.ask({ type: "retry", tabId: elsewhere }), true);
  same(m.natives.at(-1).sent.at(-1), { type: "retry", sid: "s1" });
  state = await m.ask({ type: "hub-state", tabId: 1 }); // opened on a Twitch tab: that one
  assert.strictEqual(state.tab.channel, "idle_channel");
});

test("the player's retry button reaches the helper", async () => {
  const m = load();
  const port = m.tab(1, "someone");
  await m.ask({ type: "toggle-filter", tabId: 1 });
  port.onMessage.fire({ type: "filter-start", sid: "s1" });
  port.onMessage.fire({ type: "retry", sid: "s1" });
  same(m.natives.at(-1).sent.at(-1), { type: "retry", sid: "s1" });
  assert.ok(port.sent.filter((x) => x.type === "state").at(-1).filter.retryAt > Date.now());
});

test("the hub's retry, with the tab's sound not started: the tab tries its start again", async () => {
  const m = load();
  const port = m.tab(1, "someone");
  await m.ask({ type: "toggle-filter", tabId: 1 });
  assert.strictEqual(await m.ask({ type: "retry", tabId: 1 }), false); // nothing started, nothing wrong: no retry
  port.onMessage.fire({ type: "audio", problem: "No sound output | Firefox couldn't start Mor's sound" });
  assert.strictEqual(await m.ask({ type: "retry", tabId: 1 }), true);
  same(told(port).at(-1), { type: "start-again" });
});

test("the music filter: the tab's sound to the helper, the helper's news to the tab", async () => {
  const m = load();
  const port = m.tab(1, "someone");
  await m.ask({ type: "toggle-filter", tabId: 1 });
  same(told(port).at(-1), { type: "filter", on: true });
  port.onMessage.fire({ type: "filter-start", sid: "s1" });
  const native = m.natives.at(-1);
  same(native.sent.at(-1), { type: "filter-start", sid: "s1" });
  port.onMessage.fire({ type: "heard", sid: "s1", samples: new Float32Array([0.5, -0.5]) });
  const heard = native.sent.at(-1);
  assert.strictEqual(heard.type, "heard");
  same(Array.from(new Float32Array(Uint8Array.from(Buffer.from(heard.data, "base64")).buffer)), [0.5, -0.5]);
  m.helperSays({ type: "status", sid: "s1", line: "step Removing A - B" });
  m.helperSays({ type: "status", sid: "s1", line: "filtering" });
  m.helperSays({ type: "copy", sid: "s1", copy: "v", part: 0, parts: 1, length: 1, data: "AAAAAA==" });
  m.helperSays({ type: "playing", sid: "s1", seq: 1, playing: { key: "k", title: "B", artist: "A", copy: "v", offset: 0, round: 0 } });
  m.helperSays({ type: "status", sid: "other", line: "problem not for this tab" });
  same(told(port).slice(-2).map((x) => x.type), ["copy", "playing"]);
  // the player's row hears each change
  same(port.sent.filter((x) => x.type === "state").at(-1).filter.state, "filtering");
  const after = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(after.tab.filter.state, "filtering");
  assert.strictEqual(after.tab.filter.step, "Removing A - B");
  assert.strictEqual(after.tab.filter.playing, "A - B");
  assert.strictEqual(after.tab.filter.problem, null);
  assert.strictEqual(await m.ask({ type: "retry", tabId: 1 }), true);
  same(native.sent.at(-1), { type: "retry", sid: "s1" });
  port.onMessage.fire({ type: "filter-stop", sid: "s1" });
  same(native.sent.at(-1), { type: "filter-stop", sid: "s1" });
});

test("a helper that isn't installed is said in words the user can act on", async () => {
  const m = load({ nativeFails: true });
  const port = m.tab(1, "someone");
  port.onMessage.fire({ type: "filter-start", sid: "s1" });
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.match(state.helper.error, /Mor needs its helper on this PC: click Mor's button in the toolbar/);
  assert.strictEqual(state.helper.missing, true); // the hub shows how to set it up
  assert.match(state.tab.filter.problem, /^Helper missing \| Mor needs its helper/); // and the player says so
});

test("a helper that stops is told to each tab using it", async () => {
  const m = load();
  const port = m.tab(1, "someone");
  await m.ask({ type: "toggle-filter", tabId: 1 });
  port.onMessage.fire({ type: "filter-start", sid: "s1" });
  m.helperSays({ type: "hello", version: "0.1.0", tunnel: true, javascript: true, servers: [] });
  m.natives.at(-1).onDisconnect.fire({ error: { message: "crashed" } });
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(state.helper.error, "Mor's helper stopped: crashed");
  assert.strictEqual(state.tab.filter.problem, "Helper stopped | Mor's helper stopped: crashed");
  same(told(port).at(-1), { type: "filter", on: true, restart: true }); // once, with a fresh helper
});

test("servers are asked of the helper and its answer handed to the hub", async () => {
  const m = load();
  const reply = m.ask({ type: "server-add", name: "a.conf", text: "x" });
  await tick();
  same(m.natives.at(-1).sent.at(-1), { type: "server-add", name: "a.conf", text: "x" });
  m.helperSays({ type: "servers", servers: ["a"], inUse: null, error: null });
  same((await reply).servers, ["a"]);
});

test("an ad blocker's backup playlists pass straight through, never held up or swapped", async () => {
  const m = load();
  m.tab(1, "someone");
  m.usher(1, "someone");
  await answerUnlock(m, MASTER_TUNNEL);
  await finish(m.filters[0], MASTER_DIRECT);
  const asks = m.natives.at(-1).sent.filter((x) => x.type === "unlock").length;
  const backup = m.usher(1, "someone"); // vaft asking for an ad-free copy of the same stream
  same(backup, {});
  // (Mor's own ad blocker reads it, to know the stream's qualities)
  assert.strictEqual(await finish(m.filters[1], MASTER_DIRECT), MASTER_DIRECT); // Twitch's answer goes to it untouched
  assert.strictEqual(m.natives.at(-1).sent.filter((x) => x.type === "unlock").length, asks);
  assert.strictEqual(m.route(1, "https://a.hls.ttvnw.net/v1/segment/x").type, "socks"); // still unlocked
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(state.tab.unlock.via, true); // no error shown
});

test("a new page in the tab decides its stream afresh", async () => {
  const m = load();
  m.tab(1, "someone");
  m.usher(1, "someone");
  await answerUnlock(m, MASTER_DIRECT);
  await finish(m.filters[0], MASTER_DIRECT);
  m.browser.webRequest.onBeforeRequest.listeners[1]({ tabId: 1, url: "https://www.twitch.tv/someone", type: "main_frame" });
  m.usher(1, "someone");
  assert.strictEqual(m.filters.length, 2);
});

test("installed without its helper: the setup page opens by itself, once", async () => {
  const m = load({ nativeMissing: true });
  m.browser.runtime.onInstalled.fire({ reason: "install" });
  await tick();
  assert.deepStrictEqual(m.opened, ["moz-extension://x/hub/hub.html?page"]);
  const state = await m.ask({ type: "hub-state", tabId: null });
  assert.strictEqual(state.helper.missing, true);
  // the hub's "Check again" tries once more: still missing, no second page
  await m.ask({ type: "helper-check", tabId: null });
  await tick();
  assert.strictEqual(m.opened.length, 1);
});

test("an update, or a helper that's there, opens nothing", async () => {
  const m = load({ nativeMissing: true });
  m.browser.runtime.onInstalled.fire({ reason: "update" });
  await tick();
  assert.deepStrictEqual(m.opened, []);
  const n = load();
  n.browser.runtime.onInstalled.fire({ reason: "install" });
  n.helperSays({ type: "hello", version: "1.0.1", tunnel: true, javascript: true, servers: [] });
  await tick();
  assert.deepStrictEqual(n.opened, []);
  assert.strictEqual((await n.ask({ type: "hub-state", tabId: null })).helper.missing, false);
});

// the ad blocker

const USHER = "https://usher.ttvnw.net/api/v2/channel/hls/someone.m3u8?x=1";
const OWN_1080 = "https://euc1.playlist.ttvnw.net/v1/playlist/own-1080.m3u8";
const OTHER_1080 = "https://euc1.playlist.ttvnw.net/v1/playlist/site-1080.m3u8";

// A tab watching a stream with the unlock off, and Twitch answering the ad blocker's asks for the stream as the
// 'site' player type with an ad-free one.
async function watching() {
  const m = load();
  await m.ask({ type: "toggle-unlock", tabId: 1 });
  const port = m.tab(1, "someone");
  m.fetch = async (url, init) => {
    m.fetched.push(`${init.method} ${url}`);
    const answer = (text, status = 200) => ({ status, text: async () => text });
    if (init.method === "POST" && init.body.includes('"playerType":"site"')) {
      return answer(JSON.stringify({ data: { streamPlaybackAccessToken: { value: "v", signature: "sig-site" } } }));
    }
    if (url.includes("sig=sig-site")) return answer(Playlists.master(OTHER_1080));
    if (url === OTHER_1080) return answer(Playlists.media("site", 101, "llll", false));
    return answer("no", 403);
  };
  m.usher(1, "someone");
  await finish(m.filters.at(-1), Playlists.master(OWN_1080));
  return { m, port };
}

test("the ad blocker: a playlist without ads goes to the player as Twitch sent it", async () => {
  const { m, port } = await watching();
  const text = Playlists.media("n", 100, "llll", false);
  const filter = m.playlist(1, OWN_1080);
  assert.strictEqual(await finish(filter, text), text);
  same(m.fetched, []);
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(state.adblockOn, true); // on from the start
  assert.strictEqual(state.ads.activity, "No ads so far");
  same(port.sent.filter((x) => x.type === "ads").at(-1), { type: "ads", banner: null, until: 0 });
});

test("the ad blocker: an ad stitched into the stream is replaced by the ad-free stream, and the tab shows the banner", async () => {
  const { m, port } = await watching();
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 100, "llll", false));
  const served = await finish(m.playlist(1, OWN_1080), Playlists.media("n", 102, "llaa", true));
  assert.ok(served.includes(Playlists.segment("site", 104)));
  assert.ok(!served.includes("/ads/") && !served.includes("stitched-ad"));
  assert.ok(m.fetched.some((x) => x.startsWith("POST https://gql.twitch.tv/gql")));
  assert.ok(m.fetched.includes(`GET ${OTHER_1080}`));
  const told = port.sent.filter((x) => x.type === "ads").at(-1);
  assert.strictEqual(told.banner, "Blocking ads (1080p)");
  assert.ok(told.until > Date.now());
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(state.ads.activity, "Blocking ads (1080p)");
  const log = await m.ask({ type: "adblock-log" });
  assert.ok(log.some((line) => line.includes("tab 1") && line.includes("Serving site 1920x1080 instead")));
});

test("the ad blocker: no ad-free stream to be had is said in the hub, and the ad is cut out", async () => {
  const { m } = await watching();
  m.fetch = async () => ({ status: 403, text: async () => "no" });
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 100, "llll", false));
  const served = await finish(m.playlist(1, OWN_1080), Playlists.media("n", 102, "llaa", true));
  assert.ok(served.includes(Playlists.segment("n", 103)) && !served.includes("/ads/"));
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  const [short, story] = state.ads.problem.split(" | ");
  assert.strictEqual(short, "No ad-free stream");
  assert.match(story, /no access token/);
});

test("the ad blocker: what isn't a playlist, Mor's own asks and other files are left alone", async () => {
  const { m } = await watching();
  assert.strictEqual(await finish(m.playlist(1, OWN_1080), "Forbidden"), "Forbidden"); // Twitch saying no
  assert.strictEqual(m.playlist(-1, OWN_1080), null); // the ad blocker's own ask for an ad-free stream
  assert.strictEqual(m.playlist(1, "https://cdn.ttvnw.net/thumbnails/list.m3u8"), null); // not a live playlist
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(state.ads.problem, null);
});

test("the ad blocker: a playlist that can't be worked on goes to the player as it is, and the hub says why", async () => {
  const { m } = await watching();
  vm.runInContext("MorHls.parseMedia = () => { throw new Error('odd playlist'); };", m.context);
  const text = Playlists.media("n", 100, "llll", false);
  assert.strictEqual(await finish(m.playlist(1, OWN_1080), text), text);
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(state.ads.problem, "Ad blocker failed | A playlist couldn't be worked on, ads may play: odd playlist");
});

test("the ad blocker: a live playlist at an address Mor doesn't know is said, as ads may play there", async () => {
  const { m } = await watching();
  assert.strictEqual(m.playlist(1, "https://usher.ttvnw.net/api/v9/live/someone.m3u8"), null);
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.match(state.ads.problem, /^Needs an update \| .*usher\.ttvnw\.net\/api\/v9\/live\/someone\.m3u8$/);
});

test("the ad blocker: Twitch's ad server is refused, and a rewritten playlist loses its stated length", async () => {
  const { m } = await watching();
  same(m.browser.webRequest.onBeforeRequest.listeners[3]({ url: "https://edge.ads.twitch.tv/ads", tabId: 1 }), { cancel: true });
  const headers = [{ name: "Content-Length", value: "10" }, { name: "Content-Type", value: "application/vnd.apple.mpegurl" }];
  same(m.browser.webRequest.onHeadersReceived.listeners[0]({ url: OWN_1080, tabId: 1, responseHeaders: headers }),
    { responseHeaders: [headers[1]] });
  same(m.browser.webRequest.onHeadersReceived.listeners[0]({ url: OWN_1080, tabId: -1, responseHeaders: headers }), {});
});

test("the ad blocker: switched off, nothing is looked at or refused; the switch is kept and the stream starts again", async () => {
  const { m, port } = await watching();
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 100, "llll", false));
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 102, "llaa", true));
  let state = await m.ask({ type: "toggle-adblock", tabId: 1 });
  assert.strictEqual(state.adblockOn, false);
  assert.strictEqual(state.ads, null);
  assert.strictEqual(m.stored.adblock, false);
  same(m.reloaded, [1]);
  same(port.sent.filter((x) => x.type === "ads").at(-1), { type: "ads", banner: null, until: 0 }); // its banner goes
  assert.strictEqual(m.playlist(1, OWN_1080), null);
  same(m.browser.webRequest.onBeforeRequest.listeners[3]({ url: "https://edge.ads.twitch.tv/ads", tabId: 1 }), {});
  const filters = m.filters.length;
  same(m.usher(1, "someone"), {});
  assert.strictEqual(m.filters.length, filters); // with the unlock off too, the list of qualities isn't read
  state = await m.ask({ type: "toggle-adblock", tabId: 1 });
  assert.strictEqual(state.adblockOn, true);
  same(m.reloaded, [1, 1]);
});

test("the ad blocker: a new page in the tab, or the tab closing, forgets its stream", async () => {
  const { m } = await watching();
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 100, "llll", false));
  m.browser.webRequest.onBeforeRequest.listeners[1]({ tabId: 1, url: "https://www.twitch.tv/someone", type: "main_frame" });
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(state.ads, null);
});

test("the ad blocker: for trying it out, a stream's newest segments can be made an ad", async () => {
  const { m } = await watching();
  m.browser.storage.onChanged.fire({ debugFakeAd: { newValue: 2 } }, "local");
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 96, "llll", false).replace(/,live/g, ",live"));
  const served = await finish(m.playlist(1, OWN_1080), Playlists.media("n", 98, "llll", false));
  assert.ok(served.includes(Playlists.segment("site", 104))); // the ad-free stream took over
  m.browser.storage.onChanged.fire({ debugFakeAd: {} }, "local");
  assert.ok((await finish(m.playlist(1, OWN_1080), Playlists.media("n", 100, "llll", false))).length > 0);
});

test("the ad blocker: a tab closed while its stream waits on the unlock leaves nothing behind", async () => {
  const m = load();
  m.tab(1, "someone");
  m.usher(1, "someone"); // the unlock asks the helper, which takes its time
  await tick();
  m.browser.tabs.onRemoved.fire(1);
  await answerUnlock(m, MASTER_DIRECT);
  await finish(m.filters[0], MASTER_DIRECT);
  assert.strictEqual(vm.runInContext("blockers.size", m.context), 0);
});

test("the ad blocker: a list of qualities the player gave up on is no failure", async () => {
  const { m } = await watching();
  m.usher(1, "someone");
  const filter = m.filters.at(-1);
  filter.write = () => { throw new Error("the request was cancelled"); };
  filter.ondata({ data: new TextEncoder().encode(Playlists.master(OWN_1080)).buffer });
  await filter.onstop(); // (nothing thrown)
  assert.strictEqual((await m.ask({ type: "hub-state", tabId: 1 })).ads.problem, null);
});

test("the ad blocker: switched off during an ad, every tab playing one starts its stream again", async () => {
  const { m } = await watching();
  m.tab(2, "other"); // the hub's own tab: reloaded as the one switched for
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 100, "llll", false));
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 102, "llaa", true));
  await m.ask({ type: "toggle-adblock", tabId: 2 });
  same(m.reloaded.slice().sort(), [1, 2]); // tab 1's player has the ad-free stream's numbers: it starts afresh
});

test("the ad blocker: switched off outside an ad, other tabs keep playing as they are", async () => {
  const { m } = await watching();
  m.tab(2, "other");
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 100, "llll", false));
  await m.ask({ type: "toggle-adblock", tabId: 2 });
  same(m.reloaded, [2]);
});

test("the ad blocker: the same stream's list of qualities asked for again mid-break keeps what the hub says", async () => {
  const { m } = await watching();
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 100, "llll", false));
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 102, "llaa", true));
  m.usher(1, "someone"); // another ad blocker's ask, or the player's own second one
  await finish(m.filters.at(-1), Playlists.master("https://euc1.playlist.ttvnw.net/v1/playlist/again-1080.m3u8"));
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(state.ads.activity, "Blocking ads (1080p)");
  assert.strictEqual(state.ads.banner, "Blocking ads (1080p)");
});

test("the ad blocker: a switch Firefox couldn't save is not made, and says so", async () => {
  const { m } = await watching();
  m.browser.storage.local.set = () => Promise.reject(new Error("disk full"));
  await assert.rejects(m.ask({ type: "toggle-adblock", tabId: 1 }), /couldn't save the setting \(disk full\)/);
  assert.strictEqual((await m.ask({ type: "hub-state", tabId: 1 })).adblockOn, true);
  same(m.reloaded, []);
});

test("the ad blocker: the list of qualities asked for again with the same playlists keeps their numbering", async () => {
  const { m } = await watching();
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 100, "llll", false));
  const before = vm.runInContext("[...blockers.get(1).sessionsByVariant.values()][0]", m.context);
  m.usher(1, "someone");
  await finish(m.filters.at(-1), Playlists.master(OWN_1080));
  const after = vm.runInContext("[...blockers.get(1).sessionsByVariant.values()][0]", m.context);
  assert.strictEqual(after, before);
});

test("the ad blocker: a request of a tab that has closed leaves no blocker behind", async () => {
  const { m } = await watching();
  m.browser.tabs.onRemoved.fire(1);
  m.browser.tabs.get = async () => { throw new Error("Invalid tab ID: 1"); };
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 100, "llll", false));
  await tick();
  assert.strictEqual(vm.runInContext("blockers.size", m.context), 0);
});

test("the ad blocker: switched off while an ad is only marked, other tabs keep playing as they are", async () => {
  const { m } = await watching();
  m.tab(2, "other");
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 100, "llll", false));
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 102, "llll", true)); // markers, no ad in the video
  await m.ask({ type: "toggle-adblock", tabId: 2 });
  same(m.reloaded, [2]);
});

test("the ad blocker: its switch is answered only once the stream's page has loaded again", async () => {
  const { m } = await watching();
  m.reloaded.held = true; // the page takes its time
  let answered = false;
  const asked = m.ask({ type: "toggle-adblock", tabId: 1 }).then(() => { answered = true; });
  await tick();
  await tick();
  same(m.reloaded, [1]);
  assert.strictEqual(answered, false); // the hub keeps the switch from being pressed again meanwhile
  m.browser.tabs.onUpdated.fire(1, { status: "complete" }); // Firefox, of the page being left
  await tick();
  assert.strictEqual(answered, false);
  m.browser.tabs.onUpdated.fire(1, { status: "loading" });
  m.browser.tabs.onUpdated.fire(1, { status: "complete" });
  await asked;
  assert.strictEqual(answered, true);
});

test("the ad blocker: the hub tells of a stream playing on with no channel page open", async () => {
  const { m } = await watching();
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 100, "llll", false));
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 102, "llaa", true));
  m.tab(1, null); // Twitch's front page, the stream in the small player
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(state.ads.banner, "Blocking ads (1080p)");
  // asked from a tab that isn't Twitch's: no channel page anywhere, so the stream playing on is the one told of
  assert.strictEqual((await m.ask({ type: "hub-state", tabId: 9 })).ads.banner, "Blocking ads (1080p)");
  // with a channel page open the hub is about that one, and its ad blocker line too
  m.tab(2, "other");
  assert.strictEqual((await m.ask({ type: "hub-state", tabId: 9 })).ads, null);
});

test("the ad blocker: switched off after a blocked break, a tab still on the ad-free stream's numbers starts again", async () => {
  const { m } = await watching();
  m.tab(2, "other");
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 100, "llll", false));
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 102, "llaa", true));
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 110, "llll", false));
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 112, "llll", false)); // two clean: the break is over
  assert.strictEqual((await m.ask({ type: "hub-state", tabId: 1 })).ads.breaks, 1);
  await m.ask({ type: "toggle-adblock", tabId: 2 });
  same(m.reloaded.slice().sort(), [1, 2]);
});

test("the ad blocker: switching goes on when a tab can't be started again, and leaves no listener behind", async () => {
  const { m } = await watching();
  const before = m.browser.tabs.onUpdated.listeners.length;
  m.browser.tabs.reload = async () => { throw new Error("Invalid tab ID"); };
  const state = await m.ask({ type: "toggle-adblock", tabId: 1 });
  assert.strictEqual(state.adblockOn, false);
  assert.strictEqual(m.browser.tabs.onUpdated.listeners.length, before);
});

test("the ad blocker: a failed save doesn't undo a later press", async () => {
  const { m } = await watching();
  const set = m.browser.storage.local.set;
  let fail;
  m.browser.storage.local.set = () => new Promise((resolve, reject) => { fail = reject; });
  const first = m.ask({ type: "toggle-adblock", tabId: 1 }).catch((error) => error); // on -> off, its save hangs
  await tick();
  m.browser.storage.local.set = set;
  const second = m.ask({ type: "toggle-adblock", tabId: 1 }); // pressed meanwhile (another hub): waits its turn
  await tick();
  fail(new Error("disk full"));
  assert.ok((await first) instanceof Error); // not switched: still on
  await second; // on -> off, saved
  assert.strictEqual((await m.ask({ type: "hub-state", tabId: 1 })).adblockOn, false);
});

test("the ad blocker: switched off, another tab that can't be started again is no failure", async () => {
  const { m } = await watching();
  m.tab(2, "other");
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 100, "llll", false));
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 102, "llaa", true)); // tab 1 is on an ad-free stream
  const refused = [];
  const reload = m.browser.tabs.reload;
  m.browser.tabs.reload = (id) => (id === 1 ? Promise.reject(new Error("Invalid tab ID: 1")).finally(() => refused.push(id))
    : reload(id));
  const unhandled = [];
  const note = (error) => unhandled.push(error);
  process.on("unhandledRejection", note);
  const state = await m.ask({ type: "toggle-adblock", tabId: 2 });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  process.off("unhandledRejection", note);
  same(refused, [1]);
  same(unhandled, []);
  assert.strictEqual(state.adblockOn, false);
});

test("the ad blocker and the 1440p unlock together: an ad in the unlocked stream is replaced by a copy fetched directly", async () => {
  const m = load();
  m.tab(1, "someone");
  m.fetch = async (url, init) => {
    m.fetched.push(`${init.method} ${url}`);
    const answer = (text, status = 200) => ({ status, text: async () => text });
    if (init.method === "POST" && init.body.includes('"playerType":"site"')) {
      return answer(JSON.stringify({ data: { streamPlaybackAccessToken: { value: "v", signature: "sig-site" } } }));
    }
    if (url.includes("sig=sig-site")) return answer(Playlists.master(OTHER_1080));
    if (url === OTHER_1080) return answer(Playlists.media("site", 101, "llll", false));
    return answer("no", 403);
  };
  // the unlock swaps the tunnel's list of qualities in: 1440p (HEVC) and 1080p, at addresses of the tunnel's own
  const vpn1440 = "https://euc1.playlist.ttvnw.net/v1/playlist/vpn-1440.m3u8";
  const vpn1080 = "https://euc1.playlist.ttvnw.net/v1/playlist/vpn-1080.m3u8";
  const tunnel = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=2560x1440,CODECS="hev1.1.6.L150.90,mp4a.40.2",'
    + 'FRAME-RATE=60.000,IVS-NAME="1440p60"\n' + vpn1440 + "\n"
    + '#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2",FRAME-RATE=60.000,'
    + 'IVS-NAME="1080p60"\n' + vpn1080 + "\n";
  m.usher(1, "someone");
  await answerUnlock(m, tunnel);
  assert.strictEqual(await finish(m.filters[0], Playlists.master(OWN_1080)), tunnel);
  assert.strictEqual(m.route(1, vpn1440).type, "socks"); // the player's video goes through the tunnel

  // the ad blocker knows the stream by the tunnel's addresses, the ones the player asks for
  const clean = Playlists.media("n", 100, "llll", false);
  assert.strictEqual(await finish(m.playlist(1, vpn1440), clean), clean);
  const out = await finish(m.playlist(1, vpn1440), Playlists.media("n", 102, "llaa", true));
  assert.ok(out.includes("/site/"), out); // the ad-free copy's video in the ad's place
  assert.ok(!out.includes("stitched-ad"), out);
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(state.ads.banner, "Blocking ads (1080p)"); // the nearest quality an ordinary viewer gets
  assert.strictEqual(state.tab.unlock.via, true); // the unlock stays as it was
  // its own asks carry no tab: never through the tunnel, never looked at again
  assert.ok(m.fetched.some((line) => line.endsWith(OTHER_1080)));
  assert.strictEqual(m.route(-1, OTHER_1080).type, "direct");
  assert.strictEqual(m.playlist(-1, OTHER_1080), null);
});
