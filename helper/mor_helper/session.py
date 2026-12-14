"""One tab's music filter on the helper's side: the stream's sound comes in (heard), the Tracker works out the song
and its place, and the tab gets back the song's copy and each new place (Playing), plus everything the filter tells
(status lines, see musicfilter/status.py).

The tab subtracts; this side never holds up the sound.
"""
import base64
import logging
import math
import threading
import time

import numpy as np

from mor_helper.musicfilter import relay, songs, status, unnamed

CHUNK = 512 * 1024  # bytes of a song's copy per message: native messages to Firefox stay under 1 MB
POOR_LIST = 30  # the latest seconds of removal a report carries
REMOVAL_LOG_S = 10  # seconds of the tab's removal gathered into a log line
REPORT_S = 60  # seconds of the stream's sound a report carries
WATCH_S = 0.01  # how often the Tracker's .playing is looked at, to tell the tab as soon as it changes
log = logging.getLogger("mor.filter")


def _log_alignment():
    """Each try at lining a copy up with the stream, with how sure it was against what counts (align.SURE, or
    STILL_SURE when following a song), in the log: the reason a copy didn't line up. The results are untouched."""
    align = relay.align
    if getattr(align.find, "logged", False):
        return
    find, still = align.find, align.still

    def logged_find(stream, song, reduced_song=None, expected=None):
        at, score = find(stream, song, reduced_song, expected)
        log.info("lining up: %s (sure %.1f, %.1f counts)", "found" if at is not None else "not found", score,
                 align.SURE)
        return at, score

    def logged_still(stream, song, reduced_song, expected, reach=align.REACH):
        at, score = still(stream, song, reduced_song, expected, reach)
        if at is None:
            log.info("following: not where it was (sure %.1f, %.1f counts)", score, align.STILL_SURE)
        return at, score

    logged_find.logged = True
    align.find, align.still = logged_find, logged_still


_log_alignment()


