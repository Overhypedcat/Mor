// The ad blocker's label on the player: put over the player it's told, moved when the player changes, taken away
// when there's nothing to say, against a stand-in for the page; and its words with the time the ad has left.
const test = require("node:test");
const assert = require("node:assert");

function fake(tag) {
  const classes = new Set();
  const element = { tag, parentElement: null, children: [], attributes: {}, textContent: "", appends: 0, listeners: {},
    addEventListener(type, listener) { (element.listeners[type] = element.listeners[type] || []).push(listener); },
    classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name) },
    style: { set: {}, setProperty(name, value, priority) { this.set[name] = `${value} !${priority}`; } },
    attachShadow: () => fake("#shadow"),
    setAttribute(name, value) { element.attributes[name] = value; },
    append(...added) {
      for (const child of added) {
        if (child.parentElement) child.remove();
        element.children.push(child);
        child.parentElement = element;
        element.appends += 1;
      }
    },
    remove() {
      const list = element.parentElement.children;
      list.splice(list.indexOf(element), 1);
      element.parentElement = null;
    },
  };
  return element;
}
global.document = { createElement: fake };
const { Banner, labelText } = require("../content/ad-banner.js");

test("the label's words: the background's alone, or with the time the ad has left, by the clock", () => {
  assert.strictEqual(labelText(null, null, 0), null);
  assert.strictEqual(labelText("Blocking ads (720p)", null, 0), "Blocking ads (720p)");
  assert.strictEqual(labelText("No ad-free feed found", 42000, 0), "No ad-free feed found, ad ends in 0:42");
  assert.strictEqual(labelText("No ad-free feed found", 42000, 400), "No ad-free feed found, ad ends in 0:42", "a second begun counts whole");
  assert.strictEqual(labelText("No ad-free feed found", 95000, 0), "No ad-free feed found, ad ends in 1:35");
  assert.strictEqual(labelText("No ad-free feed found", 1000, 1000), "No ad-free feed found, ad ending");
  assert.strictEqual(labelText("No ad-free feed found", 1000, 9000), "No ad-free feed found, ad ending", "never below zero");
});

test("the label counts down one second at a time as the clock goes, never up", () => {
  const said = [];
  for (let now = 0; now <= 5000; now += 250) said.push(labelText("x", 5000, now));
  const seconds = said.map((s) => (/(\d+):(\d+)/.exec(s) || [0, 0, 0]).slice(1).reduce((m, x) => m * 60 + Number(x), 0));
  for (let i = 1; i < seconds.length; i++) assert.ok(seconds[i] <= seconds[i - 1]);
  assert.deepStrictEqual([...new Set(said)], ["x, ad ends in 0:05", "x, ad ends in 0:04", "x, ad ends in 0:03",
    "x, ad ends in 0:02", "x, ad ends in 0:01", "x, ad ending"]);
});

test("the banner lies over the player it's told, once, and says the words", () => {
  const banner = new Banner();
  const player = fake("player");
  banner.show(player, "Blocking ads (480p)");
  banner.show(player, "Blocking ads (480p)"); // every half second: nothing is drawn again
  assert.deepStrictEqual(player.children, [banner.host]);
  assert.strictEqual(player.appends, 1);
  assert.strictEqual(banner.label.textContent, "Blocking ads (480p)");
  assert.strictEqual(banner.host.attributes["data-mor"], "ad-banner");
  assert.strictEqual(banner.host.style.set["pointer-events"], "none !important"); // never takes a click
  assert.strictEqual(banner.host.style.set.position, "absolute !important"); // nor a place in the layout
  banner.show(player, "Blocking ads");
  assert.strictEqual(banner.label.textContent, "Blocking ads");
  assert.strictEqual(player.appends, 1);
});

test("the banner follows the stream to another player, and goes when there's nothing to say", () => {
  const banner = new Banner();
  const first = fake("player"), second = fake("player");
  banner.show(first, "Blocking ads");
  banner.show(second, "Blocking ads");
  assert.deepStrictEqual(first.children, []);
  assert.deepStrictEqual(second.children, [banner.host]);
  banner.show(second, null);
  assert.deepStrictEqual(second.children, []);
  banner.show(null, "Blocking ads"); // no player on the page: nowhere to show it
  banner.remove(); // (taking away what isn't there is nothing)
  assert.strictEqual(banner.host.parentElement, null);
  banner.show(first, "Blocking ads");
  assert.strictEqual(banner.label.textContent, "Blocking ads");
});

test("the banner sits under Twitch's own header while that shows, and back at the top after", () => {
  const banner = new Banner();
  const player = fake("player");
  banner.show(player, "Blocking ads");
  assert.strictEqual(banner.label.style.set["--below"], "0px !undefined");
  banner.show(player, "Blocking ads", 104);
  assert.strictEqual(banner.label.style.set["--below"], "104px !undefined");
  banner.show(player, "Blocking ads");
  assert.strictEqual(banner.label.style.set["--below"], "0px !undefined");
});


test("the label never covers the player nor takes a click: it is the only thing drawn", () => {
  const banner = new Banner();
  assert.strictEqual(banner.host.style.set["pointer-events"], "none !important");
  assert.strictEqual(Object.keys(require("../content/ad-banner.js")).sort().join(), "Banner,labelText,typing");
});
