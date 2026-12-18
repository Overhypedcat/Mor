# Mor privacy policy

Mor is a Firefox extension for Twitch, with a helper program that runs on your own PC. This policy says what Mor
handles, where it goes, and what stays on your PC. Mor has no account, no server of its own, no analytics and no
telemetry. Its developer receives nothing from you.

## What is sent out, and to whom

- **Shazam (Apple):** to name the song a streamer is playing, Mor sends short clips of the Twitch stream's sound,
  5 or 10 seconds each, at most a few a minute while the music filter is on, and none while a song it already knows
  is being removed. Only the stream's sound is sent: nothing about you, your PC or your browsing. Shazam's own privacy
  policy applies to what it receives.
- **YouTube Music and YouTube (Google):** to remove a song, Mor searches for it by its name and artist and downloads
  its audio. Google's privacy policy applies to these searches and downloads.
- **Twitch:** a few seconds after a stream starts playing, and every 10 minutes while it plays, the ad blocker asks
  Twitch for that channel's stream the way Twitch's other players do. These requests carry the channel's name, a
  random device id of their own, and the login headers the Twitch page itself sends Twitch (your Twitch login when
  you're logged in), and go to Twitch only. For the 1440p unlock, Mor asks Twitch for the stream you're watching through the VPN server you added,
  sending your Twitch login (the same one Firefox already sends Twitch) to Twitch only. Twitch's privacy policy applies.
- **Your VPN provider:** while a stream plays through the 1440p unlock, that tab's Twitch video goes through the VPN
  server you added. Your VPN provider's privacy policy applies.

Nothing else is sent anywhere.

## What stays on your PC

- **Your Twitch login:** read from Firefox's own Twitch cookie when a stream starts, handed to the helper for that
  one request; and, for the ad blocker, read from the Twitch page's own requests to Twitch and kept in memory while
  the tab is open. Never stored or logged by Mor.
- **Your VPN server files** (WireGuard `.conf`): kept in `%APPDATA%\Mor\vpn`, used only to start the tunnel, never
  uploaded.
- **Song copies:** the songs' audio, kept in `%LOCALAPPDATA%\Mor\music` so a song heard before needn't be fetched
  again (at most 1 GB; the oldest are removed first).
- **The helper's log:** what the music filter did, step by step (`%LOCALAPPDATA%\Mor\helper.log`, a few MB at most),
  for you to read or to send along with a problem report if you choose to.
- **Clips Shazam couldn't name:** the last 20 of the short clips of the stream's sound that Shazam had no song for,
  kept in `%LOCALAPPDATA%\Mor\unnamed` (about 20 MB at most; the oldest are removed first), so a song the filter
  missed can be looked into. They are never sent anywhere again.
- **Your choices:** which channels you switched the music filter on for, whether the ad blocker, the Ear condom and
  the 1440p unlock are on, and the Ear condom's limit, kept in Firefox's storage for the extension, with the number
  of ad breaks blocked so far (a count, nothing about which streams). The Ear condom's
  measure of the stream's loudness only goes from the Twitch tab to Mor's hub while it's open, and isn't kept.
- **The ad blocker's log:** what it did in the streams you watched (channel names, playlist addresses, what was
  blocked, and how Twitch's player handled the stream), kept in `%LOCALAPPDATA%\Mor\adblock.log` (a few MB at most;
  the oldest part is removed first), for you to read or to send along with a problem report if you choose to. It is
  never sent anywhere by Mor.
- **Reports you save:** only when you press a report button in Mor's hub, a folder in `%LOCALAPPDATA%\Mor\reports`
  with how Mor and the Twitch page stood at that moment (the page's address and channel, Mor's state, the last
  playlists, the recent log) and, for the music filter, the last minute of the stream's sound. The latest 20 are
  kept. They are never sent anywhere by Mor; you choose whether to send one along with a problem report.

The folders above are Windows'. On Linux the helper keeps the VPN server files in
`~/.var/app/io.github.overhypedcat.MorHelper/config/Mor/vpn` (readable only by your user), and everything else in
`~/.var/app/io.github.overhypedcat.MorHelper/data/Mor`. Its background service (for Firefox from a snap or Flathub)
listens on `127.0.0.1:48613`, which only programs on this computer can reach, and lets in only Firefox's extensions
run by your own user; it writes a short log of its own (`service.log`) next to the helper's.

## Removing it

Remove the extension in Firefox (Add-ons and themes > Extensions > Mor > Remove) and run `Uninstall Mor.cmd` (on Linux
`sh "Uninstall Mor.sh"`) from
Mor's folder: it removes the helper's registration and everything listed above under "What stays on your PC".

## Contact

Questions or problems: https://github.com/Overhypedcat/Mor/issues
