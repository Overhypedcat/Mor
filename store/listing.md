# Mor: what to paste into the add-on store's forms

## Name

Mor

## Add-on URL (slug)

mor-twitch (or "mor" if it's free)

## Summary (250 characters at most)

Twitch ad blocker that plays an ad-free feed in the ad's place or holds the last picture with the time left, removes streamers' music, turns loud moments down to your limit, and unlocks region-locked 1440p through your own VPN. Free and open source.

## Description

Mor is a free, open-source Firefox extension for Twitch with four features: a Twitch ad blocker, a music remover, the Ear condom (a loudness limiter) and a 1440p unlock. Everything is controlled from Mor's toolbar button.

**Twitch ad blocker: no pre-roll or mid-roll ads**
Mor keeps the video ads Twitch puts into live streams out of sight and hearing. It keeps other feeds of the stream ready, and when Twitch puts an ad in, the first feed free of the ad plays in its place for the rest of the break. When none is free of it, the ad's pieces reach the player empty: the stream waits on its last picture, silent, and a small label at the top left of the player says so, with the ad's time left counting down. After the break the player is paused and played once, so the sound is in step. The player's controls always stay usable, in fullscreen too. It works on every channel, needs only the extension, and leaves the page alone apart from the label, so 7TV, BetterTTV and FrankerFaceZ keep working.

**Music remover: take the songs out of a Twitch stream**
Mor recognizes the song a streamer is playing (Shazam), fetches its clean copy from YouTube Music or YouTube, finds exactly where in the song the stream is, and subtracts the song from the stream's sound as it plays, matching the streamer's volume and EQ. The streamer's voice, the game and alerts stay. Switch it on per channel. What it's doing shows in Twitch's player controls, with a button to look for the song again.

**Ear condom: no stream louder than your limit**
Screams, alerts and sudden loud moments are turned down to a limit you set, and the sound comes back up smoothly once it's quieter; nothing goes silent. Mor's toolbar button shows how loud the stream has been over the last seconds with your limit across it, and a slider to move the limit. It works on every channel and needs only the extension.

**1440p unlock: watch region-locked 1440p Twitch streams**
Twitch offers its 1440p (Enhanced Broadcasting, HEVC) copies only in some countries. Mor asks Twitch for the stream through a WireGuard VPN server you add (a free Proton VPN server works) and plays it in Twitch's own player, with 1440p in its quality menu. Only that tab's Twitch video goes through the VPN, and only while you watch.

**When something fails**
Mor's toolbar button says what each feature is doing and, when something goes wrong, why. A report button saves the moment on your PC (state, recent log, and for the music remover the last minute of the stream's sound), to look at or attach to a problem report on GitHub.

**The helper (music remover and 1440p unlock)**
The music remover and the 1440p unlock work through a small helper program on your computer (Windows 10 and 11, or Linux with Flatpak, in any Firefox: from the system, Mozilla, a snap or Flathub), which runs only while Mor needs it. It has no window and stops when you leave Twitch or close Firefox. Install it once: download Mor from https://github.com/Overhypedcat/Mor/releases/latest (Source code zip), unzip it, and double-click Install Mor.cmd (on Linux, run sh "Install Mor.sh" in the folder). Mor's toolbar button shows these steps when the helper is missing. The ad blocker works without it.

**Heads-up**
- When Twitch has no ad-free feed, the stream waits on its last picture until the ad is over, and Mor's toolbar button says why no feed was used. When Twitch changes how it delivers ads, some can get through until Mor is updated.
- Some songs won't be removed: niche songs Shazam doesn't know, or versions YouTube doesn't have (remixes, sped-up or live versions). Mor says so when it happens.
- Loud music can leave faint traces, since Twitch re-encodes each stream's sound.
- On Windows, your antivirus may flag the helper as unknown the first time (a false positive): it's built on your PC when you install it. The full source is on GitHub.

**Privacy:** nothing about you is collected. Short clips of the stream's sound go to Shazam to name songs; songs are searched and downloaded from YouTube; the ad blocker asks Twitch for other feeds of the stream with the login the Twitch page itself sends, and a random device id of its own. Everything else (your VPN files, your Twitch login, song copies, logs and reports) stays on your PC. No account, no analytics, no telemetry.

Open source (MIT): https://github.com/Overhypedcat/Mor

## Categories

Photos, Music & Videos (also: Other, if a second is allowed)

## Tags

