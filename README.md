<p align="center"><img src="extension/icons/mor.svg" width="96" alt="Mor logo: a purple smiley"></p>

# Mor: Twitch ad blocker, music remover, loudness limiter and 1440p unlock for Firefox

**Mor is a free, open-source Firefox extension for Twitch** with four features:

- **Twitch ad blocker**: keeps pre-roll and mid-roll ads on Twitch live streams out of sight and hearing. An ad-free
  feed of the stream plays in the ad's place when Twitch has one; otherwise the stream waits on its last picture,
  silent, with the ad's time left counting down at the top left of the player.
- **Music remover**: removes the music a streamer plays from the live stream's sound, so you hear their voice and the
  game without the songs.
- **Ear condom**: a loudness limiter. Screams, alerts and loud moments are turned down to a limit you set, so
  nothing on stream gets louder than that.
- **1440p unlock**: plays Twitch's region-locked **1440p** (Enhanced Broadcasting, HEVC) streams through your own
  VPN, for the stream you're watching only.

Everything is controlled from Mor's button in the Firefox toolbar. Mor works alongside 7TV, BetterTTV and
FrankerFaceZ.

## Features

### Twitch ad blocker: pre-rolls and ad breaks out of sight and hearing

- On from the start, for every channel; switched from Mor's toolbar button. It needs nothing but the extension.
  Switching it starts the stream you're watching again, so the player gets its video one way from the start.
- The page asks Twitch for its stream as Twitch's embed player, which Twitch gives fewer pre-rolls.
- Mor keeps three other feeds of the stream ready, asked from Twitch the way its Android app and its small players
  ask, with your Twitch login. They are asked for while the stream plays between breaks: a feed asked for during a
  break comes with the ad.
- When Twitch puts an ad into the stream, the first of those feeds read free of the ad plays in its place, and stays
  for the rest of the break. A small label at the top left of the player says "Blocking ads (720p)", with the quality
  it plays in, which can be lower than the one you chose until the break ends.
- When no feed is free of the ad, or the feed gets the ad too, the ad's pieces of video reach Twitch's player empty:
  the stream waits on its last picture, silent, and the label says "No ad-free feed found, ad ends in 0:32". The time
  is read from the break's own length in Twitch's playlist and counts down by the clock; it never goes up.
- The break is over, and the label goes, as soon as the stream's own pieces come again (the ad's stay listed in
  Twitch's playlist up to half a minute longer, still answered empty). Twitch's player is then paused and played
  again at once, so its sound is in step with its picture. A stream you paused yourself stays paused.
- The player's controls are never covered: pause, volume, quality, theatre mode and fullscreen work during a break as
  at any other time.
- Mor's hub says the same as the label, and why when no feed was free of the ad ("No ad-free feed"). A break waited
  out on the last picture isn't counted as blocked.
- Twitch's banner and display ads on the page are refused. Above the chat, the small player Twitch opens during a
  break, the video ads Twitch sometimes plays there and its "Go ad-free with Turbo" box are hidden, and their sound
  is off.

### Music remover: take the songs out of a Twitch stream's sound

- Off until you switch it on for a channel from Mor's toolbar button while you watch it. Mor remembers the channels
  you've switched on, and keeps working while the Twitch tab is in the background.
- The song is taken out of the sound as it plays. The streamer's voice, the game and alerts stay.
- The first seconds of each song are heard until it's recognized. Songs heard before are recognized again at once.
- The song is kept in step with the stream even when the streamer's PC plays it a little faster or slower than its
  copy. When a copy doesn't match the version playing (a remaster, another mix), Mor notices that the song isn't
  coming out and tries the next copy by itself, at once when the copy has plainly lost the song.
- Sound effects Shazam names (applause, crowd noise) aren't songs: Mor leaves them in the sound and doesn't say it's
  removing them.
- Copies longer than 15 minutes (hour-long loops and compilations) are never downloaded or loaded, so a song can't
  fill the computer's memory. A song YouTube has only in such videos isn't removed; the player says "Only long
  videos".
- Switching channels doesn't use up Shazam's allowance: the first look on a new channel waits until the last ask is
  20 seconds old.