class FilterSession:
    def __init__(self, sid, send, budget, library=None, tracker_factory=relay.Tracker, clock=time.monotonic):
        """send(message dict) goes to the extension; budget is Shazam's, shared by every tab (one connection)."""
        self.sid, self.send = sid, send
        self.heard = relay.Heard()
        self.recent = relay.Heard(seconds=REPORT_S)  # the last minute of the stream, for a report
        self.teller = status.Server(self._tell)
        self.tracker = tracker_factory(self.heard, library or songs.Library(), self.teller.set, self.teller.report,
                                       on_ready=self.teller.ready, on_step=self.teller.step,
                                       on_until=self.teller.until, clock=clock)
        self.tracker.budget = budget
        self._log_copies()
        self._log_answers()
        self.stopped = threading.Event()
        self.sent_copy = None  # the YouTube id of the copy the tab holds
        self.told = None  # the Playing the tab was last told
        self.seq = 0
        self.removals = []  # dB turned down each second since the last log line
        self.ear_removals = []  # the same for each ear: [left, right] (None: not told, an older tab)

    def _tell(self, text):
        """A status line to the tab, and (but Shazam's countdown) to the log: what the filter did, step by step."""
        if not text.startswith(status.READY):
            log.info("%s %s", self.sid, text)
        self.send({"type": "status", "sid": self.sid, "line": text})

    def _log_copies(self):
        """Which YouTube copy each try fetched and lined up, in the log (the Tracker's own steps name only the song)."""
        copy = getattr(self.tracker, "_copy", None)
        if copy is None:
            return

        def logged(video_id):
            log.info("%s trying YouTube copy %s", self.sid, video_id)
            return copy(video_id)
        self.tracker._copy = logged

    def _log_answers(self):
        """What Shazam answered each time it was asked, in the log; the sound it couldn't name is kept on disk
        (unnamed.py), so a missed song can be looked into afterwards. Its answer goes on to the Tracker untouched."""
        recognize = getattr(self.tracker, "recognize", None)
        if recognize is None:
            return

        def logged(sound):
            seconds = len(sound) / relay.RATE
            try:
                song = recognize(sound)
            except Exception as error:
                log.info("%s Shazam: no answer on %.1f s (%s)", self.sid, seconds, songs.reason(error))
                raise
            if song and songs.is_sound_effect(song):
                log.info("%s Shazam: %s, on %.1f s: a sound effect, not a song, so nothing to take out", self.sid, song,
                         seconds)
                return None
            if song:
                log.info("%s Shazam: %s, on %.1f s", self.sid, song, seconds)
                return song
            try:
                kept = f"kept as {unnamed.keep(sound)}"
            except OSError as error:
                kept = f"which couldn't be kept: {songs.reason(error)}"
            log.info("%s Shazam: no song in %.1f s (level %.4f), %s", self.sid, seconds, unnamed.level(sound), kept)
            return song
        self.tracker.recognize = logged

    def start(self):
        log.info("%s filter started", self.sid)
        self.teller.tell(status.line(status.LISTENING))
        self.tracker._tell_ready()  # the tab knows from the start whether a retry can go
        threading.Thread(target=self._think, daemon=True).start()
        threading.Thread(target=self._watch, daemon=True).start()

    def stop(self):
        log.info("%s filter stopped", self.sid)
        self.stopped.set()
        self.tracker.stopped = True  # its clips no longer wait for a turn among the tabs' (the budget is shared)
        self.tracker.budget.leave(self.tracker)

    def hear(self, data):
        """Mono float32 samples from the tab, base64: every sample the tab's filter took in, in order."""
        samples = np.frombuffer(base64.b64decode(data), "<f4")
        self.heard.add(samples)
        self.recent.add(samples)

    def snapshot(self):
        """How this tab's filter stands now, for a report: plain data."""
        t = self.tracker
        now = t.clock() if callable(getattr(t, "clock", None)) else time.monotonic()
        playing = t.playing
        retry = getattr(t, "retry", None)

        def ahead(at):
            return round(at - now, 2) if isinstance(at, (int, float)) and math.isfinite(at) else None
        return {
            "sid": self.sid, "heard_seconds": round(self.recent.total / relay.RATE, 1),
            "playing": None if playing is None else {
                "song": str(playing.song), "copy": playing.video_id, "offset": int(playing.offset),
                "round": playing.round},
            "sent_copy": self.sent_copy, "round": getattr(t, "round", None), "misses": getattr(t, "misses", None),
            "retry": None if not retry else [str(retry[0]), retry[1]],
            "avoid": list(t.avoid) if getattr(t, "avoid", None) else None,
            "unusable": {str(k): str(v) for k, v in (getattr(t, "unusable", None) or {}).items()},
            "mismatched": sorted(str(s) for s in (getattr(t, "mismatched", None) or ())),
            "shazam_refused": getattr(t, "refused", None), "too_many_in_a_row": getattr(t, "limited", None),
            "ask_in_s": ahead(getattr(t, "ask_at", None)), "shazam_free_in_s": ahead(getattr(t, "shazam_after", None)),
            "routine": getattr(t, "routine", None), "stopped": self.stopped.is_set(),
            "rate_ppm": round(getattr(t, "rate", 0.0) * 1e6, 1),
            "removed_db": [round(entry[1], 1) for entry in (getattr(t, "removed", None) or [])][-POOR_LIST:],
            "in_step": [entry[2] for entry in (getattr(t, "removed", None) or [])][-POOR_LIST:],
            "poor_copies": sorted(f"{k} {v}" for k, v in (getattr(t, "poor", None) or ())),
        }

    def last_minute(self):
        """(the last minute of the stream's sound as the tab's filter took it in, or less when less came)"""
        length = min(self.recent.total, len(self.recent.buffer))
        sound, _ = self.recent.latest(length) if length else (None, 0)
        return sound

    def retry(self):
        self.tracker.retry_soon()

    def removal(self, message):
        """How far the tab's filter turned the sound down the last second, and how it follows the song: to the
        Tracker (a copy that takes nothing out is changed), and to the log every REMOVAL_LOG_S."""
        try:
            removed = float(message.get("removed"))
        except (TypeError, ValueError):
            return
        if not math.isfinite(removed):
            return
        clear = message.get("clear")
        clear = int(clear) if isinstance(clear, (int, float)) and math.isfinite(clear) else None
        volumes = message.get("volumes")
        volumes = volumes if isinstance(volumes, list) and len(volumes) == 2 else [None, None]
        heard = [v if isinstance(v, (int, float)) and math.isfinite(v) else None for v in volumes]
        feed = getattr(self.tracker, "removal", None)
        if feed:
            feed(removed, clear, None if None in heard else heard)
        self.removals.append(removed)
        ears = message.get("ears")
        ears = ears if isinstance(ears, list) and len(ears) == 2 else [None, None]
        self.ear_removals.append([db if isinstance(db, (int, float)) and math.isfinite(db) else None for db in ears])
        hear = lambda v: f"{v:.3f}" if isinstance(v, (int, float)) and math.isfinite(v) else "?"
        for ch in message.get("fresh") or []:
            if ch in (0, 1):
                log.info("%s the %s ear took nothing out while the other did (its canceller heard the song at %s, the "
                         "other's at %s): it starts afresh", self.sid, ("left", "right")[ch], hear(volumes[ch]),
                         hear(volumes[1 - ch]))
        if len(self.removals) >= REMOVAL_LOG_S:
            rate, gap = message.get("rate"), message.get("gap")
            each = lambda ch: " ".join("?" if e[ch] is None else f"{e[ch]:.0f}" for e in self.ear_removals)
            log.info("%s removing: %s dB the last %d s (left %s, right %s; song heard at %s/%s), the song %s ppm "
                     "fast against its copy%s",
                     self.sid, " ".join(f"{r:.0f}" for r in self.removals), len(self.removals), each(0), each(1),
                     hear(volumes[0]), hear(volumes[1]),
                     f"{rate * 1e6:.0f}" if isinstance(rate, (int, float)) else "?",
                     f", {gap:+.2f} samples off" if isinstance(gap, (int, float)) else "")
            self.removals = []
            self.ear_removals = []

    def broken(self, text):
        """The tab's filter broke (the sound goes through unfiltered from now on): said, and it stays said."""
        self.teller.report(text, lasting=True)

    def _think(self):
        """relay.Tracker.run, until the tab is gone."""
        try:
            relay._warm_up()
        except songs.Problem as problem:
            self.teller.report(status.problem(problem.short, str(problem)), lasting=True)
            return
        except Exception as error:  # never a thread ending unsaid: the filter would just stay "Listening"
            log.error("%s warm-up: %s", self.sid, error)
            self.teller.report(status.problem("Music filter error", "The music filter couldn't start: "
                                              f"{type(error).__name__}: {songs.reason(error)}"), lasting=True)
            return
        while not self.stopped.is_set():
            self.tracker.look()
            time.sleep(0.2)

    def _watch(self):
        while not self.stopped.is_set():
            self.tell_playing()
            time.sleep(WATCH_S)

    def tell_playing(self):
        """Tell the tab when the Tracker's Playing changed: the copy first when the tab hasn't got it."""
        playing = self.tracker.playing
        if playing is self.told:
            return
        self.told = playing
        if playing is not None and playing.video_id != self.sent_copy:
            self.send_copy(playing.video_id or "", playing.sound)
            self.sent_copy = playing.video_id
        self.seq += 1
        if playing is None:
            log.info("%s nothing to take out", self.sid)
        else:
            log.info("%s taking out %s (copy %s, song sample %d at stream sample 0, round %d)", self.sid,
                     playing.song, playing.video_id, playing.offset, playing.round)
        message = {"type": "playing", "sid": self.sid, "seq": self.seq, "playing": None}
        if playing is not None:
            message["playing"] = {"key": playing.song.key, "title": playing.song.title, "artist": playing.song.artist,
                                  "copy": playing.video_id or "", "offset": int(playing.offset),
                                  "round": playing.round, "rate": float(playing.rate),
                                  "anchor": int(playing.anchor)}
        self.send(message)

    def send_copy(self, video_id, sound):
        """A song's 16-bit stereo copy (2, n), left channel then right, in pieces."""
        data = np.ascontiguousarray(sound, "<i2").tobytes()
        parts = max(1, -(-len(data) // CHUNK))
        for i in range(parts):
            self.send({"type": "copy", "sid": self.sid, "copy": video_id, "part": i, "parts": parts,
                       "length": int(sound.shape[1]),
                       "data": base64.b64encode(data[i * CHUNK:(i + 1) * CHUNK]).decode("ascii")})
