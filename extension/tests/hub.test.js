// The hub (Mor's popup) against a fake page and background: its report buttons save one report per press however
// often they're pressed, say where it went or why it didn't, and that note goes away by itself.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function element(id) {
  const listeners = {};
  const classes = new Set();
  return {
    id, hidden: false, textContent: "", disabled: false, className: "", open: false, value: "", files: [], title: "",
    attributes: {}, children: [],
    classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)), contains: (n) => classes.has(n) },
    setAttribute(name, value) { this.attributes[name] = value; },
    getAttribute(name) { return this.attributes[name]; },
    listeners,
    addEventListener(type, fn) { listeners[type] = fn; },
    append(...nodes) { this.children.push(...nodes); },
    click() { return listeners.click && listeners.click(); },
  };
}

function load({ filterOn = true, stored = {} } = {}) {
  const elements = new Map();
  const timers = [];
  const asked = [];
  let answerReport = null;
  const state = {
    tabId: 1, helper: { connected: true, error: null, lastError: null, missing: false, version: "2.0.1", tunnel: true,
      javascript: true }, servers: [], inUse: null, unlockOn: false, loggedIn: true, adblockOn: true,
    ads: { activity: "No ads so far", banner: null, breaks: 0, problem: null },
    guard: { tabId: 1, problem: null },
    tab: { channel: "someone", hevc: true, filterOn, audio: null,
      filter: { state: "listening", problem: null, step: null, retryAt: 0, stepUntil: 0, problemUntil: 0 }, unlock: null },
  };
  const browser = {
    runtime: {
      connect: () => ({}),
      getManifest: () => ({ version: "2.0.1" }),
      getURL: (p) => p,
      sendMessage: (message) => {
        asked.push(message);
        if (message.type === "report") return new Promise((resolve) => { answerReport = resolve; });
        if (message.type === "servers") return Promise.resolve({ servers: [], error: null });
        return Promise.resolve(JSON.parse(JSON.stringify(state)));
      },
    },
    tabs: {
      query: async () => [{ id: 1 }],
      // the stream's tab, for the Ear condom's graph: the ports it was asked for
      connect: (tabId, info) => {
        const port = { tabId, name: info.name, listeners: [], gone: [], disconnected: false,
          onMessage: { addListener: (fn) => port.listeners.push(fn) },
          onDisconnect: { addListener: (fn) => port.gone.push(fn) },
          disconnect() { this.disconnected = true; } };
        ports.push(port);
        return port;
      },
    },
    storage: {
      local: {
        get: async (keys) => Object.fromEntries([].concat(keys).filter((k) => k in stored).map((k) => [k, stored[k]])),
        set: async (values) => { saved.push(values); Object.assign(stored, values); },
      },
      onChanged: { addListener: () => {} },
    },
  };
  const ports = [];
  const saved = [];
  const frames = [];
  const document = {
    body: element("body"),
    getElementById: (id) => { if (!elements.has(id)) elements.set(id, element(id)); return elements.get(id); },
    createElement: (tag) => element(tag),
    createElementNS: (ns, tag) => element(tag),
  };
  const context = {
    browser, document, location: { search: "" }, URLSearchParams, console, Date, Promise, JSON, Math,
    setInterval: () => 0,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
    window: { close: () => {}, devicePixelRatio: 1 },
    requestAnimationFrame: (fn) => { frames.push(fn); return frames.length; },
    performance: { now: () => 0 },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
  };
  vm.createContext(context);
  for (const file of ["../lib/shared.js", "../hub/guard-graph.js", "../hub/hub.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, file), "utf8"), context, { filename: file });
  }
  return { $: document.getElementById, asked, timers, state, context, ports, saved, frames, stored,
    answer: (reply) => answerReport(reply) };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("one press saves one report, however often it's pressed, and the note says where it went", async () => {
  const h = load();
  await settle();
  const button = h.$("ads-report");
  assert.strictEqual(button.disabled, false);
  button.click();
  button.click();
  button.click();
  await settle();
  assert.strictEqual(h.asked.filter((m) => m.type === "report").length, 1);
  assert.strictEqual(button.disabled, true);
  assert.strictEqual(h.$("ads-note").textContent, "Saving a report");
  h.answer({ path: "C:\\Users\\a\\AppData\\Local\\Mor\\reports\\20261204-101010 ads" });
  await settle();
  assert.strictEqual(h.$("ads-note").textContent, "Report saved in Mor\\reports\\20261204-101010 ads");
  assert.strictEqual(h.$("ads-note").hidden, false);
  assert.strictEqual(button.disabled, false);
  // it goes away by itself
  h.timers.filter((t) => t.ms === 20000).forEach((t) => t.fn());
  assert.strictEqual(h.$("ads-note").hidden, true);
});

test("a report that wasn't saved says why, in red, and that goes away too", async () => {
  const h = load();
  await settle();
  h.$("filter-report").click();
  await settle();
  h.answer({ error: "Report not saved | The report couldn't be written: disk full" });
  await settle();
  assert.strictEqual(h.$("filter-note").textContent, "Report not saved: The report couldn't be written: disk full");
  assert.ok(h.$("filter-note").classList.contains("bad"));
  h.timers.filter((t) => t.ms === 20000).forEach((t) => t.fn());
  assert.strictEqual(h.$("filter-note").hidden, true);
});

test("the music filter's note goes on and clears with the filter switched off meanwhile", async () => {
  const h = load();
  await settle();
  h.$("filter-report").click();
  await settle();
  h.state.tab.filterOn = false; // switched off while the report is being saved
  await h.context.refresh();
  h.answer({ path: "C:/x/Mor/reports/r music" });
  await settle();
  assert.strictEqual(h.$("filter-note").textContent, "Report saved in Mor/reports/r music");
  h.timers.filter((t) => t.ms === 20000).forEach((t) => t.fn());
  assert.strictEqual(h.$("filter-note").hidden, true, "not left on the screen");
});

test("the ad blocker's report button works for a stream playing in the small player of another tab", async () => {
  const h = load();
  h.state.tab = null; // (the hub opened on a page that isn't Twitch's)
  h.state.ads = { activity: "Blocking an ad break", banner: "Blocking ads (1080p)", breaks: 0, problem: null };
  await settle();
  await h.context.refresh();
  assert.strictEqual(h.$("ads-report").hidden, false);
  assert.strictEqual(h.$("ads-report").disabled, false);
});

test("without the helper there are no report buttons: nothing could save one", async () => {
  const h = load();
  h.state.helper = { ...h.state.helper, connected: false, missing: true };
  await settle();
  await h.context.refresh();
  assert.strictEqual(h.$("ads-report").hidden, true);
});

test("the Ear condom's switch: each press flips it and is saved, in order", async () => {
  const h = load();
  await settle();
  const button = h.$("guard-switch");
  assert.strictEqual(button.getAttribute("aria-checked"), "false");
  assert.strictEqual(h.$("guard-body").hidden, true);
  button.click();
  button.click();
  button.click();
  await settle();
  assert.deepStrictEqual(h.saved.map((v) => v.guardOn), [true, false, true]);
  assert.strictEqual(button.getAttribute("aria-checked"), "true");
  assert.strictEqual(h.$("guard-body").hidden, false); // the graph and the limit show while it's on
});

test("the Ear condom's limit follows the slider at once, saved at most every so often while dragged", async () => {
  const h = load({ stored: { guardOn: true, guardDb: -24 } });
  await settle();
  const slider = h.$("guard-limit");
  assert.strictEqual(slider.value, "-24");
  assert.strictEqual(h.$("guard-value").textContent, "-24 dB");
  for (const value of ["-25", "-26", "-30"]) {
    slider.value = value;
    slider.listeners.input();
  }
  assert.strictEqual(h.$("guard-value").textContent, "-30 dB");
  const timer = h.timers.filter((t) => t.ms === 100);
  assert.strictEqual(timer.length, 1); // one save waiting, not one per step
  timer[0].fn();
  slider.listeners.change(); // let go
  assert.deepStrictEqual(h.saved.map((v) => v.guardDb), [-30, -30]);
});

test("the Ear condom's graph is fed by the stream's tab while it's on, and an audio problem shows under it", async () => {
  const h = load({ stored: { guardOn: true } });
  await settle();
  await settle();
  assert.strictEqual(h.ports.length, 1);
  assert.strictEqual(h.ports[0].tabId, 1);
  assert.strictEqual(h.ports[0].name, "mor-levels");
  h.state.guard.problem = "Click the stream | Firefox lets Mor hear the stream only after a click on the page";
  h.$("guard-switch").click(); // off: no longer watched
  assert.strictEqual(h.ports[0].disconnected, true);
  h.$("guard-switch").click();
  assert.strictEqual(h.ports.length, 2);
  assert.strictEqual(h.$("guard-status").hidden, true); // (the hub hasn't heard of the problem yet)
  await h.context.refresh();
  assert.strictEqual(h.$("guard-status").hidden, false);
  assert.strictEqual(h.$("guard-text").textContent, "Click the stream");
  assert.strictEqual(h.ports.length, 2); // (the same tab: still the same port)
});

test("the graph's scale: the limit's line and the levels sit where their dB say", () => {
  const { points, yOf, SPAN_MS } = require("../hub/guard-graph.js");
  assert.strictEqual(yOf(0, 100), 0);
  assert.strictEqual(yOf(-60, 100), 100);
  assert.strictEqual(yOf(-30, 100), 50);
  assert.strictEqual(yOf(-120, 100), 100); // (silence at the bottom, not off it)
  const shown = points([{ t: 0, level: -30 }, { t: SPAN_MS / 2, level: -6 }, { t: SPAN_MS, level: 0 }], SPAN_MS, 200, 100);
  assert.deepStrictEqual(shown, [[0, 50], [100, 10], [200, 0]]);
  assert.deepStrictEqual(points([{ t: 0, level: -30 }], SPAN_MS * 2, 200, 100), []); // gone off the left
});

test("the Ear condom's card says why its graph stands still: no stream, the stream muted", async () => {
  const h = load({ stored: { guardOn: true } });
  h.state.guard = null; // no Twitch tab
  await h.context.refresh();
  assert.strictEqual(h.$("guard-status").hidden, false);
  assert.strictEqual(h.$("guard-text").textContent, "No stream open");
  assert.strictEqual(h.$("guard-dot").className, "dot "); // (not a problem)
  h.state.guard = { tabId: 1, problem: null, note: "Stream muted" };
  await h.context.refresh();
  assert.strictEqual(h.$("guard-text").textContent, "Stream muted");
  h.state.guard.note = null;
  await h.context.refresh();
  assert.strictEqual(h.$("guard-status").hidden, true);
});

test("the Ear condom's switch: a save that fails is said and the switch shows what's stored", async () => {
  const h = load();
  await settle();
  h.context.browser.storage.local.set = () => Promise.reject(new Error("disk full"));
  h.$("guard-switch").click();
  await settle();
  await settle();
  assert.strictEqual(h.$("guard-switch").getAttribute("aria-checked"), "false");
  assert.strictEqual(h.$("guard-text").textContent, "Not saved");
  assert.match(h.$("guard-detail").textContent, /disk full/);
});

test("on Linux the setup steps, the helper's problems and the VPN guide name Linux's installer and platform", async () => {
  const h = load();
  h.state.os = "linux";
  h.state.helper = { ...h.state.helper, version: "1.0.0", javascript: false };
  await settle();
  await h.context.refresh();
  assert.strictEqual(h.$("setup-installer").textContent, 'sh "Install Mor.sh"');
  assert.strictEqual(h.$("vpn-platform").textContent, "Linux");
  assert.match(h.$("helper-error").textContent, /JavaScript runtime missing: run Install Mor\.sh again/);
  assert.match(h.$("helper-error").textContent, /older than Mor 2\.0\.1: run Install Mor\.sh from the latest release/);
  h.state.os = "win";
  await h.context.refresh();
  assert.strictEqual(h.$("setup-installer").textContent, "Install Mor.cmd");
  assert.strictEqual(h.$("vpn-platform").textContent, "Windows");
  assert.match(h.$("helper-error").textContent, /Node\.js missing: run Install Mor\.cmd again/);
});
