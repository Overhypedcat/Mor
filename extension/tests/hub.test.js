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
    addEventListener(type, fn) { listeners[type] = fn; },
    append(...nodes) { this.children.push(...nodes); },
    click() { return listeners.click && listeners.click(); },
  };
}

function load({ filterOn = true } = {}) {
  const elements = new Map();
  const timers = [];
  const asked = [];
  let answerReport = null;
  const state = {
    tabId: 1, helper: { connected: true, error: null, lastError: null, missing: false, version: "2.0.1", tunnel: true,
      javascript: true }, servers: [], inUse: null, unlockOn: false, loggedIn: true, adblockOn: true,
    ads: { activity: "No ads so far", banner: null, breaks: 0, problem: null },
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
    tabs: { query: async () => [{ id: 1 }] },
  };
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
    window: { close: () => {} },
  };
  vm.createContext(context);
  for (const file of ["../lib/shared.js", "../hub/hub.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, file), "utf8"), context, { filename: file });
  }
  return { $: document.getElementById, asked, timers, state, context, answer: (reply) => answerReport(reply) };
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
