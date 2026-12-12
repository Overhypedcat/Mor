# How Twitch's ads work on the web

What is known about how Twitch puts ads into live streams on twitch.tv and how its web player handles them. Only
facts that were seen are kept here, each with where it was seen: Twitch's playlists, Twitch's own player code, or
Mor's logs of real breaks. Guesses, and findings of other projects that Mor has not seen itself, don't belong here.
When the ad blocker changes, or a log shows something new, this file is updated in the same change.

## Getting a stream

- A stream is asked for in two steps: a PlaybackAccessToken from Twitch's GQL API (`gql.twitch.tv/gql`, with a
  `playerType` and a `platform`), then the list of qualities from `usher.ttvnw.net` with that token and its
  signature. Each quality's media playlist is then polled about every 2 seconds.
  Seen: Mor's logs, every stream.
- The token says what Twitch makes of the ask: logged in or not, `show_ads`, `server_ads`, `hide_ads`, `turbo`,
  `subscriber`. A logged-out ask as the site player on the web, the Android app, the picture-by-picture player or the
  autoplay player gets `show_ads true, server_ads true`.
  Seen: Mor's log, 2026-12-12, lofigirl.
- The picture-by-picture and autoplay player types are capped at 360p by the player type in the signed token; extra
  parameters on the usher address don't lift it.
  Seen: Mor's tests, 2026-12-10.
- A playlist keeps working well past the `expires` its token states (seen at 41 minutes; tokens state 20 minutes or
  12 hours).
  Seen: Mor's log, 2026-12-10.
- Logged-out feeds (site and picture-by-picture as Android, autoplay) asked 3-4 s into a pre-roll had the ad on their
  first read.
  Seen: Mor's log, 2026-12-12, honeypuu and neekodonna (2 of 2 pre-rolls).
- Logged-out feeds asked well before a mid-roll were free of it when the break began, had the ad 4-8 s into it, and
  in the breaks followed to their end did not come back clean.
  Seen: Mor's logs, 2026-12-11 (2.1.x, 8 of 9 breaks) and 2026-12-12 (drututt, 53 s).