- Twitch's player controls show what the filter is doing, next to Twitch's own buttons, in a few words as it happens:
  "Listening in 12 s" (counting down to the next sound clip Shazam hears), "Listening" (while that clip is being
  heard), "Asking Shazam", "Downloading", "Lining up", "Removing song" (hover over it for the song's name). What went
  wrong shows in red; hover over it for the whole story.
- A retry button beside that text looks for the song again when it isn't being removed.

### Ear condom: no stream louder than your limit

- Off until you switch it on in Mor's hub; then it works on every channel, with or without the music remover, and
  needs nothing but the extension.
- Wherever the stream's sound gets louder than your limit, it's turned down to the limit, and comes back up smoothly
  once it's quieter again. Nothing goes silent: you still hear the scream or the alert, just not louder than the
  limit. The sound is held back 5 thousandths of a second, so it's already turned down when a loud moment starts.
- The hub shows how loud the stream has been over the last seconds, with your limit as a line across it and what
  went over it marked; the slider under the graph moves the limit, and the sound follows at once.
- It measures what you hear from Twitch: after Twitch's own volume slider, before Windows' volume.

### 1440p unlock: watch region-locked 1440p Twitch streams in Firefox

- Twitch offers its 1440p (HEVC) copies only to logged-in viewers in some countries. With a WireGuard VPN server you
  add (a free Proton VPN server works), the stream plays in Twitch's own player with the 1440p quality available:
  choose 1440p in Twitch's quality menu.
- Only that tab's Twitch video goes through the VPN, and only while you watch it. Everything else on your PC, and in
  Firefox, uses your normal connection.
- When the VPN offers nothing more than your normal connection, the stream plays normally and nothing goes through
  the VPN.
- When a VPN server is too slow for the stream (the video keeps running out), Mor moves to your next server without
  stopping the stream, and leaves the slow one out for 10 minutes. With every server too slow, the stream plays in
  Twitch's own qualities, and the hub says why.

### Streams start by themselves

- When Twitch's player loads a channel's stream and leaves it paused, Mor presses play for it as soon as the stream
  can play, in the first seconds after it loads. A stream you pause yourself stays paused.

### The hub

Mor's toolbar button opens its hub:

- **Ad blocker**: on or off for all channels, and what it's doing in the stream you're watching: "Waiting for
  stream", "No ads so far", "Looking for an ad-free feed", "Blocking ads (720p)" (while a feed plays in the ad's
  place), "No ad-free feed found" (while the stream waits on its last picture), "Last ad break waited out", how many
  ad breaks it has blocked since Mor was installed (all channels together), or what went wrong and why.
- **Music filter**: on or off for the channel you're watching, what the filter is doing (with the name of the song
  it's removing), and the retry button.
- **Ear condom**: on or off for all channels; while it's on, the stream's loudness over the last seconds and the
  slider for the limit.
- A **report** button (a flag) beside the ad blocker's and the music filter's status: press it when one of them fails
  you, and Mor saves a report of that moment on your PC. The hub says where (`Mor\reports\...`); send that folder
  along with a problem report on GitHub.
- **1440p unlock**: on or off for all channels. When it's on, Mor checks each live stream as it starts and shows
  whether it's playing a locked quality through the VPN. Under **VPN servers** are the servers Mor tries, in order;
  **Add servers** opens a page to add `.conf` files.
- Mor's version number, at the bottom.

### Alongside other extensions

- Mor's ad blocker works on the playlists and video pieces the player downloads; in the page it adds only its label
  and hides what Twitch shows above the chat during a break. So extensions that change the page, such as 7TV,
  BetterTTV and FrankerFaceZ, work as before.
- The music filter rests while the stream waits on its last picture and carries on with the stream after it, also
  through a feed played in the ad's place.
- A stream unlocked to 1440p plays the feed's quality while a feed plays in the ad's place, then 1440p again.
- Another Twitch ad blocker is best switched off: both work on the same playlists, and the other one may swap or
  reload the player in the middle of Mor's break.

## How it works

Mor has two parts: the Firefox extension, and a small helper program on your PC that the extension starts through
Firefox's native messaging. The ad blocker is all in the extension; the music filter and the 1440p unlock use the
helper. The helper has no window, runs only while the extension needs it, and ends when Firefox closes. Only the
extension with Mor's id can start it.

