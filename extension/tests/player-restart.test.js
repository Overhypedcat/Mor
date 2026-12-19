// content/player-restart.js against a fake Twitch page: the player of the video being watched is paused and played
// (or played) through its component's media player, the small player in a corner is left alone, and what can't be
// done is said.
const test = require("node:test");
const assert = require("node:assert");
const MorPlayerRestart = require("../content/player-restart.js");

// A page whose React tree holds a component per [video, how its media player names it].
function page(players, { rootKey = "__reactContainer$abc" } = {}) {
  const calls = [];
  const components = players.map(([name, video, shape = "core"]) => {
    const sink = { mediaSinkManager: { video } };
    const mediaPlayerInstance = shape === "core" ? { core: sink } : { playerInstance: { core: sink } };
    mediaPlayerInstance.pause = () => calls.push([name, "pause"]);
    mediaPlayerInstance.play = () => calls.push([name, "play"]);
    return { stateNode: { props: { mediaPlayerInstance }, setSrc: (options) => calls.push([name, options]) } };
  });
  // a few levels of plain components, the players among them as siblings
  const top = { stateNode: null, child: { stateNode: { props: {} } } };
  let last = top.child;
  for (const c of components) {
    last.sibling = c;
    last = c;
  }
  const root = { [rootKey]: top };
  return { calls, window: { document: { querySelector: (s) => (s === "#root" ? root : null) } } };
}

test("the player of the video being watched is the one paused and played, whatever its media player's shape", () => {
  const watched = { id: "main" };
  const p = page([["corner", { id: "mini" }], ["main", watched, "playerInstance"]]);
  same(MorPlayerRestart.pausePlay(watched, p.window), { ok: true, how: "pause/play" });
  same(p.calls, [["main", "pause"], ["main", "play"]]);
});

test("the page's only player is paused and played even when its video can't be told", () => {
  const p = page([["only", { id: "other" }]]);
  same(MorPlayerRestart.pausePlay({ id: "x" }, p.window), { ok: true, how: "pause/play, the page's only player" });
  assert.strictEqual(p.calls.length, 2);
});

test("what can't be done is said, and nothing is done: no video, no tree, no player, players not told apart", () => {
  assert.match(MorPlayerRestart.pausePlay(null, page([]).window).why, /no stream is playing/);
  const bare = { document: { querySelector: () => ({}) } };
  assert.match(MorPlayerRestart.pausePlay({}, bare).why, /isn't built the way Mor knows/);
  assert.match(MorPlayerRestart.pausePlay({}, page([]).window).why, /no way to start again/);
  const two = page([["a", { id: "a" }], ["b", { id: "b" }]]);
  assert.match(MorPlayerRestart.pausePlay({ id: "c" }, two.window).why, /wasn't told apart/);
  assert.strictEqual(two.calls.length, 0);
});

function same(actual, expected) {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);
}

test("a media player that can't say where it plays is passed over, not thrown on", () => {
  const watched = {};
  const p = page([["main", watched]]);
  const root = p.window.document.querySelector("#root");
  const props = root.__reactContainer$abc.child.sibling.stateNode.props;
  props.mediaPlayerInstance = { get core() { throw new Error("torn down"); } };
  assert.strictEqual(MorPlayerRestart.videoOf(props.mediaPlayerInstance), null);
});

test("a page with React's older root is read too", () => {
  const watched = {};
  const p = page([["main", watched]]);
  const root = p.window.document.querySelector("#root");
  root._reactRootContainer = { _internalRoot: { current: root.__reactContainer$abc } };
  delete root.__reactContainer$abc;
  same(MorPlayerRestart.pausePlay(watched, p.window), { ok: true, how: "pause/play" });
});

test("pause/play: the player of the video being watched is paused and played at once, not loaded again", () => {
  const watched = { id: "main" };
  const p = page([["corner", { id: "mini" }], ["main", watched]]);
  same(MorPlayerRestart.pausePlay(watched, p.window), { ok: true, how: "pause/play" });
  same(p.calls, [["main", "pause"], ["main", "play"]]);
});

test("pause/play says what it can't do: no stream, a player without pause and play, one that throws", () => {
  assert.match(MorPlayerRestart.pausePlay(null, page([]).window).why, /no stream is playing/);
  const watched = { id: "main" };
  const p = page([["main", watched]]);
  const player = p.window.document.querySelector("#root")["__reactContainer$abc"].child.sibling.stateNode.props.mediaPlayerInstance;
  delete player.pause;
  assert.match(MorPlayerRestart.pausePlay(watched, p.window).why, /no pause and play/);
  player.pause = () => { throw new TypeError("gone"); };
  same(MorPlayerRestart.pausePlay(watched, p.window), { ok: false, why: "TypeError: gone" });
});

test("pause/play leaves a paused stream alone unless it stopped itself (their own play puts the sound in step)", () => {
  const watched = { id: "main", paused: true };
  const p = page([["main", watched]]);
  same(MorPlayerRestart.pausePlay(watched, p.window), { ok: true, how: "skipped, paused by the viewer" });
  same(MorPlayerRestart.pausePlay(watched, p.window, false), { ok: true, how: "skipped, paused by the viewer" });
  same(p.calls, []);
});

test("pause/play plays a player that stopped itself (a break waited out on empty pieces)", () => {
  const watched = { id: "main", paused: true };
  const p = page([["main", watched]]);
  same(MorPlayerRestart.pausePlay(watched, p.window, true), { ok: true, how: "played (it had stopped itself)" });
  same(p.calls, [["main", "play"]]);
  const player = p.window.document.querySelector("#root")["__reactContainer$abc"].child.sibling.stateNode.props.mediaPlayerInstance;
  watched.paused = false;
  player.isPaused = () => true; // (Twitch's player says so, its video not yet)
  same(MorPlayerRestart.pausePlay(watched, p.window, true).how, "played (it had stopped itself)");
});

test("play: Twitch's player of the video being watched is told to play, as its own button does", () => {
  const watched = { id: "main" };
  const p = page([["corner", { id: "mini" }], ["main", watched]]);
  same(MorPlayerRestart.play(watched, p.window), { ok: true, how: "Twitch's player" });
  same(p.calls, [["main", "play"]]);
  assert.match(MorPlayerRestart.play(null, p.window).why, /no stream is playing/);
  const player = p.window.document.querySelector("#root")["__reactContainer$abc"].child.sibling.sibling.stateNode.props.mediaPlayerInstance;
  player.play = () => { throw new TypeError("gone"); };
  same(MorPlayerRestart.play(watched, p.window), { ok: false, why: "TypeError: gone" });
});

test("restart: Twitch's player of the video being watched loads its stream again (setSrc), the corner's is left", () => {
  const watched = { id: "main" };
  const p = page([["corner", { id: "mini" }], ["main", watched]]);
  const cloned = [];
  same(MorPlayerRestart.restart(watched, p.window, (object, into) => { cloned.push(into); return object; }),
    { ok: true, how: "setSrc" });
  same(p.calls, [["main", { isNewMediaPlayerInstance: false }]]);
  assert.strictEqual(cloned[0], p.window, "the options are handed into the page's own world");
  assert.match(MorPlayerRestart.restart(null, p.window).why, /no stream is playing/);
  const loader = p.window.document.querySelector("#root")["__reactContainer$abc"].child.sibling.sibling.stateNode;
  loader.setSrc = () => { throw new TypeError("gone"); };
  same(MorPlayerRestart.restart(watched, p.window), { ok: false, why: "TypeError: gone" });
});
