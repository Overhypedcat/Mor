// Starts Twitch's player again in the page (not the tab): fresh playlists, sound and picture lined up anew. The ad
// blocker asks for it when an ad break answered with an ad-free copy is over and Twitch's own stream is back:
// Twitch's web player lines its sound up with the picture only when it starts, so the switch back can leave the
// sound out of step until it starts again.
//
// As 7TV's "Restart player" button: the React component that has setSrc for the media player of the video being
// watched loads the same stream again (setSrc({isNewMediaPlayerInstance: false})).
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

  // video: the stream's <video> as the page has it (wrappedJSObject); page: the page's window; clone: (object,
  // page) -> the object as the page's (cloneInto). -> {ok: true, how} or {ok: false, why}
  function restart(video, page, clone = (object) => object) {
    try {
      if (!video) return { ok: false, why: "no stream is playing on the page" };
      const root = reactRoot(page);
      if (!root) return { ok: false, why: "Twitch's page isn't built the way Mor knows (it may have changed)" };
      const loaders = findAll(root, (s) => typeof s.setSrc === "function" && s.props && s.props.mediaPlayerInstance);
      // (the one of the video being watched; the small player in a corner or a preview has its own)
      const own = loaders.filter((s) => videoOf(s.props.mediaPlayerInstance) === video);
      const pick = own.length ? own : loaders.length === 1 ? loaders : [];
      if (!pick.length) {
        return { ok: false, why: loaders.length ? "Twitch's player of this stream wasn't told apart from its others"
          : "Twitch's player has no way to start again that Mor knows (it may have changed)" };
      }
      pick[0].setSrc(clone({ isNewMediaPlayerInstance: false }, page)); // (one load, as 7TV)
      return { ok: true, how: own.length ? "setSrc" : "setSrc, the page's only player" };
    } catch (error) {
      return { ok: false, why: `${error && error.name ? error.name : "Error"}: ${error && error.message ? error.message : error}` };
    }
  }

  return { restart, findAll, reactRoot, videoOf };
})();

if (typeof module !== "undefined") module.exports = MorPlayerRestart;