On Linux, Firefox from a snap (Ubuntu's own) or from Flathub runs in a sandbox that can't start helper programs, so
the helper also has a small background service there, started with your login: it waits on `127.0.0.1:48613` (this
computer only) and, for each connection from Mor's extension, starts the same helper and passes its messages
through, so the helper still runs only while the extension needs it. It lets in only Firefox's extensions (a web
page can't connect) run by your own user. The extension uses it only when Firefox can't start the helper itself.

### The ad blocker

1. The page asks Twitch for its stream as Twitch's embed player rather than its main player, without the page's
   device id (a page script changes that one request), which Twitch gives fewer pre-rolls. Twitch's player downloads
   a list of the stream's qualities, then one quality's playlist every two seconds, which names the next pieces of
   video. Twitch puts its ads into that playlist as pieces of video, marked as ads. The extension reads each of these
   answers before the player gets it (Firefox's `webRequest.filterResponseData`).
2. A playlist without ads goes to the player as Twitch sent it.
3. Once the stream has played a few seconds outside a break, the extension asks Twitch for three other feeds of the
   same stream as Twitch's Android app, its Android picture-by-picture player and its autoplay player do, with the
   login the page itself sends to Twitch and a device id of Mor's own, and asks again every 10 minutes. It never asks
   during a break: a feed asked for then comes with an ad of its own.
4. A break starts when a playlist has an ad in it. The extension reads those feeds' playlists in the player's
   quality, and the first one free of the ad goes to the player in its place, for the rest of the break. A feed
   counts as free of the ad only when it neither lists nor announces one (Twitch's ad markers come before the ad's
   pieces).
5. Once a playlist announces an ad, its prefetch lines (the next pieces, listed ahead) are taken out: they can
   already be the ad's, and the player would fetch and play them before the ad is listed.
6. With no feed free of the ad, the player gets its own playlist (or the feed's, if that one got the ad too) without
   Twitch's ad markers and without its prefetch line, and each ad piece the player asks for is answered with an empty
   clip in place of the ad (as the vaft userscript does). The player holds its last picture, silent. The time left
   is the break's length from its markers, less how far into it the newest piece is, counted down by the clock and
   only ever corrected down.
7. The first playlist without an ad ends the break: the player gets Twitch's own playlist again, and the page pauses
   Twitch's player and plays it again at once (unless you paused it), so its sound is in step with its picture
   without a new session.

### The music filter

1. The Twitch tab sends the stream's sound through an AudioWorklet (48 kHz) on its way to the speakers, and passes a
   copy of what it hears to the helper.
2. Every 20 seconds, until a song is found, the helper sends a clip of that sound to Shazam, which names the song
   (one allowance for all tabs and channels). The first clip after a channel is opened, a song ends or the retry
   button is pressed is 5 seconds long, so a song is named soon after it starts; each clip after an answer without a
   song is 10 seconds long, so a song under talking or played quietly has more of a chance. Songs heard before are recognized on your PC from stored
   fingerprints, without asking Shazam. Sound effects Shazam names are passed over. While the video stalls, nothing is
   heard or sent.
3. The helper finds the song's clean copy on YouTube Music (or YouTube), downloads it, and works out exactly where
   in the song the stream is.
4. The tab receives the copy and its place and subtracts the song from the sound, matching the streamer's volume and
   EQ as they change. The streamer's PC plays the song by one clock and sends the stream by another, so the song can
   run a few hundred parts in a million fast or slow against its copy: the tab measures the gap between them many
   times a second and reads the copy at the stream's own speed, to a fraction of a sample. What's left of the song
   after the subtraction is turned down, frequency by frequency, as far as it's measured to leak there, so a voice
   over the song stays whole. Each ear is subtracted on its own; an ear that takes nothing out while the other does
   starts its learning over. When the stream moves in the song or the song ends, the helper notices and follows;
   when hardly anything comes out for 15 seconds, or the tab hears none of the song for 3 seconds, it tries another
   copy of the song.

### The Ear condom

1. The Twitch tab sends the stream's sound through a second AudioWorklet after the music filter (or alone, with the
   filter off), on its way to the speakers.
2. It measures the sound's loudness as the RMS of a 10-millisecond window, in dB of full scale, and holds the sound
   back half that window, so each sample's loudness is known when it goes out.
3. Over the limit, the sound is turned down by what it's over. The gain falls within a couple of milliseconds, stays
   down a tenth of a second (so it doesn't pump between syllables) and rises back over a few tenths of a second, so
   it never clicks.
4. While the hub is open, the tab sends it the loudest level of each 50 milliseconds for the graph.

### The 1440p unlock

1. When a live stream starts, the helper asks Twitch for the stream's playlist through a WireGuard tunnel to the VPN
   server you added. The tunnel is `wireproxy`, an open-source WireGuard client that offers a local SOCKS proxy and
   never changes your PC's network settings (no system VPN, no admin rights).
2. The stream starts at once on the qualities your normal connection gets; the VPN's answer can take from a few
   seconds to half a minute. If its playlist offers more, the extension starts Twitch's player again on it (a moment
   of black, also in an ad break) and sends only that tab's Twitch video requests through the tunnel. When the VPN
   answers before Twitch does, the stream starts on it straight away.
3. The tunnel stops a minute after you leave the stream (so the next channel's stream finds it up), or when you
   close Firefox. A channel the VPN offers nothing more on is played directly without asking again for a few
   minutes; previews (the front page, the players that play on hover) are never asked for.
4. The ad blocker's other feeds of an unlocked stream are fetched through the tunnel too, so they come in the same
   qualities and the same video codec as the stream.
5. The page adds up the time the video waits for data while it should be playing (not its start, not your pause, not
   an ad break). When that reaches 5 seconds within 30 while Twitch's playlist keeps getting new pieces (so the
   stream itself isn't stalled), the server is too slow: the tunnel restarts on the next server and the playing
   stream carries on through it (Twitch's playlist and video addresses work from any address).

### Logs and reports

- The helper writes what the music filter does, step by step, to `helper.log`, and what the ad blocker does, playlist
  by playlist, to `adblock.log`, both in `%LOCALAPPDATA%\Mor` and kept to a few MB each. The ad blocker's log also
  says what Twitch's player does with the stream it gets: where its newest sound and picture are, how far apart they
  are, what it has buffered, and when it waits or stalls.
- A report is a folder in `%LOCALAPPDATA%\Mor\reports`: `report.json` (how the extension, the page, the player and
  the helper stood at that moment, and the last playlists Twitch sent and the player got), `log.txt` (what led up to
  it) and, for the music filter, `stream.wav` (the last minute of the stream's sound as the filter took it in). The
  latest 20 reports are kept.

### Components

- `extension/`: the Firefox extension (JavaScript, Manifest V2). `lib/hls.js` reads and rewrites Twitch's playlists
  and `background/adblock.js` is the ad blocker built on it; `audio/filter-worklet.js` removes the song in the tab;
  `content/` runs in the Twitch page (the sound's path, the texts on the player, `mini-player.js` and `.css`, which hide Twitch's small player and video ads above the chat,
  `token-type.js` (in the page's own world, with `token-type-relay.js`), which asks the
  page's stream as the embed player, and `media-watch.js`, which notes what the player does with the stream for the
  log); `background/main.js` connects the
  tabs, the hub and the helper, puts the ad blocker in the way of each tab's playlists and does the 1440p unlock;
  `audio/guard-worklet.js` is the Ear condom's limiter; `hub/` is the toolbar popup (`guard-graph.js` draws the Ear
  condom's graph).
- `helper/`: the helper (Python). `mor_helper/musicfilter/` recognizes, fetches and lines up the songs (Shazam through
  `shazamio`, downloads through `yt-dlp`, decoding through PyAV, the signal work in NumPy); `mor_helper/unlock.py` and
  `vpn.py` ask Twitch through the tunnel (`streamlink`, `wireproxy`). `launcher/MorHelper.cs` is the small program
  Firefox starts, which runs the helper without a window.
- `tools/install.ps1` and `tools/uninstall.ps1`: what `Install Mor.cmd` and `Uninstall Mor.cmd` run.

The song removal in the tab is tested sample for sample against the helper's Python reference.

### What goes where

Everything Mor keeps stays on your computer. There's no Mor account, no Mor server, no analytics and no telemetry. The full
[privacy policy](PRIVACY.md) says what goes where.

- **What goes out to the internet**: short clips of the stream's sound (5 or 10 seconds) to Shazam to name the song;
  searches and song downloads from YouTube Music and YouTube; and requests to Twitch, among them the ad blocker's
  asks for other feeds of the stream, made with your Twitch login as the page sends it and a random device id of
  their own. Nothing else.
- **Your Twitch login**: Mor never stores it. When a stream starts, the extension reads Firefox's own Twitch login
  cookie (`auth-token`) and hands it to the helper for that one request, which sends it only to Twitch (through the
  VPN), exactly as Twitch's site does. The ad blocker sends the login the page itself sends to Twitch along with its
  asks for the stream's other feeds, only to Twitch. It's never written to disk or logged.
- **Your VPN profiles**: the `.conf` files you add are kept in `%APPDATA%\Mor\vpn` on your PC, readable only by your
  Windows account, and used only to start the tunnel. They're never uploaded anywhere. Remove them from the hub, or
  delete the folder.
- **What's kept on disk**: clean song copies for the music filter in `%LOCALAPPDATA%\Mor\music` (at most 1 GB, the
  oldest removed first), the tunnel program in `%LOCALAPPDATA%\Mor\bin`, a short helper log in
  `%LOCALAPPDATA%\Mor\helper.log`, what the ad blocker did in the streams you watched in
  `%LOCALAPPDATA%\Mor\adblock.log` (a few MB at most), the last 20 clips of stream sound that Shazam couldn't name in
  `%LOCALAPPDATA%\Mor\unnamed` (about 20 MB at most), and the reports you save from the hub in
  `%LOCALAPPDATA%\Mor\reports` (the latest 20, a music filter's with a minute of the stream's sound). Mor sends none
  of these anywhere.
- **On Linux** the same files are in the helper's Flatpak folder: the VPN profiles in
  `~/.var/app/io.github.overhypedcat.MorHelper/config/Mor/vpn` (readable only by your user), everything else in
  `~/.var/app/io.github.overhypedcat.MorHelper/data/Mor`.
- **Permissions the extension asks for**: Twitch's sites (to hear and filter the player's sound, and to read and
  rewrite its playlists), proxy (to send only that tab's Twitch video through the VPN), cookies (to read the Twitch login cookie),
  native messaging (to talk to the helper), and storage (your on/off choices and the Ear condom's limit).

## Requirements and installation

Mor needs Firefox 140 or newer on a computer; it does not work in Firefox for Android. The extension is on Firefox's
add-on store ([Mor on addons.mozilla.org](https://addons.mozilla.org/firefox/addon/mor-twitch/)) and here. The ad
blocker works with the extension alone. The music filter and the 1440p unlock need Mor's helper on your computer, on
Windows 10 or 11 or on Linux (x86-64, with Flatpak), which the steps below set up (they add the extension too).

### Install on Windows

1. Download Mor from the [latest release](https://github.com/Overhypedcat/Mor/releases) (**Source code (zip)**)
   and unzip it, or clone this repository.
2. Double-click **`Install Mor.cmd`**. It sets up everything the helper needs and then opens Firefox to add the
   extension: press **Add**.
3. Open a Twitch channel and click Mor's purple smiley in the toolbar.

`Install Mor.cmd` installs what's missing by itself, without admin rights: Python 3.10 or newer and Node.js (through
winget), the helper's Python packages in a folder of its own (`helper\.venv`), and `wireproxy` (from its official
GitHub release, checked against its published checksum). It builds `MorHelper.exe` with the C# compiler that comes
with Windows. Running it again repairs or updates Mor.

### Install on Linux

1. Install Flatpak if your system doesn't have it yet ([flatpak.org/setup](https://flatpak.org/setup/)).
2. Download Mor from the [latest release](https://github.com/Overhypedcat/Mor/releases) (**Source code (zip)**)
   and unzip it, or clone this repository.
3. Open a terminal in Mor's folder and run **`sh "Install Mor.sh"`**. It installs the helper and then opens Firefox to
   add the extension: press **Add**.
4. Open a Twitch channel and click Mor's purple smiley in the toolbar.

The helper comes as a Flatpak (`io.github.overhypedcat.MorHelper`, downloaded from the same release and installed for
your user only), with everything it needs inside: Python and its packages, `wireproxy` and Deno (for YouTube's song
downloads). Flathub is added as a source for the Freedesktop runtime it runs on. The installer then tells Firefox
where the helper is (`~/.mozilla/native-messaging-hosts/mor_helper.json`) and sets up the helper's background
service (`~/.config/systemd/user/mor-helper.service`, started with each login), which Firefox from a snap or from
Flathub needs. Running it again repairs or updates Mor.

### Add VPN servers for the 1440p unlock

The hub has these steps too, under "How to add Proton VPN servers".

1. Make a free account at [protonvpn.com](https://protonvpn.com/free-vpn), or sign in to yours.
2. Open [account.protonvpn.com/downloads](https://account.protonvpn.com/downloads) and scroll to **WireGuard
   configuration**.
3. Give the config any name, and pick **Windows** or **Linux** as the platform (your computer's).
4. Under VPN options, set **NetShield blocker filtering** to **No filter**.
5. In the server list, pick a **free** server in the **Netherlands** or the **United States** and press **Create**.
6. Press **Download** to get a `.conf` file. Make two or three on different servers, in case one is busy.
7. In Mor's hub, press **Add servers** and choose the `.conf` files.

The free Proton plan allows one connection at a time: while Mor uses a server, keep the Proton app disconnected.

### Uninstall

1. Remove Mor in Firefox: **Add-ons and themes > Extensions > Mor > Remove**.
2. On Windows double-click **`Uninstall Mor.cmd`**; on Linux run **`sh "Uninstall Mor.sh"`** in Mor's folder. It
   removes the helper's registration, the helper (on Linux its Flatpak) and Mor's data from your computer.
3. Delete Mor's folder.

### Run the tests

After `Install Mor.cmd` has run, from Mor's folder (on Linux, after `python3 -m venv helper/.venv` and
`helper/.venv/bin/pip install -e helper`, the same with `helper/.venv/bin/python`):

```
helper\.venv\Scripts\python -m unittest discover -s helper\tests     # the helper's tests
node --test "extension/tests/*.test.js"                                # the extension's tests
helper\.venv\Scripts\python extension\tests\fixtures\make_filter_fixture.py   # after changing the filter
```

## Notes

- **Your antivirus may flag Mor (a false positive).** Mor is new, and its helper is built on your PC when you install
  it, so your antivirus has never seen it before. Some antivirus programs flag new, unknown programs like this as
  suspicious, especially `MorHelper.exe` and `wireproxy.exe`. The full source is in this repository. If your antivirus
  blocks a part of Mor, Mor says which part failed, and you can allow it in your antivirus.
- **Linux: every Firefox works, the background service is for the sandboxed ones.** Firefox from your system's
  packages or from Mozilla can start the helper itself; Firefox from a snap or from Flathub reaches it through the
  helper's background service, which needs a system with systemd user sessions (most desktops: Ubuntu, Debian,
  Fedora, Mint, Arch). Without one, `Install Mor.sh` says so, and those two Firefox builds show "Helper missing".
- **The ad blocker depends on how Twitch delivers ads.** When Twitch changes how it marks ads or hands out streams,
  ads can get through until Mor is updated; Mor's hub says so ("Needs an update") when it sees a playlist it can't
  read. A stream in another tab that was already playing when the ad blocker was switched on, or when Mor was
  installed or updated, gets its ads as Twitch sends them until its page is loaded again.
- **Logs and reports need the helper.** The helper writes them; with the add-on store's extension alone, without the
  helper, the ad blocker works but keeps no log, and the report button says the helper is missing.
- **Some songs won't be removed.** Niche songs that Shazam doesn't know, or that aren't on YouTube Music or YouTube in
  the version the streamer plays (remixes, sped-up versions, live versions), stay audible. Mor says so on the player
  when it happens.
- **Loud music can leave artifacts.** Twitch re-encodes each stream's audio, which changes the song in ways that can't
  be fully known and reversed. When the music is loud, faint traces or a slightly watery sound can remain where the
  song was.
- **The 1440p unlock depends on Twitch and the VPN.** It follows Twitch's region rules and needs the VPN server to
  answer; free servers can be busy, and a busy one is swapped for the next only after the stream ran short on it.
  Telling a stall on the streamer's side from a slow server needs the stream's playlists, which only the ad blocker
  reads: with the ad blocker off, such a stall can move the stream to the next server too.
- **The music filter needs a sound output.** With no speaker or headphone connected, or before the first click on
  the page, Firefox can't start the filter's sound: Mor says so on the player and starts by itself once it can.
- Mor is open source under the [MIT License](LICENSE). It's an independent project, not affiliated with Twitch,
  Proton, Shazam or YouTube.
