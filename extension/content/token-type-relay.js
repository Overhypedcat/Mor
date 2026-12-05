// The extension's side of content/token-type.js (which runs in the page's own world and can't reach the extension):
// tells it whether the ad blocker is off, in the page's localStorage (read there at once, from the page's next load
// on), and passes what it did on to the ad blocker's log.
"use strict";

(() => {
  const OFF_KEY = "mor-adblock-off";
  const show = (on) => {
    try {
      if (on) window.localStorage.removeItem(OFF_KEY);
      else window.localStorage.setItem(OFF_KEY, "1");
    } catch (error) { /* storage refused: the page asks as popout */ }
  };
  try {
    browser.storage.local.get("adblock").then((saved) => show(saved.adblock !== false), () => {});
    browser.storage.onChanged.addListener((changes) => {
      if (changes.adblock) show(changes.adblock.newValue !== false);
    });
  } catch (error) { /* the extension is reloading */ }
  // (only what token-type.js says: any script of the page can send this event)
  const OWN = /^(Page's own stream token asked as|Couldn't ask the page's stream token as) /;
  document.addEventListener("mor-note", (event) => {
    if (!OWN.test(String(event.detail))) return;
    try {
      browser.runtime.sendMessage({ type: "media-note", text: String(event.detail).slice(0, 300) }).catch(() => {});
    } catch (error) { /* the extension is reloading */ }
  });
})();
