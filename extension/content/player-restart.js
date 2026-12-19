// Twitch's player in the page, as its own controls work it: paused and played again at once after an ad break (its
// sound starts anew with the picture: vaft's PauseResumePlayer), played (a stream it left paused as it loaded), or
// started again (the 1440p unlock's qualities, found after the stream had started on Twitch's own).
// Found as 7TV and vaft find it: the React component that has setSrc for the media player of the video watched.
const MorPlayerRestart = (() => {
  const MOST_NODES = 300000; // (Twitch's page is a few thousand components: past this something is wrong)

  // The root of the React component tree of the page, or null.
  function reactRoot(page) {
    const root = page.document.querySelector("#root");
    if (!root) return null;
    const container = root._reactRootContainer;
    if (container && container._internalRoot && container._internalRoot.current) return container._internalRoot.current;
    for (const key of Object.keys(root)) if (key.startsWith("__reactContainer")) return root[key];
    return null;
  }

  // Every component in the tree that wanted() takes.
  function findAll(root, wanted) {
    const found = [];
    const stack = [root];
    for (let seen = 0; stack.length && seen < MOST_NODES; seen++) {
      const node = stack.pop();
      if (!node) continue;
      if (node.stateNode && wanted(node.stateNode)) found.push(node.stateNode);
      if (node.sibling) stack.push(node.sibling);
      if (node.child) stack.push(node.child);
    }
    return found;
  }

  // The video a media player plays into (as 7TV finds it), or null.
  function videoOf(mediaPlayer) {
    try {
      const core = mediaPlayer.core || (mediaPlayer.playerInstance && mediaPlayer.playerInstance.core);
      return core && core.mediaSinkManager ? core.mediaSinkManager.video : null;
    } catch (error) {
      return null;
    }
  }

  // video: the stream's <video> as the page has it (wrappedJSObject); page: the page's window.
  // The component that loads the video being watched: {loader, only (it was told apart only as the page's one
  // player)} or {why}.
  function loaderOf(video, page) {
    if (!video) return { why: "no stream is playing on the page" };
    const root = reactRoot(page);
    if (!root) return { why: "Twitch's page isn't built the way Mor knows (it may have changed)" };
    const loaders = findAll(root, (s) => typeof s.setSrc === "function" && s.props && s.props.mediaPlayerInstance);
    // (the one of the video being watched; the small player in a corner or a preview has its own)
    const own = loaders.filter((s) => videoOf(s.props.mediaPlayerInstance) === video);
    const pick = own.length ? own : loaders.length === 1 ? loaders : [];
    if (!pick.length) {
      return { why: loaders.length ? "Twitch's player of this stream wasn't told apart from its others"
        : "Twitch's player has no way to start again that Mor knows (it may have changed)" };
    }
    return { loader: pick[0], only: !own.length };
  }

  const failure = (error) => ({ ok: false,
    why: `${error && error.name ? error.name : "Error"}: ${error && error.message ? error.message : error}` });

  // Twitch's player paused and played again at once, in the same session (no new stream asked, so no new ad): its
  // sound output starts anew with the picture (vaft's ReloadPlayerAfterAd = false). A paused player is left paused
  // (the viewer's pause: a click, a key, a media key or earbuds' button), unless stoppedItself: it paused when it ran
  // out of picture (a break waited out on empty pieces: seen live 2026-12-14), and is played.
  function pausePlay(video, page, stoppedItself = false) {
    try {
      const found = loaderOf(video, page);
      if (!found.loader) return { ok: false, why: found.why };
      const player = found.loader.props.mediaPlayerInstance;
      if (typeof player.pause !== "function" || typeof player.play !== "function") {
        return { ok: false, why: "Twitch's player has no pause and play that Mor knows (it may have changed)" };
      }
      // (paused by the viewer: left paused, as vaft does; their own play puts the sound in step)
      if ((typeof player.isPaused === "function" && player.isPaused()) || video.paused) {
        if (!stoppedItself) return { ok: true, how: "skipped, paused by the viewer" };
        player.play();
        return { ok: true, how: "played (it had stopped itself)" };
      }
      player.pause();
      player.play();
      return { ok: true, how: found.only ? "pause/play, the page's only player" : "pause/play" };
    } catch (error) {
      return failure(error);
    }
  }

  // Twitch's player told to play, as its own play button does (a stream it left paused when it loaded), so its
  // controls show the same. -> {ok: true, how} or {ok: false, why} (then the video itself may be played)
  function play(video, page) {
    try {
      const found = loaderOf(video, page);
      if (!found.loader) return { ok: false, why: found.why };
      const player = found.loader.props.mediaPlayerInstance;
      if (typeof player.play !== "function") {
        return { ok: false, why: "Twitch's player has no play that Mor knows (it may have changed)" };
      }
      player.play();
      return { ok: true, how: found.only ? "Twitch's player, the page's only one" : "Twitch's player" };
    } catch (error) {
      return failure(error);
    }
  }

  // Twitch's player started again on the same stream, as 7TV's "Restart player" button does (setSrc): it asks for
  // the stream's list of qualities again, which is how a stream that started on Twitch's own qualities moves to the
  // ones the 1440p unlock found. (A new session: not used at an ad break's end, where Twitch gave it an ad at once.)
  // clone: the page's cloneInto, for the object handed to the page's function. -> {ok, how} or {ok: false, why}
  function restart(video, page, clone = (object) => object) {
    try {
      const found = loaderOf(video, page);
      if (!found.loader) return { ok: false, why: found.why };
      found.loader.setSrc(clone({ isNewMediaPlayerInstance: false }, page));
      return { ok: true, how: found.only ? "setSrc, the page's only player" : "setSrc" };
    } catch (error) {
      return failure(error);
    }
  }

  return { pausePlay, play, restart, findAll, reactRoot, videoOf };
})();

if (typeof module !== "undefined") module.exports = MorPlayerRestart;
