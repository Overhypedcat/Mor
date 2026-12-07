// The ad blocker's banner on the player: put over the player it's told, moved when the player changes, taken away
// when there's nothing to say, against a stand-in for the page.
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
const { Banner, textAt, coverLeft, coverText, COVER_STOPS } = require("../content/ad-banner.js");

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

test("the cover's time: the ad left past the newest segment, plus how far the picture was behind, less what it played", () => {
  assert.strictEqual(coverLeft(null, 0, 0), null);
  assert.strictEqual(coverLeft({ endsInMs: null }, 0, 0), null);
  assert.strictEqual(coverLeft({ endsInMs: 24000 }, 3000, 4000), 23000);
  assert.strictEqual(coverText(23000), "Ad ends in 0:23");
  assert.strictEqual(coverText(61500), "Ad ends in 1:02");
  assert.strictEqual(coverText(200), "Ad ends in 0:01", "never 0:00 while it is on");
  assert.strictEqual(coverText(null), "Ad playing, waiting for it to end");
  // a stream waiting on the ad: past its count it doesn't stand at 0:01, it says what it waits for
  assert.strictEqual(coverText(200, true), "Ad ends in 0:01");
  assert.strictEqual(coverText(0, true), "Ad over, waiting for the stream");
  assert.strictEqual(coverText(-3000, true), "Ad over, waiting for the stream");
  assert.strictEqual(coverText(null, true), "Waiting for the ad to end");
});

test("the cover blacks out the player with the time, hides the label, and comes off cleanly", () => {
  const banner = new Banner();
  const player = fake("player");
  banner.show(player, "Waiting for ad-free feed");
  banner.cover(player, "Ad ends in 0:23");
  banner.show(player, null); // (the label is not shown under the cover)
  assert.deepStrictEqual(player.children, [banner.host]);
  assert.ok(banner.coverBox.classList.contains("on"));
  assert.strictEqual(banner.time.textContent, "Ad ends in 0:23");
  assert.strictEqual(banner.label.hidden, true);
  banner.cover(player, "Ad ends in 0:23"); // every half second: nothing drawn again
  assert.strictEqual(player.appends, 1);
  banner.cover(player, null);
  banner.show(player, null);
  assert.ok(!banner.coverBox.classList.contains("on"));
  assert.deepStrictEqual(player.children, [], "nothing left over the player");
});

test("while the cover is on, only Twitch's control bar and its menus take clicks on the player", () => {
  const { passes } = require("../content/ad-banner.js");
  // (an element whose closest() answers from the selectors it is inside)
  const at = (...inside) => ({ closest: (selector) => (inside.some((part) => selector.includes(part)) ? {} : null) });
  assert.ok(passes(at('[data-a-target="player-controls"]')), "the control bar: pause, sound, fullscreen");
  assert.ok(passes(at('[data-a-target^="player-settings"]')), "the settings menu");
  assert.ok(passes(at('[role="menu"]')));
  assert.ok(!passes(at()), "Twitch's click layer, the ad, the picture");
  assert.ok(!passes(null));
  for (const type of ["click", "dblclick", "mousedown", "mouseup", "pointerdown", "pointerup", "auxclick"]) {
    assert.ok(COVER_STOPS.includes(type), type);
  }
  const banner = new Banner();
  assert.strictEqual(banner.host.style.set["pointer-events"], "none !important", "the banner itself takes no click");
});
