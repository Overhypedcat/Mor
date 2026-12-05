// content/mini-player.js and .css: Twitch's small picture-by-picture player is named in the log as its markup, and the
// stylesheet hides the same parts the script looks for, never the main player or the chat.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { named, described, hiddenPart, SELECTOR, ATTRIBUTE, KEEP, KEEP_INSIDE } = require("../content/mini-player.js");

const element = (tagName, className, attributes = {}, parentElement = null) => ({
  tagName, className, parentElement, getAttribute: (name) => attributes[name] || null });

test("an element is named by its tag, classes and Twitch's own attributes", () => {
  const player = element("DIV", " picture-by-picture-player  pbyp ", { "data-a-target": "pbyp", "data-a-player-type": "picture-by-picture" });
  assert.strictEqual(named(player),
    "div.picture-by-picture-player.pbyp[data-a-target=pbyp][data-a-player-type=picture-by-picture]");
  assert.strictEqual(named(element("SVG", { baseVal: "x" })), "svg");
  assert.strictEqual(named(null), "?");
});

test("an element is described with its parents, innermost first, a few levels up", () => {
  let at = null;
  for (const name of ["html", "body", "main", "section", "aside", "div"]) at = element(name.toUpperCase(), name + "-c", {}, at);
  assert.strictEqual(described(at), "div.div-c < aside.aside-c < section.section-c < main.main-c < body.body-c");
});

test("the stylesheet hides what the script looks for, only while the ad blocker is on, never the main player or chat", () => {
  const css = fs.readFileSync(path.join(__dirname, "../content/mini-player.css"), "utf8");
  const rule = css.slice(css.indexOf("html["), css.indexOf("{"));
  assert.ok(rule.startsWith(`html[${ATTRIBUTE}] :is(`));
  const inside = rule.slice(rule.indexOf(":is(") + 4, rule.indexOf("):not("));
  assert.deepStrictEqual(inside.split(",").map((s) => s.trim()), SELECTOR.split(",").map((s) => s.trim()));
  assert.ok(rule.includes(`:not(${KEEP})`));
  assert.ok(rule.includes(`:not(:has(${KEEP_INSIDE}))`));
  assert.ok(!/\)\s+:not/.test(rule), "no space before :not (that would select inside instead)");
  assert.ok(css.includes("display: none !important"));
});

test("the part named in the log is the outermost hidden one holding an element", () => {
  // (a fake element answering matches() for the few selectors used)
  const part = (name, parentElement, { hide = false, keep = false, holds = false } = {}) => ({
    tagName: "DIV", className: name, parentElement,
    matches: (selector) => (selector === SELECTOR ? hide : selector === KEEP ? keep : false),
    querySelector: () => (holds ? {} : null) });
  const page = part("page", null, { hide: true, holds: true }); // (holds the chat: kept)
  const outer = part("pbyp-outer", page, { hide: true });
  const inner = part("pbyp-inner", outer, { hide: true });
  const video = part("video", inner);
  assert.strictEqual(hiddenPart(video), outer);
  assert.strictEqual(hiddenPart(inner), outer);
  assert.strictEqual(hiddenPart(page), null);
  const inMain = part("pbyp-in-main", part("main-player", null, { keep: true }), { hide: true, keep: true });
  assert.strictEqual(hiddenPart(inMain), null);
});