- Logged-in feeds asked from the web (the web client id with the viewer's login), every player type, had the ad
  from their first read at nearly every break (any of them read clean 6 times in two days).
  Seen: Mor's logs, 2026-12-10 and 2026-12-11.

## How an ad is put into a stream

- Ads are stitched into the media playlist on Twitch's side, as segments of their own, at the same addresses the
  player polls. A pre-roll's playlist holds only the ad's segments.
  Seen: a real pre-roll playlist, logged out, site player, lofigirl, 2026-12-12.
- The markers, all `#EXT-X-DATERANGE`, all dated (`START-DATE`) at the ad's first segment:
  - `CLASS="twitch-stitched-ad"`: one per ad, with `DURATION` (this ad, s), `X-TV-TWITCH-AD-ROLL-TYPE` (`PREROLL`,
    `MIDROLL`), `X-TV-TWITCH-AD-POD-LENGTH` (ads in the break), `X-TV-TWITCH-AD-POD-POSITION` (0-based),
    `X-TV-TWITCH-AD-POD-FILLED-DURATION` (the whole break, s), and tracking fields (ad and creative ids, a RADS
    token, loudness, a click-tracking URL).
  - `CLASS="twitch-stream-source"` with `X-TV-TWITCH-STREAM-SOURCE="Amazon|<creative id>"` during an ad; `"live"`
    when the stream comes back.
  - `CLASS="twitch-trigger"` (a `X-TV-TWITCH-TRIGGER-URL` on the playlist server) and `CLASS="twitch-ad-quartile"`
    (one per quarter of the ad, `DURATION`).
  - Ad segments are titled `#EXTINF:2.000,Amazon|<creative id>`; the stream's own segments are titled `live`.
  - Every playlist also carries `CLASS="timestamp"` and `CLASS="twitch-session"` (a session id per usher answer).
  Seen: the same pre-roll playlist, 2026-12-12.
- Each ad's stitched-ad marker sits right before that ad's first segment, its START-DATE equal to that segment's
  PROGRAM-DATE-TIME; markers whose segment has left the window (an earlier ad, the last "live" stream-source) are
  kept, listed at the top of the playlist. Every ad's marker carries the whole break's FILLED-DURATION, not only the
  first.
  Seen: the user's logs and reports, 2026-12-04 to 2026-12-12 (midrolls and a lofigirl pre-roll).
- Joining a channel during a break gets a pre-roll on every type asked, logged in or not.
  Seen: the user's reports, 2026-12-05 (9 types, all with the ad) and Mor's log, 2026-12-12 (the three logged-out
  types Mor asks, all with the pre-roll the page had).
- A copy asked for before a break can stay free of the ad for the first seconds of the break, then get it too: the
  copies Mor kept had the ad 4 to 8 seconds into most breaks.
  Seen: the user's logs, 2026-12-10 and 2026-12-11 (12 breaks).
- Twitch's player opens a second, small picture-by-picture player above the chat about 10 seconds before a mid-roll,
  playing the stream, without sound, while the big player plays the ad.
  Seen: the user's logs, 2026-12-10 and 2026-12-11; its sound, the user's own breaks (2026-12-12).
- Twitch also has a client-side video ad in that place, outside the stream (`OUTSTREAM_MIRROR_PBYP_VIDEO`, in the
  chunk `features.ads.components.online-video-ad.mirror-pbyp`): an empty, closed box on every channel page.
  Seen: Twitch's page code, 2026-12-06.

## How Twitch's web player handles an ad

- The player reads the playlist's DATERANGE markers and hands them to the page as `PlayerMetadata` events
  (`{type: "text/json", data: <the marker's attributes>}`) on its media player instance (`addEventListener`).
  The page's ad code starts an ad on `twitch-stitched-ad`, and ends a pre-roll's or mid-roll's break on
  `twitch-stream-source` with `X-TV-TWITCH-STREAM-SOURCE="live"`; a post-roll ends at the fourth quartile of its last
  ad.
  Seen: Twitch's player code (the stitched-ad metadata handler, `completeAdPod`), 2026-12-12; and live, 2026-12-12:
  a real 38 s pre-roll of 2 ads was reported as "ad 1 of 2 (preroll, the break 38 s, this ad 16 s)", then
  "ad 2 of 2 ... this ad 23 s" at 16.5 s.
- Turning the player's `<video>` muted directly for a whole pre-roll and back after leaves no mute or volume
  setting in the page's localStorage: Twitch's player didn't take it as the viewer's.
  Seen: a real 14 s pre-roll, logged out, lofigirl, 2026-12-12.
- The pre-roll's events came within 0.1 s of the player's start, and the break's end ("live") within 2 s of the
  playlist's last ad piece.
  Seen: real pre-rolls of 14 s and 38 s, lofigirl, 2026-12-12.
- A marker that ends the ad state ends it at once: a stitched-ad marker dated before the playlist's own
  `twitch-stream-source` "live" marker was ended 70 ms after it began.
  Seen: Mor's test ad, 2026-12-12.
- The ad count on the player (`[data-a-target="video-ad-countdown"]`, component `VideoAdCountdown`, in the player's
  overlay) is the break's `POD-FILLED-DURATION` minus the play time summed between the player's time updates; a gap
  over 1.5 s isn't counted. So it stands still while the player does. Its texts: "Ad (0:25)", "Ad 1 of 3 : (0:25)".
  Seen: Twitch's player code, 2026-12-11 and 2026-12-12.
- A player can stand still on an ad for over half a minute (paused at readyState 2, 37 and 38 s), and buffer an ad's
  picture thousands of seconds away from the stream's time (4114-4477 s against 148 s).
  Seen: the user's reports, 2026-12-10 and 2026-12-11.
- A player left on a playlist whose ad was cut out reloads itself about 20 s later, into a fresh, longer pre-roll
  (89 s). A playlist with no segments at all makes the page say the channel is offline.
  Seen: the user's reports, 2026-12-04 and 2026-12-10.
- Restarting the player after a break (a new session, `setSrc`) gets a new ad about 1 s later; pausing and playing
  it keeps the session and gets none.
  Seen: the user's logs, 2026-12-10.
- The player waits up to 60 s on an usher answer that is held back, without an error.
  Seen: Mor's tests, 2026-12-04.
- An ad that played on a copy which turned into an ad, after an ad-free stretch, put the ad's picture far from the
  stream's time; the player stalled and then reloaded into a pre-roll.
  Seen: the user's logs, 2026-12-10 and 2026-12-11.