twitch, music, streaming, vpn

## Support

- Support site: https://github.com/Overhypedcat/Mor/issues
- Homepage: https://github.com/Overhypedcat/Mor

## License

MIT License

## Privacy policy

Paste the text of PRIVACY.md (https://github.com/Overhypedcat/Mor/blob/main/PRIVACY.md).

## Screenshots (with captions)

1. `screenshot-1-working.png`: Blocking an ad break, removing a song, keeping loud moments down with the Ear condom and playing 1440p through a VPN server, from Mor's toolbar button.
2. `screenshot-2-servers.png`: Your VPN servers, tried in order, with a step-by-step guide to adding Proton VPN ones.
3. `screenshot-3-setup.png`: The ad blocker and the Ear condom work with the extension alone; for the rest, Mor shows how to install its helper.

## Icon

`icon-128.png`

## Notes to reviewer

Mor is open source: https://github.com/Overhypedcat/Mor (extension in `extension/`, helper in `helper/`). None of the extension's code is minified, bundled or generated; the uploaded files are the repository's `extension/` folder as is (tests excluded). No remote code is loaded or run by the extension.

The extension talks over native messaging (`mor_helper`) to a helper the user installs from the GitHub repository (`Install Mor.cmd`: a Python environment, a small C# launcher built on the user's PC with Windows' own compiler, and the open-source wireproxy, checked against its published SHA-256; on Linux `Install Mor.sh` installs it as a Flatpak, io.github.overhypedcat.MorHelper, built from packaging/flatpak in the repository and attached to each GitHub release; for Firefox from a snap or Flathub, which can't start native hosts, the installer also sets up a systemd user service, `mor-helper serve`, that listens on 127.0.0.1:48613, accepts only WebSocket connections with a moz-extension:// origin from the same user, and starts one ordinary helper per connection, passing the native messages through). Without the helper, the extension shows the user how to install it (hub setup card) and does nothing else.

What each permission is for:
- `nativeMessaging`: the helper (song recognition and lining up; the VPN tunnel; writing the logs and the reports the user saves).
- `webRequest`, `webRequestBlocking` on usher.ttvnw.net: the 1440p unlock reads Twitch's stream playlist and, when the user's VPN offers more qualities, replaces it with the one fetched through the VPN (`filterResponseData`).
- `webRequest`, `webRequestBlocking` on Twitch's live playlists and video pieces (`*.ttvnw.net`, `*.live-video.net`): the ad blocker reads each media playlist and, during an ad break, serves the player another feed of the same stream that is free of the ad, or answers each ad piece with an empty clip (`filterResponseData`); requests to Twitch's own ad server (`ads.twitch.tv`) are cancelled. `onBeforeSendHeaders` on gql.twitch.tv reads the login headers the page sends Twitch, to send them with the ad blocker's own asks to Twitch (kept in memory only). A script in the page's own world asks the page's own stream as Twitch's embed player. After a break, the page pauses and plays Twitch's player once so the sound is in step with the picture.
- `proxy`: only the tab playing an unlocked stream has its `*.ttvnw.net` / `*.live-video.net` requests sent to the helper's local SOCKS tunnel (127.0.0.1); everything else goes direct.
- `cookies` (twitch.tv): reads Twitch's own `auth-token` cookie for the one request the unlock makes to Twitch through the VPN; never stored.
- `storage`: the user's per-channel filter choices, the ad blocker's, the Ear condom's and the unlock's switches, the Ear condom's limit, and the count of ad breaks blocked.
- `tabs`: which Twitch tab the hub is about; reloading a stream when the unlock is switched.
- Host permissions twitch.tv, ttvnw.net, live-video.net: the content scripts on Twitch (the player's sound through the AudioWorklets that remove the song and turn loud moments down; the ad blocker's label on the player; playing a stream Twitch's player left paused when it loaded; `media-watch.js`, which only reads the times of the pieces the player hands its MediaSource, for the ad blocker's log) and the requests above.

Data collection (`websiteContent`): short clips of the Twitch stream's sound are sent to Shazam to recognize songs (by the helper). Nothing else leaves the user's PC except to the services listed in the privacy policy.

To test without the helper: install the extension, open Mor's toolbar button: the setup card appears. With the helper: run Install Mor.cmd (Windows) or sh "Install Mor.sh" (Linux) from the repository, open any Twitch channel playing music, and Mor's text in the player controls shows it listening, then removing the song.
