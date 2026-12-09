// content/player-restart.js against a fake Twitch page: the player of the video being watched is started again
// through its component's setSrc, the small player in a corner is left alone, and what can't be done is said.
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

test("the player of the video being watched loads its stream again, and only that one", () => {
  const watched = { id: "main" };
  const p = page([["corner", { id: "mini" }], ["main", watched, "playerInstance"]]);
  same(MorPlayerRestart.restart(watched, p.window), { ok: true, how: "setSrc" });
  same(p.calls, [["main", { isNewMediaPlayerInstance: false }]]);
});

test("the page's only player is started again even when its video can't be told", () => {
  const p = page([["only", { id: "other" }]]);
  same(MorPlayerRestart.restart({ id: "x" }, p.window), { ok: true, how: "setSrc, the page's only player" });
  assert.strictEqual(p.calls.length, 1);
});

test("what can't be done is said, and nothing is started: no video, no tree, no player, players not told apart", () => {
  assert.match(MorPlayerRestart.restart(null, page([]).window).why, /no stream is playing/);
  const bare = { document: { querySelector: () => ({}) } };
  assert.match(MorPlayerRestart.restart({}, bare).why, /isn't built the way Mor knows/);
  assert.match(MorPlayerRestart.restart({}, page([]).window).why, /no way to start again/);
  const two = page([["a", { id: "a" }], ["b", { id: "b" }]]);
  assert.match(MorPlayerRestart.restart({ id: "c" }, two.window).why, /wasn't told apart/);
  assert.strictEqual(two.calls.length, 0);
});

test("a player that throws is said with its error, not thrown on", () => {
  const watched = {};
  const p = page([["main", watched]]);
  const root = p.window.document.querySelector("#root");
  root.__reactContainer$abc.child.sibling.stateNode.setSrc = () => { throw new TypeError("gone"); };
  same(MorPlayerRestart.restart(watched, p.window), { ok: false, why: "TypeError: gone" });
});

test("the options are handed to the page as its own (cloneInto)", () => {
  const watched = {};
  const p = page([["main", watched]]);
  MorPlayerRestart.restart(watched, p.window, (object, into) => ({ ...object, cloned: into === p.window }));
  same(p.calls, [["main", { isNewMediaPlayerInstance: false, cloned: true }]]);
});

function same(actual, expected) {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);
}

test("of two components loading the same player, one is asked: one load, as 7TV does", () => {
  const watched = {};
  const p = page([["outer", watched], ["inner", watched]]);
  MorPlayerRestart.restart(watched, p.window);
  assert.strictEqual(p.calls.length, 1);
});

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
  same(MorPlayerRestart.restart(watched, p.window), { ok: true, how: "setSrc" });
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

test("pause/play leaves a stream the viewer paused alone (their own play puts the sound in step)", () => {
  const watched = { id: "main", paused: true };
  const p = page([["main", watched]]);
  same(MorPlayerRestart.pausePlay(watched, p.window), { ok: true, how: "skipped, paused by the viewer" });
  same(p.calls, []);
  const player = p.window.document.querySelector("#root")["__reactContainer$abc"].child.sibling.stateNode.props.mediaPlayerInstance;
  watched.paused = false;
  player.isPaused = () => true;
  same(MorPlayerRestart.pausePlay(watched, p.window).how, "skipped, paused by the viewer");
  same(p.calls, []);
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
