// The ad blocker's banner on the player: put over the player it's told, moved when the player changes, taken away
// when there's nothing to say, against a stand-in for the page.
const test = require("node:test");
const assert = require("node:assert");

function fake(tag) {
  const element = { tag, parentElement: null, children: [], attributes: {}, textContent: "", appends: 0,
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
const { Banner, textAt } = require("../content/ad-banner.js");

test("the banner's words last until their end, then nothing", () => {
  assert.strictEqual(textAt(null, 100), null);
  assert.strictEqual(textAt({ banner: null, until: 0 }, 100), null);
  assert.strictEqual(textAt({ banner: "Blocking ads (480p)", until: 200 }, 100), "Blocking ads (480p)");
  assert.strictEqual(textAt({ banner: "Blocking ads (480p)", until: 200 }, 200), null);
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
