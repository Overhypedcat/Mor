// The page's own request for its stream's access token goes out as Twitch's popout player rather than its main
// ("site") player, while the ad blocker is on: Twitch gives the popout player fewer ads (as TwitchAdSolutions' vaft,
// ForceAccessTokenPlayerType). Only the main player's request changes; previews, embeds and the like stay as they
// are. Runs in the page's own world (manifest: "world": "MAIN"), before the page's scripts, so the first request is
// seen too, and the page's fetch keeps working when Mor is updated or turned off (a wrapper from the extension's
// own world would be dead then, and every request of the page with it). Whether the ad blocker is off, it reads from
// the page's localStorage, which content/token-type-relay.js keeps (there from the page's first request on, the
// switch reloading the page); what it did goes to that script as a "mor-note" event.
"use strict";

const MorTokenType = (() => {
  const FROM = "site";
  const TO = "popout";
  const GQL = /^https:\/\/gql\.twitch\.tv\/gql/;
  const OFF_KEY = "mor-adblock-off";

  // A GraphQL request's body with the main player's access token asked as popout, or null when there's nothing to
  // change (another request, another player, not JSON).
  function forcedBody(body) {
    if (typeof body !== "string" || !body.includes("PlaybackAccessToken")) return null;
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch (error) {
      return null;
    }
    let changed = false;
    for (const operation of Array.isArray(parsed) ? parsed : [parsed]) {
      const variables = operation && operation.variables;
      if (variables && variables.playerType === FROM && (operation.operationName || "").includes("PlaybackAccessToken")) {
        variables.playerType = TO;
        changed = true;
      }
    }
    return changed ? JSON.stringify(parsed) : null;
  }

  // The address a fetch was called with, as text (a string, a URL or a Request), or "".
  function addressOf(input) {
    if (typeof input === "string") return input;
    try {
      return String(input && (input.url || input.href || input));
    } catch (error) {
      return "";
    }
  }

  // Wraps page.fetch. on() says whether the ad blocker is on; note(text) takes what was done for the log.
  function hook(page, on, note) {
    const original = page.fetch;
    let failed = false; // (the first failure is said; the request goes on unchanged regardless)
    page.fetch = function fetch(input, init) {
      if (init && on() && GQL.test(addressOf(input))) {
        try {
          const body = forcedBody(init.body);
          if (body != null) {
            init = Object.assign({}, init, { body }); // (the page's own object stays as it was)
            note(`Page's own stream token asked as Twitch's ${TO} player (was ${FROM})`);
          }
        } catch (error) {
          if (!failed) note(`Couldn't ask the page's stream token as the ${TO} player: ${error.message}`);
          failed = true;
        }
      }
      return original.apply(this, init === undefined ? [input] : [input, init]);
    };
  }

  if (typeof window !== "undefined" && typeof document !== "undefined" && typeof module === "undefined") {
    const on = () => {
      try {
        return window.localStorage.getItem(OFF_KEY) !== "1";
      } catch (error) {
        return true;
      }
    };
    hook(window, on,
      (text) => document.dispatchEvent(new CustomEvent("mor-note", { detail: String(text) })));
  }
  return { forcedBody, addressOf, hook, FROM, TO, OFF_KEY };
})();

if (typeof module !== "undefined") module.exports = MorTokenType;
