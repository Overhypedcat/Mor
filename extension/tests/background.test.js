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

function load({ cookie = "tok", nativeFails = false, nativeMissing = false, saved = {}, linux = false } = {}) {
  const opened = [];
  const natives = [];
  const filters = [];
  const reloaded = [];
  const stored = { ...saved };
  const browser = {
    storage: { local: { get: async () => ({ ...stored }), set: async (v) => Object.assign(stored, v) },
      onChanged: event() },
    runtime: {
      onConnect: event(), onMessage: event(), onInstalled: event(), getURL: (p) => `moz-extension://x/${p}`,
      getManifest: () => ({ version: "2.0.1" }),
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
      onBeforeRequest: event(), onHeadersReceived: event(), onBeforeSendHeaders: event(), onErrorOccurred: event(),
      onCompleted: event(),
      filterResponseData: () => {
        const f = { written: [], write: (d) => f.written.push(d), close: () => { f.closed = true; } };
        filters.push(f);
        return f;
      },
    },
    proxy: { onRequest: event(), onError: event() },
  };
  // the background's waits (letting the helper go, an unlock's longest wait) never hold the tests open
  const timeouts = []; // [{fn, ms, t}]: a test can run a long wait at once (laterAfter)
  const unrefTimeout = (fn, ms) => { const t = setTimeout(fn, ms); t.unref(); timeouts.push({ fn, ms, t }); return t; };
  const context = { browser, console, setTimeout: unrefTimeout, clearTimeout, Date, URL, TextDecoder, TextEncoder, btoa, atob,
    Promise, Error, AbortController, fetch: (url, init) => api.fetch(url, init) };
  const sockets = []; // Linux: the background service's WebSocket, opened or refused by the test
  if (linux) {
    context.navigator = { platform: "Linux x86_64" };
    context.WebSocket = class { constructor(url) { this.url = url; this.sent = []; sockets.push(this); }
      send(data) { this.sent.push(JSON.parse(data)); } close() { this.closed = true; } };
  }
  vm.createContext(context);
  for (const file of ["../lib/shared.js", "../lib/hls.js", "../background/adblock.js", "../background/helper-port.js", "../background/main.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, file), "utf8"), context, { filename: file });
  }
  const api = {
    browser, natives, filters, reloaded, stored, context, opened, sockets,
    tab(id, channel) {
      const port = fakePort("mor-tab", { tab: { id } });
      browser.runtime.onConnect.fire(port);
      port.onMessage.fire({ type: "page", channel, hevc: true });
      return port;
    },
    helperSays(message) { natives.at(-1).onMessage.fire(message); },
    ask(message) { return browser.runtime.onMessage.listeners[0](message); },
    // (playerType and sig: the token's, as Twitch's player puts them in the address)
    usher(tabId, channel, playerType = null, sig = null) {
      const token = (playerType ? `&token=${encodeURIComponent(JSON.stringify({ player_type: playerType }))}` : "")
        + (sig ? `&sig=${sig}` : "");
      return browser.webRequest.onBeforeRequest.listeners[0]({ url: `https://usher.ttvnw.net/api/v2/channel/hls/${channel}.m3u8?x=1${token}`,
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
    // runs the waits of ms that are still set (their timer not cleared), as if that long had passed
    laterAfter(ms) {
      for (const entry of timeouts.splice(0)) {
        if (entry.ms !== ms) { timeouts.push(entry); continue; }
        if (entry.t._destroyed) continue;
        clearTimeout(entry.t);
        entry.fn();
      }
    },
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

// The stream never waits for the VPN (user, 2026-12-19: up to 47 s black and paused): it starts on Twitch's own list
// of qualities, and when the VPN offers more, Twitch's player starts again on them.
const unlockAsks = (m) => m.natives.at(-1).sent.filter((x) => x.type === "unlock");
const startAgainAsked = (port) => port.sent.filter((x) => x.type === "start-player-again").length;

test("a stream starts at once on Twitch's own list while the VPN is asked; more found: the player starts again on it", async () => {
  const m = load();
  const port = m.tab(1, "someone");
  m.usher(1, "someone");
  assert.strictEqual(await finish(m.filters[0], MASTER_DIRECT), MASTER_DIRECT, "not held for the VPN");
  assert.strictEqual((await m.ask({ type: "hub-state", tabId: 1 })).tab.unlock.checking, true);
  assert.strictEqual(startAgainAsked(port), 0);
  await answerUnlock(m, MASTER_TUNNEL);
  await tick();
  assert.strictEqual(startAgainAsked(port), 1);
  port.onMessage.fire({ type: "player-started-again", ok: true, how: "setSrc" });
  m.usher(1, "someone", "embed", "new"); // the player started again asks for its list of qualities
  assert.strictEqual(await finish(m.filters[1], MASTER_DIRECT), MASTER_TUNNEL);
  assert.strictEqual(unlockAsks(m).length, 1, "the VPN isn't asked again");
  assert.strictEqual(m.route(1, "https://euc1.playlist.ttvnw.net/v1/playlist/x").type, "socks");
  same(m.reloaded, []);
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  same({ ...state.tab.unlock }, { via: true, server: "wg-NL-FREE-1", extra: ["1440p60"] });
  const log = await m.ask({ type: "adblock-log" });
  assert.ok(log.some((line) => /More qualities through the VPN \(wg-NL-FREE-1: 1440p60\)/.test(line)), log.join("\n"));
  assert.strictEqual(vm.runInContext("unlockedReady.size", m.context), 0, "kept for that one start only");
});

test("a player that can't be started again: the tab reloads, and its new page gets the unlocked list at once", async () => {
  const m = load();
  const port = m.tab(1, "someone");
  m.usher(1, "someone");
  await finish(m.filters[0], MASTER_DIRECT);
  await answerUnlock(m, MASTER_TUNNEL);
  await tick();
  port.onMessage.fire({ type: "player-started-again", ok: false, why: "Twitch's page isn't built the way Mor knows" });
  await tick();
  same(m.reloaded, [1]);
  m.browser.webRequest.onBeforeRequest.listeners[1]({ tabId: 1, url: "https://www.twitch.tv/someone", type: "main_frame" });
  m.usher(1, "someone");
  assert.strictEqual(await finish(m.filters[1], MASTER_DIRECT), MASTER_TUNNEL);
  assert.strictEqual(unlockAsks(m).length, 1);
  const log = await m.ask({ type: "adblock-log" });
  assert.ok(log.some((line) => /couldn't be started again on them \(Twitch's page isn't built/.test(line)), log.join("\n"));
});

test("a tab that doesn't answer the start again is reloaded too", async () => {
  const m = load();
  m.tab(1, "someone");
  m.usher(1, "someone");
  await finish(m.filters[0], MASTER_DIRECT);
  await answerUnlock(m, MASTER_TUNNEL);
  await tick();
  same(m.reloaded, []);
  m.laterAfter(3000);
  await tick();
  same(m.reloaded, [1]);
});

test("nothing more through the VPN after the start: the player isn't started again", async () => {
  const m = load();
  const port = m.tab(1, "someone");
  m.usher(1, "someone");
  await finish(m.filters[0], MASTER_DIRECT);
  await answerUnlock(m, MASTER_DIRECT);
  await tick();
  assert.strictEqual(startAgainAsked(port), 0);
  assert.strictEqual(m.route(1, "https://euc1.playlist.ttvnw.net/v1/playlist/x").type, "direct");
  assert.strictEqual((await m.ask({ type: "hub-state", tabId: 1 })).tab.unlock.nothingLocked, true);
});

test("a tab gone to another channel before the VPN answered isn't started again, nor put on the tunnel", async () => {
  const m = load();
  const port = m.tab(1, "someone");
  m.usher(1, "someone");
  await finish(m.filters[0], MASTER_DIRECT);
  m.browser.tabs.onUpdated.fire(1, { url: "https://www.twitch.tv/other" });
  port.onMessage.fire({ type: "page", channel: "other", hevc: true }); // (the page says so too)
  await answerUnlock(m, MASTER_TUNNEL);
  await tick();
  assert.strictEqual(startAgainAsked(port), 0);
  assert.strictEqual((await m.ask({ type: "hub-state", tabId: 1 })).tab.unlock, null, "the hub says nothing of the old channel's answer");
  assert.strictEqual(m.route(1, "https://euc1.playlist.ttvnw.net/v1/playlist/x").type, "direct");
});

test("a small player of another channel asking meanwhile doesn't stop the main stream's switch, nor get held", async () => {
  const m = load();
  const port = m.tab(1, "someone");
  m.usher(1, "someone");
  await finish(m.filters[0], MASTER_DIRECT);
  m.usher(1, "other"); // (a second player in the tab: it waits for the VPN, as before)
  await answerUnlock(m, MASTER_TUNNEL); // the main stream's answer
  await tick();
  assert.strictEqual(startAgainAsked(port), 1);
});

test("the page reloaded while the VPN was asked: only the newest start switches, once", async () => {
  const m = load();
  const port = m.tab(1, "someone");
  m.usher(1, "someone");
  await finish(m.filters[0], MASTER_DIRECT);
  m.browser.webRequest.onBeforeRequest.listeners[1]({ tabId: 1, url: "https://www.twitch.tv/someone", type: "main_frame" });
  m.usher(1, "someone");
  await finish(m.filters[1], MASTER_DIRECT);
  const asks = unlockAsks(m);
  m.helperSays({ type: "unlock", id: asks[0].id, master: MASTER_TUNNEL, port: 5555, server: "wg-NL-FREE-1", error: null });
  await tick();
  assert.strictEqual(startAgainAsked(port), 0, "the old page's answer doesn't switch the new page's player");
  m.helperSays({ type: "unlock", id: asks[1].id, master: MASTER_TUNNEL, port: 5555, server: "wg-NL-FREE-1", error: null });
  await tick();
  assert.strictEqual(startAgainAsked(port), 1);
  assert.strictEqual(m.route(1, "https://euc1.playlist.ttvnw.net/v1/playlist/x").type, "socks");
});

test("a channel opened inside Twitch's page starts at once even before Mor's page script has said so", async () => {
  const m = load();
  m.tab(1, "someone");
  m.browser.tabs.onUpdated.fire(1, { url: "https://www.twitch.tv/other" }); // (the page says it within 500 ms)
  m.usher(1, "other");
  assert.strictEqual(await finish(m.filters[0], MASTER_DIRECT), MASTER_DIRECT, "not held for the VPN");
});

test("a player embedded in another site (no channel page) still waits for the VPN and gets its list", async () => {
  const m = load();
  m.tab(1, null);
  m.usher(1, "someone");
  await answerUnlock(m, MASTER_TUNNEL);
  assert.strictEqual(await finish(m.filters[0], MASTER_DIRECT), MASTER_TUNNEL);
});

test("more found during an ad break: the player starts again at once, its feeds to be asked again through the VPN", async () => {
  const m = load();
  const port = m.tab(1, "someone");
  m.usher(1, "someone");
  await finish(m.filters[0], MASTER_DIRECT);
  vm.runInContext("var routed = []; blockers.set(1, { inBreak: () => true, routeChanged: (c) => routed.push(c), "
    + "process: async () => {}, report() {} });", m.context);
  await answerUnlock(m, MASTER_TUNNEL);
  await tick();
  assert.strictEqual(startAgainAsked(port), 1, "not held for the break's end");
  assert.strictEqual(vm.runInContext("routed.join()", m.context), "someone");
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

test("leaving the channel takes the tab off the tunnel; the last one off stops it a minute later", async () => {
  const m = load();
  m.tab(1, "someone");
  m.usher(1, "someone");
  await answerUnlock(m, MASTER_TUNNEL);
  await finish(m.filters[0], MASTER_DIRECT);
  m.browser.tabs.onUpdated.fire(1, { url: "https://www.twitch.tv/someone?x=1" }); // same channel: stays
  assert.strictEqual(m.route(1, "https://a.hls.ttvnw.net/v1/segment/x").type, "socks");
  m.browser.tabs.onUpdated.fire(1, { url: "https://www.twitch.tv/directory" });
  assert.strictEqual(m.route(1, "https://a.hls.ttvnw.net/v1/segment/x").type, "direct");
  assert.ok(!m.natives.at(-1).sent.some((x) => x.type === "tunnel-stop"), "kept up for the next channel");
  m.laterAfter(60000);
  assert.ok(m.natives.at(-1).sent.some((x) => x.type === "tunnel-stop"));
});

test("a channel opened within the minute finds the tunnel up: it isn't stopped under it", async () => {
  const m = load();
  m.tab(1, "someone");
  m.usher(1, "someone");
  await answerUnlock(m, MASTER_TUNNEL);
  await finish(m.filters[0], MASTER_DIRECT);
  m.browser.tabs.onUpdated.fire(1, { url: "https://www.twitch.tv/other" });
  m.usher(1, "other");
  const native = m.natives.at(-1);
  await tick();
  const ask = native.sent.filter((x) => x.type === "unlock").at(-1);
  m.helperSays({ type: "unlock", id: ask.id, master: MASTER_TUNNEL, port: 5555, server: "wg-NL-FREE-1", error: null });
  await finish(m.filters[1], MASTER_DIRECT);
  m.laterAfter(60000);
  assert.ok(!native.sent.some((x) => x.type === "tunnel-stop"));
  assert.strictEqual(m.route(1, "https://a.hls.ttvnw.net/v1/segment/x").type, "socks");
});

test("a channel with nothing more through the VPN isn't asked again for a while: its stream starts at once", async () => {
  const m = load();
  m.tab(1, "someone");
  m.usher(1, "someone");
  await answerUnlock(m, MASTER_DIRECT);
  await finish(m.filters[0], MASTER_DIRECT);
  m.browser.webRequest.onBeforeRequest.listeners[1]({ tabId: 1 }); // the page loads again: a new player
  m.usher(1, "someone");
  await tick();
  assert.strictEqual(m.natives.at(-1).sent.filter((x) => x.type === "unlock").length, 1);
  assert.strictEqual(await finish(m.filters[1], MASTER_DIRECT), MASTER_DIRECT);
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(state.tab.unlock.nothingLocked, true);
});

test("a failed ask isn't repeated for a minute, but a rejected login is tried again on the next load", async () => {
  const m = load();
  m.tab(1, "someone");
  m.usher(1, "someone");
  await answerUnlock(m, null, { error: "No server answered | none" });
  await finish(m.filters[0], MASTER_DIRECT);
  m.browser.webRequest.onBeforeRequest.listeners[1]({ tabId: 1 });
  m.usher(1, "someone");
  await tick();
  await finish(m.filters[1], MASTER_DIRECT);
  assert.strictEqual(m.natives.at(-1).sent.filter((x) => x.type === "unlock").length, 1);
  m.tab(2, "other");
  m.usher(2, "other");
  const asks = () => m.natives.at(-1).sent.filter((x) => x.type === "unlock");
  await tick();
  m.helperSays({ type: "unlock", id: asks().at(-1).id, master: null, error: "Login rejected | log in again" });
  await finish(m.filters[2], MASTER_DIRECT);
  m.browser.webRequest.onBeforeRequest.listeners[1]({ tabId: 2 });
  m.usher(2, "other");
  await tick();
  assert.strictEqual(asks().length, 3);
});

test("previews (the front page's, the ones that play on hover) aren't unlocked", async () => {
  const m = load();
  m.tab(1, "someone");
  const token = encodeURIComponent('{"player_type":"autoplay"}');
  m.browser.webRequest.onBeforeRequest.listeners[0]({ tabId: 1, requestId: "r1", cookieStoreId: "firefox-default",
    url: `https://usher.ttvnw.net/api/v2/channel/hls/someone.m3u8?token=${token}&sig=x` });
  await tick();
  assert.ok(!m.natives.some((p) => p.sent.some((x) => x.type === "unlock")));
  m.usher(1, "someone"); // (the channel's own player, afterwards: decided as usual)
  await tick();
  assert.ok(m.natives.at(-1).sent.some((x) => x.type === "unlock"));
});

test("an ask while another tab's video goes through the tunnel says so, and the ad blocker's state", async () => {
  const m = load();
  m.tab(1, "someone");
  m.tab(2, "other");
  m.usher(1, "someone");
  const first = await answerUnlock(m, MASTER_TUNNEL);
  await finish(m.filters[0], MASTER_DIRECT);
  assert.strictEqual(first.inUse, false);
  assert.strictEqual(first.adblock, true);
  m.usher(2, "other");
  await tick();
  const second = m.natives.at(-1).sent.filter((x) => x.type === "unlock").at(-1);
  assert.strictEqual(second.inUse, true);
});

test("a tunneled tab's ad-free copies and their tokens are fetched through the tunnel; other tabs' directly", async () => {
  const m = load();
  m.tab(1, "someone");
  m.usher(1, "someone");
  await answerUnlock(m, MASTER_TUNNEL);
  await finish(m.filters[0], MASTER_DIRECT);
  const routes = [];
  const urls = [];
  m.fetch = async (url) => { urls.push(url); routes.push(m.route(-1, url).type); return { status: 200, text: async () => "" }; };
  await m.context.blockerFor(1).http.get("https://usher.ttvnw.net/api/channel/hls/someone.m3u8?sig=a");
  await m.context.blockerFor(1).http.post("https://gql.twitch.tv/gql", {}, "{}");
  await m.context.blockerFor(2).http.get("https://usher.ttvnw.net/api/channel/hls/someone.m3u8?sig=b");
  same(routes, ["socks", "socks", "direct"]);
  assert.match(urls[1], /^https:\/\/gql\.twitch\.tv\/gql\?mor=\d+$/, "a token ask's own address");
  assert.strictEqual(m.route(-1, "https://gql.twitch.tv/gql").type, "direct", "another tab's at the same moment");
  // the same playlist asked twice at once: the first answer leaves the second's route as it is
  let release;
  const held = new Promise((r) => { release = r; });
  const order = [];
  m.fetch = async (url) => {
    if (order.length === 0) { order.push("first"); await held; return { status: 200, text: async () => "" }; }
    order.push(m.route(-1, url).type);
    return { status: 200, text: async () => "" };
  };
  const same1 = m.context.blockerFor(1).http.get("https://usher.ttvnw.net/api/channel/hls/someone.m3u8?sig=c");
  const second = m.context.blockerFor(1).http.get("https://usher.ttvnw.net/api/channel/hls/someone.m3u8?sig=c");
  await second;
  release();
  await same1;
  same(order, ["first", "socks"]);
  assert.strictEqual(m.route(1, "https://gql.twitch.tv/gql").type, "direct", "the page's own GQL asks never");
  assert.strictEqual(m.route(-1, "https://usher.ttvnw.net/api/channel/hls/someone.m3u8?sig=a").type, "direct",
    "only while asked");
});

test("with no VPN server, a stream after the helper was let go doesn't wait for it to start again", async () => {
  const m = load();
  m.tab(1, "someone");
  m.ask({ type: "servers" }); // (the hub's list of servers starts the helper)
  m.helperSays({ type: "hello", version: "9.9.9", tunnel: true, servers: [] });
  m.helperSays({ type: "servers", servers: [], inUse: null, error: null });
  const count = m.natives.length;
  m.natives.at(-1).onDisconnect.fire({});
  m.usher(1, "someone");
  await tick();
  assert.strictEqual(m.natives.length, count, "no helper started for it");
  assert.strictEqual(await finish(m.filters.at(-1), MASTER_DIRECT), MASTER_DIRECT);
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.match(state.tab.unlock.error, /^No VPN servers \| /);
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
  port.onMessage.fire({ type: "removal", sid: "s1", removed: 12.5, clear: 18, rate: 2e-4, gap: null, ears: [20, NaN], fresh: [1, 7], volumes: [0.9, "x"] });
  same(native.sent.at(-1), { type: "removal", sid: "s1", removed: 12.5, clear: 18, rate: 2e-4, gap: null, ears: [20, null], fresh: [1], volumes: [0.9, null] });
  const sentBefore = native.sent.length;
  port.onMessage.fire({ type: "removal", sid: "s1", removed: NaN }); // (nothing to tell)
  port.onMessage.fire({ type: "removal", sid: "old", removed: 3 }); // (a session the tab has left)
  assert.strictEqual(native.sent.length, sentBefore);
  port.onMessage.fire({ type: "filter-stop", sid: "s1" });
  same(native.sent.at(-1), { type: "filter-stop", sid: "s1" });
});

test("a helper that isn't installed is said in words the user can act on", async () => {
  const m = load({ nativeFails: true });
  const port = m.tab(1, "someone");
  port.onMessage.fire({ type: "filter-start", sid: "s1" });
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.match(state.helper.error, /Mor needs its helper on this computer: click Mor's button in the toolbar/);
  assert.strictEqual(state.helper.missing, true); // the hub shows how to set it up
  assert.match(state.tab.filter.problem, /^Helper missing \| Mor needs its helper/); // and the player says so
});

test("on Linux the helper's background service is used only when Firefox can't start the helper", async () => {
  const plain = load({ linux: true }); // Firefox from the system or Mozilla: native messaging, no local port
  plain.tab(1, "someone").onMessage.fire({ type: "filter-start", sid: "s1" });
  assert.strictEqual(plain.natives.length, 1);
  assert.strictEqual(plain.sockets.length, 0);

  const m = load({ linux: true, nativeMissing: true }); // snap or Flathub Firefox
  m.tab(1, "someone").onMessage.fire({ type: "filter-start", sid: "s1" });
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(m.sockets[0].url, "ws://127.0.0.1:48613/");
  m.sockets[0].onopen();
  assert.strictEqual(m.sockets[0].sent[0].type, "hello");
  m.sockets[0].onmessage({ data: JSON.stringify({ type: "hello", version: "2.5.0", tunnel: true, servers: [] }) });
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(state.helper.version, "2.5.0");
  assert.strictEqual(state.helper.missing, false);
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
  const backup = m.usher(1, "someone", "embed", "vaft"); // vaft asking for an ad-free copy of the same stream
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
// 'site' player type (on Android) with an ad-free one.
async function watching(saved = {}) {
  const m = load({ saved });
  await m.ask({ type: "toggle-unlock", tabId: 1 });
  const port = m.tab(1, "someone");
  m.fetch = async (url, init) => {
    m.fetched.push(`${init.method} ${url}`);
    const answer = (text, status = 200) => ({ status, text: async () => text });
    if (init.method === "POST" && init.body.includes('"playerType":"site"')) {
      m.tokenHeaders.push(init.headers);
      return answer(JSON.stringify({ data: { streamPlaybackAccessToken: { value: "v", signature: "sig-site" } } }));
    }
    if (url.includes("sig=sig-site")) return answer(Playlists.master(OTHER_1080));
    if (url === OTHER_1080) return answer(Playlists.media("site", m.copyAt || 101, "llll", false));
    return answer("no", 403);
  };
  m.tokenHeaders = [];
  m.usher(1, "someone");
  await finish(m.filters.at(-1), Playlists.master(OWN_1080));
  return { m, port };
}

// Tab 1's stream (at playlist address own) played a while, its other feeds asked for then; the blocker's streams'
// first polls moved back in time here, as the feeds are asked for only once a stream has played a few seconds.
async function feedsKept(m, own = OWN_1080) {
  await finish(m.playlist(1, own), Playlists.media("n", 100, "llll", false));
  vm.runInContext(`for (const s of new Set(blockers.get(1).streams.values())) if (s.firstPoll != null) s.firstPoll -= 10000;`,
    m.context);
  await finish(m.playlist(1, own), Playlists.media("n", 101, "llll", false));
  await vm.runInContext(`Promise.allSettled([...new Set(blockers.get(1).streams.values())]
    .flatMap((s) => [...s.asking.values()]))`, m.context);
}

// ...and then an ad break, answered with the site feed read free of the ad. -> that poll's playlist
async function feedPlaying(m, own = OWN_1080) {
  await feedsKept(m, own);
  return finish(m.playlist(1, own), Playlists.media("n", 102, "llla", true));
}

// The player's request for a video piece in tab 1, as the ad blocker answers it: the bytes the player gets, or null
// when it's left to Twitch.
function pieceServed(m, url, tabId = 1) {
  const filters = m.filters.length;
  m.browser.webRequest.onBeforeRequest.listeners[3]({ url, tabId, requestId: "piece" });
  if (m.filters.length === filters) return null;
  const filter = m.filters.at(-1);
  filter.ondata({ data: new TextEncoder().encode("the ad's own bytes").buffer });
  filter.onstop();
  return filter.written[0];
}

// What a stream loading asks of Twitch ahead of its breaks: every other player's token and list of qualities.
const ahead = (x) => x.startsWith("POST https://gql.twitch.tv/gql") || x.startsWith("GET https://usher.ttvnw.net/");

test("the ad blocker: a playlist without ads goes to the player as Twitch sent it", async () => {
  const { m, port } = await watching();
  const text = Playlists.media("n", 100, "llll", false);
  const filter = m.playlist(1, OWN_1080);
  assert.strictEqual(await finish(filter, text), text);
  same(m.fetched.filter((x) => !ahead(x)), []); // (no playlist of another player read: no ad to replace)
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(state.adblockOn, true); // on from the start
  assert.strictEqual(state.ads.activity, "No ads so far");
  same(port.sent.filter((x) => x.type === "ads").at(-1), { type: "ads", on: true, banner: null, until: 0, endsAt: null });
});

test("the ad blocker: an ad is replaced by a feed of the stream asked for before the break, and the player says so", async () => {
  const { m, port } = await watching();
  const served = await feedPlaying(m);
  assert.ok(served.includes(Playlists.segment("site", 101)) && !served.includes("/ads/"), served);
  assert.ok(!served.includes("stitched-ad"));
  assert.ok(m.fetched.some((x) => x.startsWith("POST https://gql.twitch.tv/gql")));
  assert.ok(m.fetched.includes(`GET ${OTHER_1080}`));
  const told = port.sent.filter((x) => x.type === "ads").at(-1);
  assert.strictEqual(told.banner, "Blocking ads (1080p)");
  assert.ok(told.until > 0 && told.on === true);
  assert.strictEqual(told.endsAt, null, "no count while the ad is replaced");
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(state.ads.activity, "Blocking ads (1080p)");
  const log = await m.ask({ type: "adblock-log" });
  assert.ok(log.some((line) => line.includes("tab 1") && line.includes("Playing the site@android feed")), log.join("\n"));
});

test("the ad blocker: no ad-free feed to be had is said in the hub, and the stream holds its last picture", async () => {
  const { m } = await watching();
  m.fetch = async (url, init) => { m.fetched.push(`${init.method} ${url}`); return { status: 403, text: async () => "no" }; };
  await feedsKept(m); // (Twitch refuses every other feed: asked, and refused, before the break)
  const served = await finish(m.playlist(1, OWN_1080), Playlists.media("n", 102, "llaa", true));
  assert.ok(served.includes(Playlists.segment("n", 103)), served);
  assert.ok(served.includes("https://edge.example/ads/n104.ts"), "the ad's segments keep their addresses...");
  const piece = pieceServed(m, "https://edge.example/ads/n104.ts");
  assert.strictEqual(new TextDecoder().decode(piece.slice(4, 8)), "ftyp", "...and are answered with the empty clip");
  assert.strictEqual(pieceServed(m, Playlists.segment("n", 103)), null, "the stream's own pieces are left alone");
  assert.strictEqual(pieceServed(m, "https://edge.example/ads/n104.ts", 2), null, "and other tabs'");
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  const [short, story] = state.ads.problem.split(" | ");
  assert.strictEqual(short, "No ad-free feed");
  assert.match(story, /no other feed was ready before the break/);
  assert.strictEqual(state.ads.banner, "No ad-free feed found");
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
  vm.runInContext("MorHls.lines = () => { throw new Error('odd playlist'); };", m.context);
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
  same(m.browser.webRequest.onBeforeRequest.listeners[4]({ url: "https://edge.ads.twitch.tv/ads", tabId: 1 }), { cancel: true });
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
  same(port.sent.filter((x) => x.type === "ads").at(-1), { type: "ads", on: false, banner: null, until: 0, endsAt: null }); // its banner goes
  assert.strictEqual(m.playlist(1, OWN_1080), null);
  same(m.browser.webRequest.onBeforeRequest.listeners[4]({ url: "https://edge.ads.twitch.tv/ads", tabId: 1 }), {});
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
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 96, "llll", false));
  const served = await finish(m.playlist(1, OWN_1080), Playlists.media("n", 98, "llll", false));
  assert.ok(served.includes(",Amazon|test-ad"), served); // an ad...
  const ad = served.split("\n")[served.split("\n").findIndex((line) => line.includes(",Amazon|test-ad")) + 1];
  assert.ok(pieceServed(m, ad), "...served empty");
  assert.ok(!served.includes('ID="stitched-ad-test"'), "its marker taken out");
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
  await feedPlaying(m);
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
  const before = vm.runInContext("[...blockers.get(1).streams.values()][0]", m.context);
  m.usher(1, "someone");
  await finish(m.filters.at(-1), Playlists.master(OWN_1080));
  const after = vm.runInContext("[...blockers.get(1).streams.values()][0]", m.context);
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
  await feedPlaying(m);
  m.tab(1, null); // Twitch's front page, the stream in the small player
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(state.ads.banner, "Blocking ads (1080p)");
  // asked from a tab that isn't Twitch's: no channel page anywhere, so the stream playing on is the one told of
  assert.strictEqual((await m.ask({ type: "hub-state", tabId: 9 })).ads.banner, "Blocking ads (1080p)");
  // with a channel page open the hub is about that one, and its ad blocker line too
  m.tab(2, "other");
  assert.strictEqual((await m.ask({ type: "hub-state", tabId: 9 })).ads, null);
});

test("the ad blocker: switched off, a tab whose stream is in a break starts again, one past its break doesn't", async () => {
  const { m } = await watching();
  m.tab(2, "other");
  await feedPlaying(m);
  await m.ask({ type: "toggle-adblock", tabId: 2 });
  same(m.reloaded.slice().sort(), [1, 2]); // (tab 1 on the other feed's numbers, tab 2 the one switched)
  await m.ask({ type: "toggle-adblock", tabId: 2 });
  m.reloaded.length = 0;
  m.usher(1, "someone"); // (tab 1 loaded again)
  await finish(m.filters.at(-1), Playlists.master(OWN_1080));
  await feedPlaying(m);
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 110, "llll", false)); // the break is over: its own playlist
  assert.strictEqual((await m.ask({ type: "hub-state", tabId: 1 })).ads.breaks, 1);
  await m.ask({ type: "toggle-adblock", tabId: 2 });
  same(m.reloaded, [2]);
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
  m.tokenHeaders = [];
  m.fetch = async (url, init) => {
    m.fetched.push(`${init.method} ${url}`);
    const answer = (text, status = 200) => ({ status, text: async () => text });
    if (init.method === "POST" && init.body.includes('"playerType":"site"')) {
      m.tokenHeaders.push(init.headers);
      return answer(JSON.stringify({ data: { streamPlaybackAccessToken: { value: "v", signature: "sig-site" } } }));
    }
    if (url.includes("sig=sig-site")) return answer(Playlists.master(OTHER_1080));
    if (url === OTHER_1080) return answer(Playlists.media("site", m.copyAt || 101, "llll", false));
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
  const out = await feedPlaying(m, vpn1440);
  assert.ok(out.includes("/site/"), out); // the copy's video in the ad's place
  assert.ok(!out.includes("stitched-ad"), out);
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.strictEqual(state.ads.banner, "Blocking ads (1080p)"); // the nearest quality an ordinary viewer gets
  assert.strictEqual(state.tab.unlock.via, true); // the unlock stays as it was
  // its own asks carry no tab: never through the tunnel, never looked at again
  assert.ok(m.fetched.some((line) => line.endsWith(OTHER_1080)));
  assert.strictEqual(m.route(-1, OTHER_1080).type, "direct");
  assert.strictEqual(m.playlist(-1, OTHER_1080), null);
});

test("the ad blocker's log goes to the helper, which keeps it in a file on the PC", async () => {
  const { m } = await watching();
  vm.runInContext("sendAdLog()", m.context); // (its batch timer, at once)
  const port = m.natives.at(-1);
  m.helperSays({ type: "hello", version: "2.0.1", tunnel: true, javascript: true, servers: [] });
  vm.runInContext("sendAdLog()", m.context);
  const sent = port.sent.filter((x) => x.type === "log");
  assert.strictEqual(sent.length, 1);
  assert.ok(sent[0].lines.some((line) => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} tab 1: Watching someone as /.test(line)), sent[0].lines.join("\n"));
  vm.runInContext("sendAdLog()", m.context);
  assert.strictEqual(port.sent.filter((x) => x.type === "log").length, 1); // each line once
});

test("the ad blocker's log waits for a helper that keeps it, and doesn't start one again and again", async () => {
  const { m } = await watching();
  vm.runInContext("sendAdLog()", m.context);
  m.helperSays({ type: "hello", version: "2.0.0", tunnel: true, javascript: true, servers: [] }); // before 2.0.1
  vm.runInContext("sendAdLog()", m.context);
  assert.strictEqual(m.natives.at(-1).sent.filter((x) => x.type === "log").length, 0);
  assert.ok(vm.runInContext("adLogUnsent.length", m.context) > 0); // kept for a helper that keeps them

  // a helper that stops as soon as it's started isn't started again for the log within the minute
  const n = load();
  vm.runInContext("noteAds(1, 'a line')", n.context);
  vm.runInContext("sendAdLog()", n.context);
  assert.strictEqual(n.natives.length, 1);
  n.natives[0].onDisconnect.fire({ error: null }); // it stopped
  vm.runInContext("sendAdLog(); sendAdLog(); sendAdLog()", n.context);
  assert.strictEqual(n.natives.length, 1);
  vm.runInContext("adLogStarted -= 60000", n.context); // a minute later
  vm.runInContext("sendAdLog()", n.context);
  assert.strictEqual(n.natives.length, 2);
});

// reports

// the helper connected, saying it is this version
function up(m, version) {
  if (!m.natives.length || m.natives.at(-1).disconnected) vm.runInContext("helper.connect()", m.context);
  m.helperSays({ type: "hello", version, tunnel: true, javascript: true, servers: [] });
}

async function reported(m, port, kind, answer) {
  const asked = m.ask({ type: "report", kind, tabId: 1 });
  await tick();
  const snapshot = port.sent.find((x) => x.type === "snapshot");
  if (snapshot) port.onMessage.fire({ type: "snapshot", id: snapshot.id, data: { url: "https://www.twitch.tv/someone" } });
  await tick();
  const ask = m.natives.at(-1).sent.find((x) => x.type === "report");
  if (ask && answer) m.helperSays({ type: "report", id: ask.id, ...answer(ask) });
  return { reply: await asked, ask };
}

test("an ad blocker report carries the blocker's state, the playlists and the log, and says where it was saved", async () => {
  const { m, port } = await watching();
  up(m, "2.0.1");
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 100, "llll", false));
  const { reply, ask } = await reported(m, port, "ads", () => ({ path: "C:/Users/x/AppData/Local/Mor/reports/r ads" }));
  same(reply, { path: "C:/Users/x/AppData/Local/Mor/reports/r ads" });
  assert.strictEqual(ask.kind, "ads");
  assert.strictEqual(ask.state.page.url, "https://www.twitch.tv/someone");
  assert.strictEqual(ask.state.adblock.streams[0].channel, "someone");
  assert.strictEqual(ask.state.playlists.length, 1);
  assert.match(ask.state.playlists[0].got, /#EXTM3U/);
  assert.ok(ask.lines.some((line) => line.includes("Watching someone")));
});

test("a music filter report names the tab's filter so the helper adds its sound", async () => {
  const { m, port } = await watching();
  up(m, "2.0.1");
  port.onMessage.fire({ type: "filter-start", sid: "s1" });
  const { reply, ask } = await reported(m, port, "music", () => ({ path: "p" }));
  same(reply, { path: "p" });
  assert.strictEqual(ask.sid, "s1");
  assert.strictEqual(ask.state.adblock, undefined);
});

test("a report press while one is being saved gets that one, not a second report", async () => {
  const { m, port } = await watching();
  up(m, "2.0.1");
  const first = m.ask({ type: "report", kind: "ads", tabId: 1 });
  const second = m.ask({ type: "report", kind: "ads", tabId: 1 });
  assert.strictEqual(first, second);
  await tick();
  const snapshot = port.sent.find((x) => x.type === "snapshot");
  port.onMessage.fire({ type: "snapshot", id: snapshot.id, data: {} });
  await tick();
  const asks = m.natives.at(-1).sent.filter((x) => x.type === "report");
  assert.strictEqual(asks.length, 1);
  m.helperSays({ type: "report", id: asks[0].id, path: "p" });
  same(await first, { path: "p" });
});

test("a report says why it wasn't saved: no helper, an old helper, or the helper's own reason", async () => {
  const gone = load({ nativeFails: true });
  gone.tab(1, "someone");
  vm.runInContext("helper.missing = true", gone.context);
  assert.match((await gone.ask({ type: "report", kind: "ads", tabId: 1 })).error, /^Report not saved \| .*isn't installed/);

  const { m, port } = await watching();
  up(m, "2.0.0");
  assert.match((await m.ask({ type: "report", kind: "ads", tabId: 1 })).error, /Helper 2\.0\.0 can't save reports/);

  up(m, "2.0.1");
  const { reply } = await reported(m, port, "ads", () => ({ error: "Report not saved | The report couldn't be written: disk full" }));
  same(reply, { error: "Report not saved | The report couldn't be written: disk full" });
});

test("a page that doesn't answer still gets its report, without the page's part", async () => {
  const { m } = await watching();
  up(m, "2.0.1");
  vm.runInContext("SNAPSHOT_WAIT_MS", m.context); // (exists)
  const asked = m.ask({ type: "report", kind: "ads", tabId: 1 });
  await new Promise((r) => setTimeout(r, 1700)); // past the page's time to answer
  const ask = m.natives.at(-1).sent.find((x) => x.type === "report");
  assert.strictEqual(ask.state.page, null);
  m.helperSays({ type: "report", id: ask.id, path: "p" });
  same(await asked, { path: "p" });
});

test("what Twitch's player did goes into the ad blocker's log, only with the ad blocker on", async () => {
  const { m } = await watching();
  const listener = m.browser.runtime.onMessage.listeners[0];
  listener({ type: "media-note", text: "video waiting t=1.00" }, { tab: { id: 1 } });
  let log = await m.ask({ type: "adblock-log" });
  assert.ok(log.some((line) => line.endsWith("tab 1: Player: video waiting t=1.00")));
  await m.ask({ type: "toggle-adblock", tabId: 1 });
  listener({ type: "media-note", text: "video stalled" }, { tab: { id: 1 } });
  log = await m.ask({ type: "adblock-log" });
  assert.ok(!log.some((line) => line.includes("video stalled")));
});

test("a helper too old for reports, started by the press, is refused as soon as it says which it is", async () => {
  const { m } = await watching();
  const asked = m.ask({ type: "report", kind: "ads", tabId: 1 });
  await tick();
  up(m, "2.0.0");
  const reply = await asked;
  assert.match(reply.error, /^Report not saved \| Helper 2\.0\.0 can't save reports/);
  assert.ok(!m.natives.at(-1).sent.some((x) => x.type === "report"));
});

test("a helper slow to say which it is is asked all the same: an old one's own answer refuses the report at once, "
  + "said once, in the hub's note only", async () => {
  const { m, port } = await watching();
  vm.runInContext("helper.lastVersion = '2.0.0'", m.context); // the last helper seen (the user may have updated since)
  const asked = m.ask({ type: "report", kind: "ads", tabId: 1 });
  let ask = null;
  for (let i = 0; i < 50 && !ask; i++) { // (it waits up to 3 s for a hello that doesn't come)
    await new Promise((resolve) => setTimeout(resolve, 100));
    const snapshot = port.sent.find((x) => x.type === "snapshot" && !x.answered);
    if (snapshot) {
      snapshot.answered = true;
      port.onMessage.fire({ type: "snapshot", id: snapshot.id, data: {} });
    }
    ask = m.natives.at(-1).sent.find((x) => x.type === "report");
  }
  assert.ok(ask, "the report was asked");
  // (helpers before 2.0.1 give their errors no id)
  m.helperSays({ type: "error", about: "report", text: "Mor's helper doesn't know 'report', update it" });
  assert.match((await asked).error, /^Report not saved \| Helper 2\.0\.0 can't save reports/);
  assert.strictEqual((await m.ask({ type: "hub-state", tabId: 1 })).helper.lastError, null);
});

test("an error with an id answers only its own question: two reports waiting, one fails, the other is saved", async () => {
  const { m, port } = await watching();
  up(m, "2.0.1");
  vm.runInContext("tabs.get(1).sid = 's1'", m.context);
  const music = m.ask({ type: "report", kind: "music", tabId: 1 });
  const ads = m.ask({ type: "report", kind: "ads", tabId: 1 });
  await tick();
  for (const snapshot of port.sent.filter((x) => x.type === "snapshot")) {
    port.onMessage.fire({ type: "snapshot", id: snapshot.id, data: {} });
  }
  await tick();
  const [askMusic, askAds] = ["music", "ads"].map((kind) =>
    m.natives.at(-1).sent.find((x) => x.type === "report" && x.kind === kind));
  m.helperSays({ type: "error", about: "report", id: askMusic.id, text: "Mor's helper ran into an error: KeyError: x" });
  m.helperSays({ type: "report", id: askAds.id, path: "C:/u/Mor/reports/r ads" });
  same(await music, { error: "Report not saved | Mor's helper ran into an error: KeyError: x" });
  same(await ads, { path: "C:/u/Mor/reports/r ads" });
});

test("an error the helper says about nothing waiting shows in the hub for a while only", async () => {
  const { m } = await watching();
  up(m, "2.0.1");
  m.helperSays({ type: "error", about: "filter-start", text: "Mor's helper ran into an error: OSError: x" });
  assert.match((await m.ask({ type: "hub-state", tabId: 1 })).helper.lastError, /OSError/);
  vm.runInContext("helper.lastErrorAt -= 30000", m.context); // half a minute later
  assert.strictEqual((await m.ask({ type: "hub-state", tabId: 1 })).helper.lastError, null);
});

test("the ad blocker's log doesn't start a helper the last one of which was too old to keep it", async () => {
  const m = load();
  vm.runInContext("helper.lastVersion = '2.0.0'; noteAds(1, 'a line'); sendAdLog()", m.context);
  assert.strictEqual(m.natives.length, 0);
});

test("an ad blocker report is of the stream the hub's ad line is about: the small player on another page", async () => {
  const { m } = await watching();
  up(m, "2.0.1");
  // tab 2: Twitch's directory, the stream of "other" playing on in the small player in its corner
  const second = m.tab(2, null);
  m.usher(2, "other");
  await finish(m.filters.at(-1), Playlists.master("https://euc1.playlist.ttvnw.net/v1/playlist/mini.m3u8"));
  await finish(m.playlist(2, "https://euc1.playlist.ttvnw.net/v1/playlist/mini.m3u8"), Playlists.media("o", 5, "llll", false));
  const asked = m.ask({ type: "report", kind: "ads", tabId: 2 });
  await tick();
  const snapshot = second.sent.find((x) => x.type === "snapshot");
  assert.ok(snapshot, "the small player's page is the one asked");
  second.onMessage.fire({ type: "snapshot", id: snapshot.id, data: {} });
  await tick();
  const ask = m.natives.at(-1).sent.find((x) => x.type === "report");
  assert.strictEqual(ask.state.adblock.streams[0].channel, "other");
  m.helperSays({ type: "report", id: ask.id, path: "p" });
  await asked;
});

test("a report finds the helper missing only when it tries to start it: it says so, the helper isn't installed",
  async () => {
    const gone = load({ nativeFails: true });
    gone.tab(1, "someone");
    assert.match((await gone.ask({ type: "report", kind: "ads", tabId: 1 })).error, /^Report not saved \| .*isn't installed/);
  });

test("an error about another question leaves the list of VPN servers waiting for its own answer", async () => {
  const { m } = await watching();
  up(m, "2.0.1");
  const listed = m.ask({ type: "servers" });
  await tick();
  m.helperSays({ type: "error", about: "report", id: 99, text: "Mor's helper ran into an error: KeyError: x" });
  m.helperSays({ type: "servers", servers: ["a"], inUse: null, error: null });
  assert.deepStrictEqual(JSON.parse(JSON.stringify((await listed).servers)), ["a"]);
});

test("an old helper's error about the server list answers it, and is said there only", async () => {
  const { m } = await watching();
  up(m, "2.0.1");
  const listed = m.ask({ type: "servers" });
  await tick();
  m.helperSays({ type: "error", about: "servers", text: "Mor's helper ran into an error: OSError: x" });
  assert.match((await listed).error, /OSError/);
  assert.strictEqual((await m.ask({ type: "hub-state", tabId: 1 })).helper.lastError, null);
});

test("the ad blocker's restart goes to the tab, and its answer reaches the hub",
  async () => {
    const { m, port } = await watching();
    vm.runInContext("blockers.get(1).restart()", m.context);
    assert.ok(port.sent.some((x) => x.type === "restart-player"));
    port.onMessage.fire({ type: "player-restart", ok: false, why: "Twitch's player wasn't found" });
    assert.match((await m.ask({ type: "hub-state", tabId: 1 })).ads.problem, /^Sound may lag \| .*wasn't found$/);
    port.onMessage.fire({ type: "player-restart", ok: true, how: "setSrc" });
    assert.strictEqual((await m.ask({ type: "hub-state", tabId: 1 })).ads.problem, null);
  });

test("a restart where Mor's page script doesn't run (an embedded player) is said, not skipped", async () => {
  const { m } = await watching();
  vm.runInContext("tabs.delete(1); blockers.get(1).restart()", m.context);
  assert.match(vm.runInContext("blockers.get(1).status().problem", m.context), /^Sound may lag \| .*embedded/);
});

test("a Twitch tab that can't be told to restart counts as a restart that didn't happen", async () => {
  const { m, port } = await watching();
  port.postMessage = () => { throw new Error("gone"); };
  vm.runInContext("blockers.get(1).restart()", m.context);
  assert.match(vm.runInContext("blockers.get(1).status().problem", m.context), /didn't answer$/);
});

test("an old helper's error about adding or removing a VPN server answers it", async () => {
  const { m } = await watching();
  up(m, "2.0.1");
  for (const about of ["server-add", "server-remove"]) {
    const asked = m.ask(about === "server-add" ? { type: about, name: "a", text: "b" } : { type: about, name: "a" });
    await tick();
    m.helperSays({ type: "error", about, text: `Mor's helper ran into an error: ${about}` });
    assert.match((await asked).error, new RegExp(about));
  }
});

test("the ad blocker's other feeds are asked for with the viewer's login, never with the page's device", async () => {
  const { m } = await watching();
  const send = m.browser.webRequest.onBeforeSendHeaders.listeners[0];
  send({ url: "https://gql.twitch.tv/gql", tabId: 1, requestHeaders: [{ name: "Authorization", value: "OAuth x" },
    { name: "Client-Session-Id", value: "s" }, { name: "X-Device-Id", value: "page" }, { name: "Cookie", value: "c" }] });
  send({ url: "https://gql.twitch.tv/gql", tabId: -1, requestHeaders: [{ name: "Authorization", value: "OAuth mor" }] });
  m.tokenHeaders.length = 0;
  await feedPlaying(m);
  assert.ok(m.tokenHeaders.length > 0);
  for (const headers of m.tokenHeaders) {
    assert.strictEqual(headers.Authorization, "OAuth x");
    assert.strictEqual(headers.Cookie, undefined);
    assert.match(headers["X-Device-Id"], /^[a-z0-9]{32}$/, "a device of its own");
  }
});

test("the ad blocker's switch is written into the page before it loads again, for its own token request", async () => {
  const { m } = await watching();
  const told = [];
  m.browser.tabs.executeScript = async (tabId, { code }) => { told.push([tabId, code, m.reloaded.length]); };
  await m.ask({ type: "toggle-adblock", tabId: 1 });
  same(told, [[1, 'localStorage.setItem("mor-adblock-off", "1");', 0]]);
  await m.ask({ type: "toggle-adblock", tabId: 1 });
  same(told[1], [1, 'localStorage.removeItem("mor-adblock-off");', 1]);
});

test("a page the switch can't be written into still loads again", async () => {
  const { m } = await watching();
  m.browser.tabs.executeScript = () => new Promise(() => { /* never answers */ });
  await m.ask({ type: "toggle-adblock", tabId: 1 });
  same(m.reloaded, [1]);
});

test("the ad blocker: the hub counts the breaks blocked since Mor was installed, kept across restarts", async () => {
  const { m } = await watching({ breaksBlocked: 41 });
  await feedPlaying(m);
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 110, "llll", false));
  await finish(m.playlist(1, OWN_1080), Playlists.media("n", 112, "llll", false)); // two clean: the break is over
  assert.strictEqual((await m.ask({ type: "hub-state", tabId: 1 })).ads.breaks, 42);
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(m.stored.breaksBlocked, 42);
});

test("the Ear condom's card is about the Twitch tab the hub was opened on, else the channel tab", async () => {
  const m = load();
  m.tab(1, "someone");
  const vod = m.tab(3, null); // a video or clip: no live channel
  vod.onMessage.fire({ type: "guard", problem: null, note: "Stream muted" });
  same((await m.ask({ type: "hub-state", tabId: 3 })).guard, { tabId: 3, problem: null, note: "Stream muted" });
  assert.strictEqual((await m.ask({ type: "hub-state", tabId: 9 })).guard.tabId, 1); // opened on a tab not Twitch's
  vod.onMessage.fire({ type: "audio", problem: "Click the stream | after a click" });
  assert.strictEqual((await m.ask({ type: "hub-state", tabId: 3 })).guard.problem, "Click the stream | after a click");
});

// the tab's playing stream, unlocked through the VPN, as the player popout with token signature "s1"
async function unlockedPopout() {
  const m = load();
  const port = m.tab(1, "someone");
  m.usher(1, "someone", "popout", "s1");
  await answerUnlock(m, MASTER_TUNNEL);
  assert.strictEqual(await finish(m.filters[0], MASTER_DIRECT), MASTER_TUNNEL);
  return { m, port, unlockAsks: () => m.natives.at(-1).sent.filter((x) => x.type === "unlock") };
}

test("an unlocked stream stays unlocked when its player starts over (7TV's restart button, Mor's own restart)", async () => {
  const { m, unlockAsks } = await unlockedPopout();
  m.usher(1, "someone", "popout", "s1"); // the player starts over in the same page, with the same token
  await tick();
  const again = unlockAsks();
  assert.strictEqual(again.length, 2);
  m.helperSays({ type: "unlock", id: again[1].id, master: MASTER_TUNNEL, port: 5555, server: "wg-NL-FREE-1", error: null });
  assert.strictEqual(await finish(m.filters[1], MASTER_DIRECT), MASTER_TUNNEL);
  assert.strictEqual(m.route(1, "https://a.hls.ttvnw.net/v1/segment/x").type, "socks");
});

test("a player starting over with a token the page asked for anew stays unlocked too", async () => {
  const { m, unlockAsks } = await unlockedPopout();
  await new Promise((r) => setTimeout(r, 2)); // (the page's ask comes after the decided one)
  m.browser.runtime.onMessage.listeners[0]({ type: "media-note", text: "Page's own stream token asked as Twitch's popout player (was site)" },
    { tab: { id: 1 } });
  m.usher(1, "someone", "popout", "s2");
  await tick();
  assert.strictEqual(unlockAsks().length, 2);
});

test("another ad blocker's backup asked as the same player, with its own token, passes untouched", async () => {
  const { m, unlockAsks } = await unlockedPopout();
  m.usher(1, "someone", "popout", "backup");
  await tick();
  assert.strictEqual(unlockAsks().length, 1);
  assert.strictEqual(await finish(m.filters[1], MASTER_DIRECT), MASTER_DIRECT);
  assert.strictEqual(m.route(1, "https://a.hls.ttvnw.net/v1/segment/x").type, "socks"); // the stream stays on it
});

test("another, small player of another channel in the tab doesn't take the unlocked stream off the tunnel", async () => {
  const { m, unlockAsks } = await unlockedPopout();
  m.usher(1, "lofigirl", "popout", "s9");
  await tick();
  const ask = unlockAsks().at(-1);
  assert.strictEqual(ask.channel, "lofigirl");
  assert.strictEqual(ask.inUse, true, "its ask mustn't stop or move the tunnel the stream plays through");
  m.helperSays({ type: "unlock", id: ask.id, master: MASTER_DIRECT, port: 5555, server: "wg-NL-FREE-1", error: null });
  await finish(m.filters[1], MASTER_DIRECT);
  assert.strictEqual(m.route(1, "https://a.hls.ttvnw.net/v1/segment/x").type, "socks");
});

test("a player starting over whose ask through the VPN fails plays Twitch's own stream, off the tunnel", async () => {
  const { m, unlockAsks } = await unlockedPopout();
  m.usher(1, "someone", "popout", "s1");
  await tick();
  m.helperSays({ type: "unlock", id: unlockAsks().at(-1).id, master: null, error: "No VPN server answered" });
  assert.strictEqual(await finish(m.filters[1], MASTER_DIRECT), MASTER_DIRECT);
  assert.strictEqual(m.route(1, "https://a.hls.ttvnw.net/v1/segment/x").type, "direct");
});

test("a stream that wasn't unlocked passes untouched when its player starts over", async () => {
  const m = load();
  m.tab(1, "someone");
  m.usher(1, "someone");
  await answerUnlock(m, MASTER_DIRECT); // nothing more through the VPN
  await finish(m.filters[0], MASTER_DIRECT);
  m.usher(1, "someone");
  await tick();
  assert.strictEqual(m.natives.at(-1).sent.filter((x) => x.type === "unlock").length, 1);
  assert.strictEqual(await finish(m.filters[1], MASTER_DIRECT), MASTER_DIRECT);
});

test("a stream's request that failed goes into the ad blocker's log with Firefox's reason", async () => {
  const m = load();
  m.tab(1, "someone");
  m.browser.webRequest.onErrorOccurred.fire({ tabId: 1, error: "NS_ERROR_NET_RESET",
    url: "https://video-edge-abc.fra05.abs.hls.ttvnw.net/v1/segment/xyz.ts?token=secret" });
  m.browser.webRequest.onErrorOccurred.fire({ tabId: -1, error: "NS_BINDING_ABORTED", url: "https://usher.ttvnw.net/x.m3u8" });
  const log = vm.runInContext("adLog", m.context).join("\n");
  assert.match(log, /tab 1: Request failed \(video piece\): NS_ERROR_NET_RESET video-edge-abc\.fra05\.abs\.hls\.ttvnw\.net\/v1\/segment\/xyz\.ts$/m);
  assert.doesNotMatch(log, /secret|tab -1/);
});

test("another, small player of another channel unlocked in the tab leaves the tab the stream's", async () => {
  const { m, unlockAsks } = await unlockedPopout();
  m.usher(1, "lofigirl", "popout", "s9");
  await tick();
  m.helperSays({ type: "unlock", id: unlockAsks().at(-1).id, master: MASTER_TUNNEL, port: 5555, server: "wg-NL-FREE-1", error: null });
  await finish(m.filters[1], MASTER_DIRECT);
  assert.strictEqual(vm.runInContext("vpnTabs.get(1).channel", m.context), "someone");
});

// the tab's page saying its stream kept running out of video (content/starve-watch.js)
const starved = (m, tabId, channel) => m.browser.runtime.onMessage.listeners[0](
  { type: "starved", channel, starvedMs: 5250, windowMs: 30000 }, { tab: { id: tabId, cookieStoreId: "firefox-default" } });

async function unlockedTab(m) {
  m.tab(1, "someone");
  m.usher(1, "someone");
  await answerUnlock(m, MASTER_TUNNEL);
  await finish(m.filters[0], MASTER_DIRECT);
}

test("a stream starving through the VPN moves the tunnel to another server under it, and the slow one is avoided", async () => {
  const m = load();
  await unlockedTab(m);
  starved(m, 1, "someone");
  await tick();
  const move = m.natives.at(-1).sent.filter((x) => x.type === "unlock").at(-1);
  same([move.channel, move.inUse, move.avoid], ["someone", false, ["wg-NL-FREE-1"]]);
  starved(m, 1, "someone"); // (a second report while moving asks nothing more)
  await tick();
  assert.strictEqual(m.natives.at(-1).sent.filter((x) => x.type === "unlock").length, 2);
  m.helperSays({ type: "unlock", id: move.id, master: MASTER_TUNNEL, port: 6666, server: "wg-NL-FREE-2", error: null });
  await tick();
  same(m.route(1, "https://a.hls.ttvnw.net/v1/segment/x"), { type: "socks", host: "127.0.0.1", port: 6666, proxyDNS: true });
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  same({ ...state.tab.unlock }, { via: true, server: "wg-NL-FREE-2", extra: ["1440p60"] });
  assert.strictEqual(m.reloaded.length, 0, "no reload: the player carries on");
  // a later stream's ask leaves the slow server out too
  m.tab(2, "other");
  m.usher(2, "other");
  await tick();
  same(m.natives.at(-1).sent.filter((x) => x.type === "unlock").at(-1).avoid, ["wg-NL-FREE-1"]);
});

test("every server too slow: the stream plays Twitch's own qualities again, and the hub says why", async () => {
  const m = load();
  await unlockedTab(m);
  starved(m, 1, "someone");
  await tick();
  const move = m.natives.at(-1).sent.filter((x) => x.type === "unlock").at(-1);
  m.helperSays({ type: "unlock", id: move.id, master: null, port: null, server: null,
    error: "VPN too slow | Every VPN server was too slow for 1440p a moment ago" });
  await tick();
  assert.strictEqual(m.route(1, "https://a.hls.ttvnw.net/v1/segment/x").type, "direct");
  same(m.reloaded, [1]);
  const state = await m.ask({ type: "hub-state", tabId: 1 });
  assert.match(state.tab.unlock.error, /^VPN too slow \| /);
  // the reloaded page's stream starts at once without the VPN, nothing asked
  m.browser.webRequest.onBeforeRequest.listeners[1]({ url: "https://www.twitch.tv/someone", tabId: 1, type: "main_frame" });
  const asks = m.natives.at(-1).sent.filter((x) => x.type === "unlock").length;
  m.usher(1, "someone");
  await tick();
  assert.strictEqual(m.natives.at(-1).sent.filter((x) => x.type === "unlock").length, asks);
});

test("a stream starving without the VPN moves nothing", async () => {
  const m = load();
  m.tab(1, "someone");
  m.usher(1, "someone");
  await answerUnlock(m, MASTER_DIRECT); // (nothing more through the VPN: played directly)
  await finish(m.filters[0], MASTER_DIRECT);
  const asks = m.natives.at(-1).sent.filter((x) => x.type === "unlock").length;
  starved(m, 1, "someone");
  await tick();
  assert.strictEqual(m.natives.at(-1).sent.filter((x) => x.type === "unlock").length, asks);
});

test("a move's own gap isn't blamed on the next server: reports right after a move are left out", async () => {
  const m = load();
  await unlockedTab(m);
  starved(m, 1, "someone");
  await tick();
  const move = m.natives.at(-1).sent.filter((x) => x.type === "unlock").at(-1);
  m.helperSays({ type: "unlock", id: move.id, master: MASTER_TUNNEL, port: 6666, server: "wg-NL-FREE-2", error: null });
  await tick();
  const asks = m.natives.at(-1).sent.filter((x) => x.type === "unlock").length;
  starved(m, 1, "someone"); // (the player still catching up through the new server)
  await tick();
  assert.strictEqual(m.natives.at(-1).sent.filter((x) => x.type === "unlock").length, asks);
  assert.strictEqual(m.route(1, "https://a.hls.ttvnw.net/v1/segment/x").port, 6666);
});

test("a stream whose playlist stopped getting new pieces is the streamer's stall: the server is kept", async () => {
  const m = load();
  await unlockedTab(m);
  const blocker = vm.runInContext("blockers", m.context).get(1);
  assert.ok(blocker, "the tab's ad blocker");
  const asks = m.natives.at(-1).sent.filter((x) => x.type === "unlock").length;
  blocker.sourceStallMs = (channel) => (channel === "someone" ? 3000 : 0);
  starved(m, 1, "someone");
  await tick();
  assert.strictEqual(m.natives.at(-1).sent.filter((x) => x.type === "unlock").length, asks);
});

test("the tunnel refusing a request shows until a request gets through; a routing error only goes into the log", async () => {
  const m = load();
  await unlockedTab(m);
  const unlock = async () => ({ ...(await m.ask({ type: "hub-state", tabId: 1 })).tab.unlock });
  const fine = { via: true, server: "wg-NL-FREE-1", extra: ["1440p60"] };
  const piece = "https://a.hls.ttvnw.net/v1/segment/x";
  const socks = { type: "socks", host: "127.0.0.1", port: 5555, proxyDNS: true };
  m.browser.proxy.onError.fire({ message: "NS_ERROR_ABORT" });
  same(await unlock(), fine);
  assert.match(vm.runInContext("adLog", m.context).join("\n"), /Routing a request through the VPN threw: NS_ERROR_ABORT/);
  m.browser.webRequest.onErrorOccurred.fire({ tabId: 1, error: "NS_BASE_STREAM_CLOSED", url: piece }); // (let go of)
  same(await unlock(), fine);
  m.browser.webRequest.onErrorOccurred.fire({ tabId: 1, error: "NS_ERROR_PROXY_CONNECTION_REFUSED", url: piece });
  m.browser.webRequest.onErrorOccurred.fire({ tabId: 1, error: "NS_ERROR_PROXY_CONNECTION_REFUSED", url: piece });
  assert.match((await unlock()).error, /^Tunnel failed \| /);
  // (a request that didn't go through the tunnel says nothing about it)
  m.browser.webRequest.onCompleted.fire({ tabId: 1, url: "https://usher.ttvnw.net/api/channel/hls/someone.m3u8" });
  m.browser.webRequest.onCompleted.fire({ tabId: 1, url: piece, fromCache: true, proxyInfo: socks });
  assert.match((await unlock()).error, /^Tunnel failed \| /);
  m.browser.webRequest.onCompleted.fire({ tabId: 1, url: piece, proxyInfo: socks });
  same(await unlock(), fine);
  m.browser.webRequest.onCompleted.fire({ tabId: 1, url: piece, proxyInfo: socks }); // (nothing to clear)
  same(await unlock(), fine);
});
