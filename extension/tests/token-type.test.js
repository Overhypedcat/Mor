// content/token-type.js (in the page's own world) and content/token-type-relay.js: the page's own access token
// request for its main player goes out as the embed player while the ad blocker is on, nothing else changes, and
// the page's fetch gets every request on as it was otherwise.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { forcedBody, hook, OFF_KEY } = require("../content/token-type.js");

const ask = (playerType, operationName = "PlaybackAccessToken") => ({ operationName,
  variables: { isLive: true, login: "someone", isVod: false, vodID: "", playerType, platform: "web" } });

test("the main player's token request is asked as the embed player", () => {
  const body = forcedBody(JSON.stringify(ask("site")));
  assert.strictEqual(JSON.parse(body).variables.playerType, "embed");
  assert.strictEqual(JSON.parse(body).variables.login, "someone");
});

test("in a batch, only the main player's token requests change", () => {
  const body = forcedBody(JSON.stringify([ask("frontpage"), ask("site"), { operationName: "Other", variables: { playerType: "site" } }]));
  assert.deepStrictEqual(JSON.parse(body).map((o) => o.variables.playerType), ["frontpage", "embed", "site"]);
});

test("other requests, other players and bodies that aren't JSON are left alone", () => {
  assert.strictEqual(forcedBody(JSON.stringify(ask("embed"))), null);
  assert.strictEqual(forcedBody(JSON.stringify(ask("site", "Chat"))), null);
  assert.strictEqual(forcedBody("PlaybackAccessToken {"), null);
  assert.strictEqual(forcedBody(undefined), null);
});

function fakePage(on = true) {
  const calls = [];
  const notes = [];
  const page = { fetch(...args) { calls.push({ args, self: this }); return "answer"; } };
  let state = on;
  hook(page, () => state, (text) => notes.push(text));
  return { page, calls, notes, set: (value) => { state = value; } };
}

test("the page's main player token request goes out as embed, said in the log, its own object untouched", () => {
  const t = fakePage();
  const init = { method: "POST", body: JSON.stringify(ask("site")), headers: { a: "b" } };
  assert.strictEqual(t.page.fetch("https://gql.twitch.tv/gql", init), "answer");
  assert.strictEqual(JSON.parse(t.calls[0].args[1].body).variables.playerType, "embed");
  assert.strictEqual(t.calls[0].args[1].headers.a, "b");
  assert.strictEqual(JSON.parse(init.body).variables.playerType, "site");
  assert.strictEqual(t.calls[0].self, t.page);
  assert.strictEqual(t.notes.length, 1);
});

test("the changed token request goes without the page's device id, whatever form its headers take", () => {
  const t = fakePage();
  const body = JSON.stringify(ask("site"));
  t.page.fetch("https://gql.twitch.tv/gql", { method: "POST", body, headers: { "X-Device-Id": "d", "Client-ID": "c" } });
  t.page.fetch("https://gql.twitch.tv/gql", { method: "POST", body, headers: [["Device-ID", "d"], ["Authorization", "OAuth x"]] });
  const map = new Map([["x-device-id", "d"], ["client-version", "v"]]);
  t.page.fetch("https://gql.twitch.tv/gql", { method: "POST", body, headers: map });
  t.page.fetch("https://gql.twitch.tv/gql", { method: "POST", body });
  assert.deepStrictEqual(t.calls.map((c) => c.args[1].headers), [{ "Client-ID": "c" }, { Authorization: "OAuth x" },
    { "client-version": "v" }, undefined]);
});

test("every other request reaches the page's fetch exactly as it was made", () => {
  const t = fakePage();
  const request = { url: "https://gql.twitch.tv/gql" };
  t.page.fetch(request);
  t.page.fetch("https://usher.ttvnw.net/x.m3u8", { method: "GET" });
  const frozen = Object.freeze({ method: "POST", body: JSON.stringify(ask("embed")) });
  t.page.fetch("https://gql.twitch.tv/gql", frozen);
  assert.deepStrictEqual(t.calls.map((c) => c.args.length), [1, 2, 2]);
  assert.strictEqual(t.calls[0].args[0], request);
  assert.strictEqual(t.calls[2].args[1], frozen);
});

test("with the ad blocker off, the request goes out as the page made it", () => {
  const t = fakePage(false);
  t.page.fetch("https://gql.twitch.tv/gql", { method: "POST", body: JSON.stringify(ask("site")) });
  assert.strictEqual(JSON.parse(t.calls[0].args[1].body).variables.playerType, "site");
  t.set(true);
  t.page.fetch("https://gql.twitch.tv/gql", { method: "POST", body: JSON.stringify(ask("site")) });
  assert.strictEqual(JSON.parse(t.calls[1].args[1].body).variables.playerType, "embed");
});

function relay(adblock) {
  const stored = new Map();
  const listeners = [];
  const events = {};
  const notes = [];
  const sandbox = {
    window: { localStorage: { setItem: (k, v) => stored.set(k, v), removeItem: (k) => stored.delete(k) } },
    document: { addEventListener: (type, fn) => { events[type] = fn; } },
    browser: {
      storage: { local: { get: async () => (adblock == null ? {} : { adblock }) },
        onChanged: { addListener: (fn) => listeners.push(fn) } },
      runtime: { sendMessage: async (m) => { notes.push(m); } },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../content/token-type-relay.js"), "utf8"), sandbox);
  return { stored, listeners, events, notes };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the relay keeps the ad blocker's switch where the page script reads it, and passes its notes to the log", async () => {
  const r = relay(false);
  await settle();
  assert.strictEqual(r.stored.get(OFF_KEY), "1");
  r.listeners[0]({ adblock: { newValue: true } });
  assert.strictEqual(r.stored.has(OFF_KEY), false);
  r.events["mor-note"]({ detail: "Page's own stream token asked as Twitch's embed player (was site)" });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r.notes)),
    [{ type: "media-note", text: "Page's own stream token asked as Twitch's embed player (was site)" }]);
});

test("the relay passes on only what the page script says, not other scripts' events", async () => {
  const r = relay(true);
  await settle();
  r.events["mor-note"]({ detail: "Anything at all" });
  r.events["mor-note"]({ detail: "Couldn't ask the page's stream token as the embed player: frozen" });
  assert.deepStrictEqual(r.notes.map((n) => n.text), ["Couldn't ask the page's stream token as the embed player: frozen"]);
});
