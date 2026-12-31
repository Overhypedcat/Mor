# Ante spec: Mor Asistant
<!-- ante-format 3 -->

> Written in Ante for the builder. Conventions:
> - Parts form a tree. `in` names the containing part; `-` means top level.
> - `kind` gives the part's category and, in parentheses, what that category means.
> - Other fields are the author's answers. A missing field is unanswered: choose sensibly and state the choice.
> - `tech.<key>: decide` leaves that technical choice to you.
> - Links read `from -> to: what passes between them`.
> - Flow steps run in listed order. A `question` jumps along its branches; an `end` stops. `by` names the part doing the step.
> - Values are single lines; `\n` is a line break. `[Name]` after an id is a reminder of that part's name.
> - `## Style` is the look of the software; `decide` leaves a value to you.
> - `## Screens` sketches each page on a frame of `frame` pixels: shapes at `x,y` with size `WxH`, later ones drawn on top, a shape inside another listed under it. The sketch is a reference: build the page responsive, as each shape's text and `note` say.
> - In a screen, `-> P5` goes to page P5, or opens it if it is a dialog, sheet or pop-up; `=> P7` sends to part P7; `-> close` closes the dialog it is on.

Status: 2.5.3 waiting for Mozilla's signature, 2026-12-31 (its GitHub release a draft until then): the music filter takes no YouTube copy longer than 15 min (a 10-hour upload in the search results had been decoded into memory, about 20 GB, and froze the PC): long search results go last, their download is refused, decoding stops past 15 min, and a song with only long copies shows "Only long videos". 2.5.2 released, 2026-12-20 (commit 2330a40): on Linux, Install Mor.sh removes a helper installed for all users (as opening the .flatpak in GNOME Software does), which had stopped it before Firefox's registration. 2.5.1 released, 2026-12-19 (commit 0118cb3): a stream starts at once instead of waiting black for the 1440p unlock's VPN answer (up to 45 s); when the VPN offers more, Twitch's player is started again on it. 2.5.0 released, 2026-12-18 (commit 3f93789): on Linux the helper also has a background service, so Firefox from a snap or Flathub reaches it. 2.4.0 released, 2026-12-18 (commit f21ceda): Mor works on Linux too, in Firefox: the helper comes as a Flatpak (io.github.overhypedcat.MorHelper, attached to each GitHub release from 2.4.0 on) installed with Install Mor.sh, and the hub names Linux's installer and VPN platform there. 2.3.3 released, 2026-12-18 (commit f1d3696): "Tunnel failed" shows only when the VPN tunnel itself refuses the stream's video, and goes as soon as a request gets through it again (it came from Firefox failing to route one request and never cleared); the manifest no longer names Firefox for Android, so the store lists Mor for Firefox on a computer only. 2.3.2 released, 2026-12-14 (commit 3dc5abd): the ad blocker's label goes as soon as the stream is back (it stayed 10-30 s, until the ad's pieces left Twitch's playlist). 2.3.1 released, 2026-12-14 (commit cddf783): the 1440p unlock moves to the next VPN server when the stream keeps running out of video on one (not for an ad break or a stall on the streamer's side), with every server too slow it plays Twitch's own qualities; a playlist that announces an ad loses its prefetch lines, which had let two short stretches of ad through, and a feed counts as free of the ad only without that announcement. 2.3.0 released, 2026-12-14 (commit 6533366): the ad blocker rebuilt after vaft. No cover any more: a feed read free of the ad plays for the whole break, otherwise the ad's pieces reach Twitch's player empty and it holds its last picture, silent, with the ad's time left counting down at its top left; the other feeds are asked with the viewer's login, only outside breaks; the page's token is asked as the embed player; Twitch's "Go ad-free with Turbo" box above the chat is hidden; Twitch's player is played again at a break's end if it stopped itself. Music filter: sound effects Shazam names are left alone, and a copy the tab hears none of for 3 s is dropped at once. 2.2.2 released, 2026-12-12 (commit 814b0b3): a copy read free of the ad in a break plays at once again (2.2.0's 10 s wait never let one play: copies get the ad 4-8 s in); one that gets the ad is dropped and the cover comes back; a break counts as blocked only when it ended on a copy. 2.2.1 released, 2026-12-12 (commit c110be4): under its count, the ad cover says where the search for an ad-free feed stands ("Looking for", "found, checking it stays ad-free", "found, switching to it", "No ad-free feed yet"); the hub's problem reads "No ad-free feed" and goes while a feed is being checked. 2.2.0 released, 2026-12-12 (commit 1a1642d): the ad blocker rebuilt. An ad goes to Twitch's player with its markers and is covered black and muted for exactly as long as Twitch's player says it plays one, with Twitch's own count (read from its player's events); a copy of the stream plays in the ad's place only after it has stayed free of the ad for 10 s of the break (copies turned into ads after 4-8 s, and swapping to them threw the player off), with Twitch's "stream is back" marker so its player ends the ad. Copies are asked logged out only. 2.1.6 released, 2026-12-11 (commit 5cde6e5): the cover shows Twitch's own ad count, and only while Twitch's player plays an ad (2.1.5's clock count went up and down; it covered an ad Twitch's player skipped). 2.1.5, 2026-12-11: a covered ad's "Ad ends in" count goes by the clock, second by second (2.1.4's followed the picture and froze while Twitch's player stood still on the ad); past it, a player still standing on the ad stays covered with "Ad over, waiting for the stream", a minute at most. 2.1.4, 2026-12-10: the count no longer jumped up and down in 4 s steps. 2.1.3, 2026-12-10: a break's end pauses and plays Twitch's player instead of restarting it (a restart is a new session, which Twitch gave an ad at once); an ad no copy is free of plays covered and muted instead of the stream standing still (Twitch's player reloaded itself into a longer pre-roll); nothing on a covered player takes a click, scroll or hotkey; a stream Twitch's player leaves paused when it loads is played. 2.1.2, 2026-12-08: an ear whose song removal locked itself out (the song left in one ear) starts its learning over. 2.1.1: an unlocked stream stays 1440p when its player is restarted (7TV's restart button). 2.1.0: the Ear condom (a loudness limiter with a live graph in the hub); Shazam clips 5 s first, then 10 s; the pill counts down to the next clip; the song's name on hover and in the hub while it's removed; the hub counts the ad breaks blocked since install.

## Overview
Mor makes watching Twitch in Firefox on Windows and Linux better in four ways: Twitch's ads are replaced by the stream itself when Twitch has an ad-free feed, and otherwise the stream waits on its last picture, silent, with the ad's time left, the songs a streamer plays can be taken out of the stream's sound, loud moments are turned down to a limit the viewer sets (the Ear condom), and 1440p is unlocked through the viewer's own WireGuard VPN. It is a Firefox extension, whose popup (the hub) is where everything is switched and seen, plus a windowless Windows helper that runs only while the extension needs it. The ad blocker and the Ear condom live entirely in the extension; the music filter and the unlock need the helper.

## Parts
### P1: Viewer
- kind: user (a person or role who uses or is affected by the software; context only, nothing to build)
- in: -
- does: Watches Twitch in Firefox on a Windows or Linux computer
- wants: No ads, streams without the streamer's music when they choose, no sound louder than they can stand, 1440p where Twitch keeps it from them; to see what Mor is doing and to report it when it fails

### P2: Mor extension
- kind: frontend (the user-facing application: a web app, desktop app or mobile app; its pages go inside it)
- in: -
- does: Works in the Twitch tab: blocks ads, filters music, limits loudness, unlocks quality; the hub is its one place of control
- users: The viewer, from the toolbar button (hub) and Twitch's own player controls
- tech.platform: Firefox desktop extension (Manifest V2, add-on id mor@overhypedcat), Firefox 140 and later; not for Firefox for Android (no gecko_android key in the manifest)
- tech.framework: Plain JavaScript, no build step; tests run under node --test

### P3: Hub
- kind: page (one page, screen or window of a frontend)
- in: P2 [Mor extension]
- does: The extension's popup: the only place Mor is switched and its state shown
- shows: The Twitch tab Mor works in (even when opened from another tab); the ad blocker's card (on by default, what it is doing, the ad breaks blocked since Mor was installed, what went wrong); the music filter's card (off by default, switched per channel; its step in a few words, underneath the whole story of a problem or the name of the song being removed); the Ear condom's card under it (off by default, one setting for all channels; while on, the stream's loudness over the last 8 s with the limit as a line and what went over it in the accent colour, and a slider for the limit, -60 to 0 dB); the 1440p unlock and its VPN configs; a setup card when the helper is missing or older; the version at its foot
- actions: Switch each feature; set the Ear condom's limit; retry the music filter; report a failure (a flag in each status row saves a report on the computer); add or remove a VPN config

### P4: Background
- kind: module (a piece of code with one job inside a frontend or backend: a component, library or service class)
- in: P2 [Mor extension]
- does: The extension's centre (background/main.js): keeps the helper connection, routes the Twitch tab's requests, holds each tab's state and the switches, answers the hub
- trigger: Firefox starting, a Twitch tab's requests and messages, the hub opening
- result: Usher and media playlists handed to the ad blocker; the unlock's playlist swapped in and that tab's video routed through the SOCKS tunnel; status for the hub and the page
- tech.language: JavaScript
- tech.runtime: Firefox background page

### P5: Ad blocker
- kind: module (a piece of code with one job inside a frontend or backend: a component, library or service class)
- in: P2 [Mor extension]
- does: Keeps three other feeds of the stream (as Twitch's Android app, its Android picture-by-picture player and its autoplay player, asked with the page's login headers) asked for outside breaks, and in a break plays the first one read free of the ad in the ad's place, or else hands the player its playlist without ad markers and answers each ad piece with an empty clip, so it holds its last picture (background/adblock.js, lib/hls.js)
- trigger: Each usher and media playlist of a Twitch tab, read with filterResponseData (one Blocker per tab)
- result: Prefetch lines out of any playlist that lists or announces an ad (its markers come first, and prefetched pieces can be the ad's); a feed counts as clean only with neither; with a clean feed, its playlist in the ad's place for the rest of the break; without one, the ad's pieces answered empty (background/main.js) and the time left from the break's markers, only ever going down; the hub's status and the break count; ads.twitch.tv is refused
- tech.language: JavaScript
- tech.runtime: Firefox background page

### P6: Twitch page scripts
- kind: module (a piece of code with one job inside a frontend or backend: a component, library or service class)
- in: P2 [Mor extension]
- does: Mor inside the Twitch page (content/twitch.js, ad-banner.js, media-watch.js, player-restart.js, autoplay.js, player-row.js): takes the stream's sound through the music filter and then the Ear condom (either alone), shows Mor's words on the player, pauses and plays Twitch's player after a break (plays it if it stopped itself while it held its picture), plays a stream Twitch left paused when it loaded
- trigger: A Twitch channel page loading, the player's video changing, messages from the background
- result: The music filter's few words in Twitch's control bar ("Listening in 12 s" counting down to the next clip, "Listening" while it's heard; the song's name as the tooltip while "Removing song"); the Ear condom's levels to the hub while it's open; the ad blocker's label at the player's top left ("Blocking ads (720p)" while a feed plays in the ad's place, "No ad-free feed found, ad ends in m:ss" while the player holds its last picture, counted by the clock and never up), never over the player's controls; a pause and play of Twitch's player at a break's end so sound and picture are in step (left paused if the viewer paused it); a stream left paused in its first seconds after loading played (never one the viewer paused); the player's sound-picture positions in the ad blocker's log
- tech.language: JavaScript
- tech.runtime: Content scripts on www.twitch.tv, m.twitch.tv and player.twitch.tv; player-restart.js in the page's MAIN world

### P7: Page token script
- kind: module (a piece of code with one job inside a frontend or backend: a component, library or service class)
- in: P2 [Mor extension]
- does: Makes the page ask Twitch for its own stream as the embed player, without the page's device id, while the ad blocker is on (content/token-type.js in the page's own world, token-type-relay.js beside it)
- trigger: The page's own PlaybackAccessToken request
- result: That request goes out with playerType embed and no X-Device-Id; what it was asked as goes to the ad blocker's log; off when the ad blocker is (page localStorage mor-adblock-off)
- tech.language: JavaScript
- tech.runtime: Content script in the page's MAIN world, at document_start

### P8: Mini player hider
- kind: module (a piece of code with one job inside a frontend or backend: a component, library or service class)
- in: P2 [Mor extension]
- does: Hides what Twitch puts above the chat around an ad while the ad blocker is on: its small picture-by-picture player at a break, its own video ad there (OUTSTREAM_MIRROR_PBYP_VIDEO, a box told by its height's transition), and its "Go ad-free with Turbo" box (SDAUpsellContainer: .turbo-sda-upsell, .channel-sub-sda-upsell, .pushdown-sda__landscape-upsell) (content/mini-player.js and .css)
- trigger: Twitch opening that player at an ad break, or playing its video ad above the chat
- result: Nothing of it shows; its video is muted and gets its sound back when it leaves or the ad blocker is switched off; never anything in or holding the main player, the chat or the page; what was hidden is named in the ad blocker's log
- tech.language: JavaScript and CSS
- tech.runtime: Content script and stylesheet at document_start

### P9: Filter worklet
- kind: module (a piece of code with one job inside a frontend or backend: a component, library or service class)
- in: P2 [Mor extension]
- does: Subtracts the lined-up song from the stream's sound in the tab, reading the copy at the stream's own speed (the streamer's clocks drift) and turning down what's left of the song where it's measured to leak, each ear on its own (an ear that takes nothing out while the other does starts its learning over) (audio/filter-worklet.js, a sample-exact port of the helper's canceller.py, follow.py and relay.Filter); rests while the video stalls (a held picture in a break too)
- trigger: The music filter on for the channel and a song lined up
- result: The stream plays without the song; how many dB came out each second goes back to the helper; checked against the Python original by tests/filter.test.js with fixtures/filter.bin
- tech.language: JavaScript
- tech.runtime: AudioWorklet

### P22: Ear condom
- kind: module (a piece of code with one job inside a frontend or backend: a component, library or service class)
- in: P2 [Mor extension]
- does: Turns the stream's sound down to the viewer's limit wherever it's louder (audio/guard-worklet.js): RMS of a 10 ms window, the sound held back 5 ms, the gain falling in about 1.5 ms, held 0.1 s and rising over about 0.2 s, so nothing clicks or pumps; measures what's heard after Twitch's volume
- trigger: The Ear condom switched on in the hub (every Twitch tab follows the stored setting), with or without the music filter
- result: No sound louder than the limit; while the hub watches, the loudest level of each 50 ms for its graph
- tech.language: JavaScript
- tech.runtime: AudioWorklet

### P10: Mor Helper
- kind: group (groups parts that belong together, such as a subsystem; the parts are inside it)
- in: -
- does: The computer side of Mor (Windows and Linux), windowless, started only while the extension needs it (by Firefox through native messaging, or on Linux by its background service for Firefox from a snap or Flathub); does the music filter's and the unlock's work
- tech.stack: Python 3 (helper/mor_helper). Windows: started by a C# launcher (MorHelper.exe), installed with Install Mor.cmd from the GitHub release. Linux: a Flatpak (io.github.overhypedcat.MorHelper, packaging/flatpak, built by tools/build-flatpak.ps1 in Docker, attached to each release) started through `flatpak run` by a launcher `mor-helper register` writes, installed for the user's account only with Install Mor.sh (a copy installed for all users, as opening the .flatpak file in GNOME Software does, is removed, which asks for the password; if that is refused it stays and the account's copy is used), which also sets up the background service as a systemd user unit (mor-helper.service, `mor-helper serve`)

### P11: Host
- kind: module (a piece of code with one job inside a frontend or backend: a component, library or service class)
- in: P10 [Mor Helper]
- does: Speaks native messaging with the extension and hands each message to its part (host.py, launcher/MorHelper.cs, netcompat.py: yt-dlp before streamlink); on Linux service.py waits on a WebSocket at 127.0.0.1:48613 (only moz-extension:// origins of the same user) and starts one helper per connection, passing its messages through; the extension uses it only when Firefox can't start the helper itself (background/helper-port.js: native messaging first)
- trigger: Firefox connecting the helper, or the extension connecting to the background service; each message from the extension
- result: Answers and status back to the extension; the helper ends when the extension lets it go
- tech.language: Python, C# launcher
- tech.runtime: Windows 10/11 or Linux x86-64 (Flatpak, Freedesktop runtime 25.08), native messaging host; on Linux also a systemd user service

### P12: Music filter
- kind: module (a piece of code with one job inside a frontend or backend: a component, library or service class)
- in: P10 [Mor Helper]
- does: Names the song the streamer plays and lines up its clean copy (musicfilter/relay.py, session.py, songs.py, align.py, canceller.py, unnamed.py)
- trigger: The stream's sound arriving while the filter is on for the channel
- result: A clip every 20 s to Shazam, 5 s for a round's first (a channel opened, a song over, a retry) and 10 s after an answer without a song, with a countdown to it for the pill (songs heard before, on 5 s, are looked for locally first; a shared request budget across tabs and channels, a new channel's first clip waiting its turn too); the clean copy from YouTube Music, then YouTube (top 3 each), cached; the copy lined up (bar 14), its speed against the stream fitted, and its samples sent to the worklet; a copy that takes almost nothing out for 15 s, or that neither ear's canceller hears for 3 s, is swapped for the next; a sound effect Shazam names (Sound FX, SFX, Sound Effects) is not taken out; status words for the pill and hub
- tech.language: Python
- tech.runtime: The helper's process

### P13: 1440p unlock
- kind: module (a piece of code with one job inside a frontend or backend: a component, library or service class)
- in: P10 [Mor Helper]
- does: Asks Twitch for the stream's list of qualities through the viewer's WireGuard VPN (unlock.py, vpn.py)
- trigger: A stream's first playlist request in a tab, and each one after it from the same player while the stream plays unlocked (the player started over: 7TV's restart button), and a stream that keeps running out of video through its server, while the unlock is on
- result: Twitch's list as seen through the VPN (streamlink over wireproxy, its token asked as the page's own while the ad blocker is on: the embed player's, without a device id), and a SOCKS port for the tab's video; servers found too slow in the last 10 minutes are left out (none left: "VPN too slow"); a tunnel another tab uses is never stopped or moved by an ask
- tech.language: Python
- tech.runtime: The helper's process, with wireproxy

### P14: Reports and logs
- kind: module (a piece of code with one job inside a frontend or backend: a component, library or service class)
- in: P10 [Mor Helper]
- does: Writes what Mor did to disk, detailed, so failures can be understood afterwards (reports.py, the helper's and the ad blocker's logs)
- trigger: Log lines from the helper and the extension; a report pressed in the hub
- result: helper.log and adblock.log; a report folder (report.json, log.txt and, for the music filter, the last 60 s of the stream's sound)
- tech.language: Python
- tech.runtime: The helper's process

### P15: Mor data folder
- kind: files (files and media kept on disk or in object storage, such as uploads, exports or backups)
- in: -
- does: %LOCALAPPDATA%\\Mor (Linux: the Flatpak's ~/.var/app/io.github.overhypedcat.MorHelper/data/Mor): logs, reports, the song cache, local song prints, the last 20 clips Shazam couldn't name; the VPN configs in %APPDATA%\\Mor\\vpn (Linux: .../config/Mor/vpn, readable by the user only)
- lifetime: Song cache up to 1 GB; the latest reports and 20 unnamed clips kept; logs rolled
- access: The helper only; nothing is sent anywhere
- tech.storage: Plain files on the computer (WAV, JSON, text logs)

### P16: Extension storage
- kind: database (structured persistent data the software stores and queries)
- in: -
- does: The extension's settings (browser.storage.local)
- records: adblock (on unless false); filterOn (channels the music filter is on for); unlock (its switch and settings); guardOn and guardDb (the Ear condom's switch and limit, default -6 dB); breaksBlocked (ad breaks blocked since install); debug flags (debugAdLog, debugFakeAd, debugAdNoCopy)
- lifetime: Kept while the extension is installed
- access: The extension's background, hub and content scripts
- tech.storage: browser.storage.local

### P17: Twitch
- kind: external (a third-party API or platform the software uses but does not build, such as payments, email, maps, AI or sign-in)
- in: -
- does: The streams: stream tokens (GQL PlaybackAccessToken), usher lists of qualities, media playlists and video pieces
- which: gql.twitch.tv, usher.ttvnw.net, *.ttvnw.net and *.live-video.net
- account: The viewer's own Twitch login, read from Firefox's cookie per request, never stored or logged
- tech.api: GQL over HTTPS (PlaybackAccessToken), HLS playlists

### P18: Shazam
- kind: external (a third-party API or platform the software uses but does not build, such as payments, email, maps, AI or sign-in)
- in: -
- does: Names the song in a 5 s or 10 s clip of the stream's sound
- which: Shazam's recognition service, through the helper
- account: None; rate-limited per PC, which the request budget respects
- tech.api: Shazam's recognition API, from Python

### P19: YouTube Music and YouTube
- kind: external (a third-party API or platform the software uses but does not build, such as payments, email, maps, AI or sign-in)
- in: -
- does: Source of each named song's clean copy
- which: YouTube Music, then YouTube, through yt-dlp
- account: None
- tech.api: yt-dlp (YouTube waits ~5-6 s before each download)

### P20: WireGuard VPN server
- kind: external (a third-party API or platform the software uses but does not build, such as payments, email, maps, AI or sign-in)
- in: -
- does: Lets Twitch see the viewer in a country where it offers 1440p
- which: The viewer's own WireGuard configs (Proton VPN or any other), added in the hub
- account: The viewer's VPN subscription
- tech.api: WireGuard, through wireproxy as a local SOCKS proxy

### P21: Firefox Add-ons store
- kind: external (a third-party API or platform the software uses but does not build, such as payments, email, maps, AI or sign-in)
- in: -
- does: Signs and delivers Mor and its updates; the same signed file is attached to each GitHub release
- which: addons.mozilla.org, listed as mor-twitch, for Firefox on a computer only from 2.3.3 on
- account: The maintainer's AMO API keys (.amo-keys, never committed)
- tech.api: AMO API v5 (signing through web-ext, listing texts through tools/amo_listing.py)

## Links
- L1: P1 [Viewer] -> P2 [Mor extension]: watches Twitch with it and switches its features in the hub
- L2: P2 [Mor extension] -> P10 [Mor Helper]: native messaging (on Linux, for Firefox from a snap or Flathub, over the background service's local WebSocket): the stream's sound, unlock asks, log lines and report requests; back: songs to subtract, the unlock's list of qualities, status
- L3: P2 [Mor extension] -> P17 [Twitch]: stream token asks and playlists for the other feeds, as Twitch's Android and autoplay players, with the page's login headers
- L4: P10 [Mor Helper] -> P17 [Twitch]: the stream's list of qualities, asked through the VPN
- L5: P10 [Mor Helper] -> P18 [Shazam]: 5 s and 10 s clips of the stream's sound
- L6: P10 [Mor Helper] -> P19 [YouTube Music and YouTube]: song searches and downloads
- L7: P10 [Mor Helper] -> P20 [WireGuard VPN server]: the unlock's tunnel (wireproxy)
- L8: P10 [Mor Helper] -> P15 [Mor data folder]: logs, reports, the song cache and unnamed clips
- L9: P2 [Mor extension] -> P16 [Extension storage]: switches and settings
- L10: P21 [Firefox Add-ons store] -> P2 [Mor extension]: signed versions and updates
- L11: P3 [Hub] -> P4 [Background]: switches, retries and report requests; back: the Twitch tab's status
- L12: P4 [Background] -> P5 [Ad blocker]: each usher and media playlist of a Twitch tab; back: the playlist the player gets
- L13: P6 [Twitch page scripts] -> P4 [Background]: the stream's sound, the player's state and log lines; back: the ad blocker's switch, the label, banner and restart orders
- L14: P7 [Page token script] -> P4 [Background]: what the page's own token was asked as (log)
- L15: P8 [Mini player hider] -> P4 [Background]: the markup of what was hidden (log)
- L16: P6 [Twitch page scripts] -> P9 [Filter worklet]: the stream's sound and the lined-up song to subtract
- L17: P11 [Host] -> P12 [Music filter]: the stream's sound and each tab's filter switch; back: songs and status
- L18: P11 [Host] -> P13 [1440p unlock]: unlock asks; back: the list of qualities and the SOCKS port
- L19: P11 [Host] -> P14 [Reports and logs]: log lines and report requests
- L20: P6 [Twitch page scripts] -> P22 [Ear condom]: the stream's sound (after the music filter, when it's on) and the limit; back: the levels while watched
- L21: P6 [Twitch page scripts] -> P3 [Hub]: the Ear condom's levels, 20 a second, while the hub is open (it connects to the tab)

## Flows
### F1: An ad break
- S1 step by P5 [Ad blocker]: Once the stream has played 4 s outside a break, three other feeds are asked for with the page's login (as Twitch's Android app, its Android picture-by-picture player and its autoplay player), again every 10 minutes, never inside a break
- S2 step by P5 [Ad blocker]: A playlist the player polls has an ad in it: a break starts
- S3 step by P8 [Mini player hider]: Twitch's small player, video ad and Turbo box above the chat are hidden and muted
- S4 question by P5 [Ad blocker]: Is one of the kept feeds read free of the ad in the player's quality?
  - "yes" -> S9
  - "no" -> S5
- S5 step by P5 [Ad blocker]: The player gets its playlist without the ad markers, and each ad piece it asks for is answered with an empty clip: it holds its last picture, silent
- S7 step by P6 [Twitch page scripts]: The label at the player's top left says "No ad-free feed found, ad ends in m:ss", counting down by the clock; the hub says why no feed was used
- S22 question by P5 [Ad blocker]: Is the break over (a playlist without an ad)?
  - "yes" -> S8
  - "no" -> S5
- S9 step by P5 [Ad blocker]: That feed's playlist goes to the player in the ad's place for the rest of the break, "Blocking ads (720p)" at its top left; if the feed gets the ad too, its ad pieces are answered empty
- S6 question by P5 [Ad blocker]: Is the break over (a playlist without an ad)?
  - "yes" -> S8
  - "no" -> S9
- S8 step by P5 [Ad blocker]: The player gets Twitch's own playlist again; the hub says "Last ad break blocked" or "waited out"
- S10 end by P6 [Twitch page scripts]: Twitch's player is paused and played again in the same session so sound and picture are in step (played, if it stopped itself; left alone if the viewer paused it)

### F2: A song is taken out
- S11 step by P6 [Twitch page scripts]: With the filter on for the channel, the stream's sound goes to the helper
- S12 step by P12 [Music filter]: Every 20 s a clip (5 s first, 10 s after an answer without a song) is looked for among songs heard before, then sent to Shazam
- S13 question by P12 [Music filter]: Is a song named?
  - "no" -> S12
  - "yes" -> S14
- S14 step by P12 [Music filter]: Its clean copy is fetched (YouTube Music, then YouTube, top 3 each; copies longer than 15 min go last in the search, are refused at download and stopped while decoding, and a song with only such copies shows "Only long videos") or taken from the cache
- S15 question by P12 [Music filter]: Does a copy line up with the stream?
  - "yes" -> S16
  - "no" -> S12
- S16 end by P9 [Filter worklet]: The song is subtracted from the stream's sound at the stream's own speed, until it ends or loses step (or, taking almost nothing out for 15 s or hearing none of the song for 3 s, the next copy is tried)

### F3: 1440p is unlocked
- S17 step by P4 [Background]: On a stream's first playlist request in the tab, and again when its unlocked player starts over (never a preview's), the helper is asked for Twitch's list of qualities through the VPN, unless the channel was answered in the last minutes
- S18 step by P13 [1440p unlock]: Twitch is asked with streamlink over wireproxy, with the viewer's login
- S19 question by P4 [Background]: Does that list offer more qualities than Twitch's own?
  - "yes" -> S20
  - "no" -> S21
- S20 end by P4 [Background]: The stream never waits for the answer: it starts on Twitch's own list, and when the VPN's offers more, Twitch's player is started again (setSrc, at once, in an ad break too; the tab reloaded if that can't be done) and gets that list at once; when the VPN answers before Twitch, or the unlocked player starts over, that list goes into the player straight away. Only this tab's video requests go through the SOCKS tunnel; when the video then keeps running out (5 s of waiting in 30, outside ad breaks, while Twitch's playlist still gets new pieces), the server is left out for 10 minutes and the tunnel moves to the next one under the playing stream; with none left the tab reloads onto Twitch's own qualities
- S21 end by P4 [Background]: The player keeps Twitch's own list, direct; the answer is remembered for the channel a few minutes, and a tunnel no tab uses any more stops a minute later

<!-- ante-layout {"P1":[0,0],"P10":[920,0],"P11":[0,0],"P12":[460,0],"P13":[460,220],"P14":[0,220],"P15":[920,220],"P16":[460,220],"P17":[920,-220],"P18":[1380,0],"P19":[1380,220],"P2":[460,0],"P20":[1380,440],"P21":[0,220],"P22":[0,440],"P3":[0,0],"P4":[460,0],"P5":[920,0],"P6":[460,220],"P7":[0,220],"P8":[920,220],"P9":[460,440]} -->
