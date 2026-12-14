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
  Seen: Mor's log, 2026-12-12, lofigirl. Again 2026-12-14: the site player and the picture-by-picture player as
  Android and the autoplay player, asked logged out with the page's `Client-Version`, `Client-Session-Id` and
  `Client-Integrity` headers, were all granted with `show_ads true, server_ads true`.
- The page's own token asked as the `embed` player type, without `X-Device-Id` and `Device-ID`, plays the stream
  normally when logged out. None of 3 fresh loads had a pre-roll (too few to say it avoids them).
  Seen: Mor 2.3.0 test build, headless Firefox 162, logged out, lofigirl, 2026-12-14.
- A logged-out web token also states `expires` about 20 minutes after it is given, `adblock false`, and its quality
  cap: `maximum_resolution` `FULL_HD`, with `QUAD_HD` and `ULTRA_HD` held back for `AUTHZ_GEO` and
  `AUTHZ_NOT_LOGGED_IN`.
  Seen: a token asked logged out as the site player on the web, lofigirl, 2026-12-14.
- The list of qualities (usher's `/api/v2/` address) carries the server's time as
  `#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME"`, and also `USER-COUNTRY`, `ORIGIN`, `MANIFEST-CLUSTER` and
  `VIDEO-SESSION-ID`; each quality is an `#EXT-X-STREAM-INF` with `IVS-NAME`, `STABLE-VARIANT-ID` and
  `IVS-VARIANT-SOURCE` (no `#EXT-X-MEDIA`).
  Seen: usher's answer to that token, 2026-12-14.
- A media playlist without an ad: `TARGETDURATION` 6, 14 segments of 2 s titled `live`, `MEDIA-SEQUENCE` equal to
  `EXT-X-TWITCH-LIVE-SEQUENCE`, two `#EXT-X-TWITCH-PREFETCH` lines (the next segments), and the markers `timestamp`,
  `twitch-session`, `twitch-stream-source` ("live") and `twitch-trigger`.
  Seen: two polls of its 1080p playlist, 2026-12-14.
- The segments' container differs by channel, even among H.264 ones. lofigirl's are MPEG-TS: the segment addresses
  have no file extension, the playlist has no `#EXT-X-MAP`, and a segment's first byte is the TS sync byte `0x47`.
  caedrel's (1080p, `avc1.4D401F`) are fragmented MP4: every playlist carries an `#EXT-X-MAP` (the init segment).
  Seen: a segment of lofigirl's 1080p playlist (token asked logged out as the site player on Android), 2026-12-14;
  caedrel's playlists in the user's report `20261214-181657 ads` (the page's own and the site@android feed's).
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
  Seen: Mor's logs, 2026-12-11 (2.1.x, 8 of 9 breaks), 2026-12-12 (drututt, 53 s) and 2026-12-13 (2.2.2: ohnepixel
  14:18, the ad 4 s in; nattynattlol 22:42, 4 to 7 s in; nattynattlol 23:09, 4 to 8 s in).
- Logged-in feeds asked from the web (the web client id with the viewer's login), every player type, had the ad
  from their first read at nearly every break (any of them read clean 6 times in two days).
  Seen: Mor's logs, 2026-12-10 and 2026-12-11. In the two reports of those days read again on 2026-12-14
  (`20261210-155903 ads`, `20261211-234138 ads`), the tokens of the feeds that had the ad were asked less than a
  second before they were read, at the break's start, so these breaks don't show how logged-in feeds asked well
  before a mid-roll fare.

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
- Ad segments come from the same servers as the stream's own: every ad segment in the user's saved reports (380,
  on 3 hosts) is on a `*.j.cloudfront.hls.ttvnw.net` host, the family the live segments come from.
  Seen: the user's reports, 2026-12-05 to 2026-12-13.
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
- The page asks usher for that player's own feed (as `picture-by-picture`, 640x360) and polls it for about 20 to
  40 s. Most of these asks have no break after them (24 such players in a day, 4 of them during a break). In those 4
  breaks its feed was free of the ad through the first 28 s once (nattynattlol 22:42: asked 12 s before the break's
  markers), had the ad 2 s after the big player once (ohnepixel 14:18), had a pre-roll of its own once (honeypuu
  21:30) and had the ad from the break's start once (nattynattlol 23:09).
  Seen: the user's log, 2026-12-13.
- Twitch also marks client-side ad slots in the playlist, without ad segments: a `CLASS="twitch-maf-ad"` marker over
  the stream's own segments, for 60 s, every 4 minutes on one channel.
  Seen: the user's log, 2026-12-13, nattynattlol 01:48 to 02:01 (polls with "ad markers" and 0 ads).
- Twitch also has a client-side video ad in that place, outside the stream (`OUTSTREAM_MIRROR_PBYP_VIDEO`, in the
  chunk `features.ads.components.online-video-ad.mirror-pbyp`): an empty, closed box on every channel page.
  Seen: Twitch's page code, 2026-12-06.
- The "Go ad-free with Turbo" box above the chat is Twitch's `SDAUpsellContainer` (chunk
  `features.upsells.sda-upsell`, classes `turbo-sda-upsell` and `channel-sub-sda-upsell`), mounted inside
  `pushdown-sda__landscape-upsell` (chunk `features.video-player-core.components.video-ads.stream-display-ad.pushdown.portal`)
  and in the `LowerThirdContainer`. The picture-by-picture code sets `isShowingTurboAdsUpsell` true when the big
  player's ad break (pre-roll or mid-roll) starts and false when it ends; meanwhile the right column carries the class
  `right-column__toggle-visibility--with-turbo-ads-upsell`.
  Seen: Twitch's page code, 2026-12-14.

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
- The player doesn't take a `data:` URI on a playlist's segment line as such: it reads it as a path under the
  playlist's own address (`<cluster>.playlist.ttvnw.net/v1/playlist/data:video/mp4;base64,...`), which fails. About
  10 s later it shows "There was a network error. Please try again. (Error #2000)", its video empties, and it stops
  polling.
  Seen: Mor 2.3.0 test build with a test ad and no ad-free feed, headless Firefox 162, logged out, lofigirl,
  2026-12-14.
- Answering each ad segment's own https address with an empty MP4 (the segment lines left as Twitch wrote them) makes the
  player hold its last frame through the break without an error (50 s: `currentTime` fixed, `readyState` 2). A few
  seconds into the hold Twitch's player pauses itself (`video.paused` true); when the playlist has the stream again
  it plays on by itself, with no reload.
  Seen: the same test build and test ad, 2026-12-14 (the test changed only the playlist's text, so the player's
  reaction is its own).
- An ad's segments can reach the player before any playlist it was given lists an ad segment. At caedrel's
  mid-roll (2026-12-14) the player put 4 s of pieces on the ad's own clock (first piece at 60.149 s, the stream's at
  16221.654 s) into its buffer at 18:16:36.317, while the playlist that announced the break (Mor saw it at 18:16:36.04)
  was still held by Mor (handed on at 18:16:36.368); every playlist handed on before had only segments titled `live`.
  Those playlists' other segment addresses are the two `#EXT-X-TWITCH-PREFETCH` lines; the report keeps only each
  playlist's first 8000 characters, so the prefetch lines themselves weren't seen.
  Seen: the user's report `20261214-181657 ads` and adblock.log ("sound jumps -16161.504 s to 60.149").
- Pieces of an ad that reach the player's buffer are put right after the stream's picture and played; the stream's
  pieces after them are put far away. At that mid-roll the ad's 4 s went to 246.06-250.06 s of the video (it played
  through them: `currentTime` 242.74 at 18:16:35.98, 247.86 at 18:16:41.13, waiting at 250.04), and the stream's next
  pieces (16226.048 s on its clock) to 16412.11 s, never reached. The player stopped at the ad's last frame, paused
  itself (18:16:43.99), and 6 s later skipped to a second 4 s ad stretch (60.192 s on the ad's clock, placed at
  252.09-256.10) and played it.
  Seen: the same report and log, 2026-12-14.
- The player waits up to 60 s on an usher answer that is held back, without an error.
  Seen: Mor's tests, 2026-12-04.
- An ad that played on a copy which turned into an ad, after an ad-free stretch, put the ad's picture far from the
  stream's time; the player stalled and then reloaded into a pre-roll.
  Seen: the user's logs, 2026-12-10 and 2026-12-11; again 2026-12-13, nattynattlol: a copy played from 22:42:31,
  got the ad at 22:42:35, the picture jumped 2454 s ahead, the player stood still, and at 22:42:58 it began a new
  session (sequence 0) with a break of its own: 4 ads, 75 s (Twitch's player: "ad 1 of 4 (midroll, the break 75 s,
  this ad 42 s)").
