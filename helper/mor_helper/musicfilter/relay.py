"""The music filter's thinking, for Mor: what song a Twitch tab is playing and where in it the stream is (Tracker).

The sound never passes through here: the tab's AudioWorklet takes the song out (extension/audio/filter.js, a line-for-line port of Filter
and the Canceller below), sends the stream's sound here (Heard), and gets back the song's copy and its place
(Playing) as the Tracker finds them. Filter stays here as the reference that port is tested against.
"""
import math
import threading
import time

import numpy as np

from mor_helper.musicfilter import align, follow, songs, status
from mor_helper.musicfilter.canceller import DELAY, HOP, QUIET_VOLUME, Canceller

RATE = 48000
HEARD_S = 12  # seconds of the stream kept for recognizing and lining up
MATCH_S = 8  # seconds of the stream a song's copy is first lined up with: sure of the place before taking it out
FOLLOW_S = 4  # seconds checked against the song while it's taken out: short, so a song change shows quickly
ASK_S = 5  # seconds Shazam hears in a listening round's first clip (a channel opened, a song over, a retry): short,
# so a song is named soon after it starts
LONGER_ASK_S = 10  # ...and in every clip after an answer without a song (user's choice, 2026-12-08): what's still
# unnamed is likely under talking or quiet, so Shazam hears twice as much of it, at the same one request each
# BUDGET_EVERY_S (the clip's sound is all new: HEARD_S holds it, and the asks are BUDGET_EVERY_S apart)
CHECK_S = 4  # how often the song's place is checked while it's being taken out
LOST = 6  # checks in a row (about 24 s) without finding the song where it should be: it has stopped
SHAZAM_ON_MISSES = (2, 4)  # which of those checks ask Shazam what's playing, when the song can't be found anywhere
# in its copy either (so another song likely plays: its answer is switched to at once, no second request): the 2nd,
# some 8 s after it went missing, so most of what Shazam hears is the new song; the 4th once more, all of it new.
# Everything else is worked out from the copy, without a request
# until then it's still taken out: a moment of not hearing it well (a shout over it, a quiet part) is no reason to
# let it through, and taking out a song that has stopped costs nothing (its volume goes to nothing)
NEXT_SONG_WAIT_S = 0  # once a song is over (or let go), this long before Shazam is asked what's next: at once, for
# the next song to be named as soon as can be (it was 5 s until 2026-11-20, for the gap between songs)
LISTEN_S = 6  # a song named but not taken out yet (no copy lined up, a download failed): tried again this soon
KNOWN_S = 10  # how often the stream is looked for among the songs heard before, while none is taken out (no request)
KNOWN_MAX = 60  # the latest songs heard before that are looked through (about 3 s for all of them)
# how often Shazam is asked while a song with no usable copy plays: there's nothing to follow it with, so this is
# how soon a skip to another song is noticed (a wait for its length would miss a skip until then)
UNUSABLE_S = 20
# Shazam's own limit, measured from a home connection (2026-10-30, again 2026-10-31 over 300 requests; it's published
# nowhere, and it answers a plain 429 with no say of how long to wait): 2 requests at once, the 3rd refused; after
# that about 3.5 a minute however fast it's asked (one each 10 s, 5 s, 3 s or 1.5 s all got 3.5 to 4 a minute
# through). A short refusal is over in 40 to 90 s, but a hundred requests into it kept it refusing 8 to 14 minutes.
# So all of the filter's requests share one budget just under that (a refusal costs a minute and more)...
BUDGET = 2  # requests at once
BUDGET_EVERY_S = 20  # one more each this long: 3 a minute
# ...and when it refuses anyway, it's left alone this long, doubling each time it still does, up to LIMITED_MAX_S
LIMITED_S = 60
LIMITED_MAX_S = 240
# While no song is being taken out, an answer without a song has Shazam next asked BUDGET_EVERY_S later, about the
# last LONGER_ASK_S seconds of it (the rest is the gap). Listening uses the budget as fast as it refills, for as
# long as it takes (no rest, no easing off: with no music the filter is switched off). One request is kept spare
# for a song's end, a song lost and the retry button: a routine clip (Tracker.routine) goes out only when one is
# left after it, so once the spare was used the next clip waits for it to be back, at most about 40 s after the
# clip before (with one tab filtering; tabs share the budget, and each then gets its clips less often). Asking
# again about a song that can't be taken out, or after YouTube couldn't be reached, is routine too. A song is
# wholly in a clip about 25 s after it starts at most (about 40 s after a retry). (Until 2026-12-03: a 3 s gap, and after two answers without a song a minute's rest, which spent both on a
# quiet start and missed a song starting 15 s in for a minute.)
# Several tabs filtering share the budget: their routine clips take turns, in the order they came due (a tab that
# found a song, was refused by Shazam or closed leaves the line; one not heard from for this long, whatever kept it,
# gives its turn up)
TURN_KEPT_S = 25
# The look through the songs heard before takes a while (seconds, with many of them), and the clip is sent after
# it: so the look for a clip starts this many times its last duration before the clip is due, and the clip goes out
# on time (a look that takes longer than that still has it go out late by the difference)
KNOWN_LEAD = 1.25
FIT_S = 8  # seconds the places the song was found at must span before its speed is worked out from them
FIT_PLACES = 8  # the latest places it's worked out from
# a copy that turned the sound down by less than POOR_DB (dB) every second for POOR_S seconds while the song played
# where it says isn't the version playing (a copy that takes the song out takes 10 dB and more; a voice over it,
# 4 dB or so: measured 2026-12-07)
POOR_DB = 2.0
POOR_S = 15
# a copy both of whose cancellers heard none of it (their gain under QUIET_VOLUME) LOST_S seconds running has lost the
# song for good: in the user's logs to 2026-12-14 (481 copies) that came before a copy working again 0 times in 33
# (a copy lined up by chance: 50 Cent - P.I.M.P., 2026-12-14, said "Removing song" while taking out nothing)
LOST_S = 3
JUMP = HOP  # the song's place moving by more than this: the cancellers start over there (keeping the shape)
# the song's place found a few samples off from where it was is no move: lining up wavers that much with the voice
# over it, and the shape already covers such a little delay; following each would cost the shape its fine tuning
WAVER = align.REACH
# what it's doing, as the pill on the player and the hub say it (status.py): a few words, never a song's name
LISTENING_STEP = "Listening"  # while the clip Shazam is asked about next is being heard
WAITING_STEP = "Listening in"  # before that, counting down to it (status UNTIL)
ASKING_STEP = "Asking Shazam"
REMOVING_STEP = "Removing song"
LOST_STEP = "Lost sync, searching"
RETRIES = 2  # a song Shazam named that couldn't be taken out yet (no copy lined up, or none could be had) is tried
# again this many times without asking Shazam again: a first try can fail on talking over it, or a download


class Mono:
    """A 16-bit stereo sound read as mono floats, a slice at a time (the whole song as floats is a lot of memory)."""

    def __init__(self, sound):
        self.sound = sound

    def __len__(self):
        return self.sound.shape[1]

    def __getitem__(self, part):
        return self.sound[:, part].mean(0, dtype=np.float32) / 32768.0


def listen_wait():
    """Seconds from one ask to the next while no song is found, however many answers without a song came before."""
    return BUDGET_EVERY_S


class Budget:
    """How many Shazam requests may go out now: BUDGET at once, one more every BUDGET_EVERY_S. Shared by every
    tab's Tracker, each on a thread of its own."""

    def __init__(self, clock, size=BUDGET, every=BUDGET_EVERY_S):
        self.clock, self.size, self.every = clock, size, every
        self._base, self.at = float(size), clock()
        self.lock = threading.RLock()
        self.turns = {}  # who waits to send a routine clip -> when it last said so, in the order they came

    @property
    def left(self):
        """The requests there now: what there was when it last changed (at), refilled since. (Worked out from that
        each time, never added up a little at each look: those additions' rounding put the clips off.)"""
        return min(self.size, self._base + max(0.0, self.clock() - self.at) / self.every)

    @left.setter
    def left(self, value):
        self._base, self.at = float(value), self.clock()

    def _ahead(self, who, peek=False):
        """How many wait for their turn before who, who joins the line (or says it still waits); peek: only counted,
        who isn't put in the line (all who are in it come before one that isn't)."""
        now = self.clock()
        for other, seen in list(self.turns.items()):
            if other is not who and now - seen > TURN_KEPT_S:
                del self.turns[other]
        if peek:
            return list(self.turns).index(who) if who in self.turns else len(self.turns)
        self.turns[who] = now  # (its place stays: a dict keeps the order things were first put in)
        return list(self.turns).index(who)

    def wait(self, need=1, who=None, peek=False):
        """Seconds until this many requests are there (all of them at most), so one may go out (0: now). who: a
        routine clip's sender, which waits for its turn among the others (each before it takes a request first);
        peek: the wait counted for who without putting it in the line (a countdown shown before its clip is due)."""
        with self.lock:
            need = min(need, self.size) + (self._ahead(who, peek) if who is not None else 0)
            return 0.0 if self.left >= need - 1e-6 else (need - self.left) * self.every  # (a hair short: rounding)

    def take(self, need=1, who=None):
        """Take a request, if this many are there (and it's who's turn, having waited for it): whether it did."""
        with self.lock:
            if who is not None and next(iter(self.turns), None) is not who:
                return False
            if self.left < min(need, self.size) - 1e-6:
                return False
            self.left -= 1
            self.turns.pop(who, None)
            return True

    def leave(self, who):
        """who no longer waits for a turn."""
        with self.lock:
            self.turns.pop(who, None)


class Playing:
    """A song being taken out: its sound (16-bit stereo), and where it is: the song sample under stream sample s is
    s + offset + rate * (s - anchor) (rate: how much faster the song runs in the stream than in its copy, a few
    parts in ten thousand at most, the streamer's clocks; see follow.py); which YouTube copy that is (video_id), and
    which retry it came from (round: the cancellers start afresh for a new one)."""

    def __init__(self, song, sound, reduced, offset, video_id=None, round=0, rate=0.0, anchor=0):
        self.song, self.sound, self.reduced, self.offset = song, sound, reduced, offset
        self.video_id, self.round, self.rate, self.anchor = video_id, round, rate, anchor

    def at(self, start, rate=None):
        """The song sample (fractional) under stream sample start; by this speed, or its own."""
        return start + self.offset + (self.rate if rate is None else rate) * (start - self.anchor)

    def moved_to(self, at, start, rate=0.0):
        """The same song from the same copy, song sample at under stream sample start."""
        return Playing(self.song, self.sound, self.reduced, at - start, self.video_id, self.round, rate, start)

    def slice(self, start, length):
        """The song's sound under these stream samples, shape (2, length) floats; None once it's over or before it
        starts."""
        at = start + self.offset
        if at + length <= 0 or at >= self.sound.shape[1]:
            return None
        out = np.zeros((2, length), np.float32)
        lo, hi = max(at, 0), min(at + length, self.sound.shape[1])
        out[:, lo - at: hi - at] = self.sound[:, lo:hi] / 32768.0
        return out


class Heard:
    """The latest HEARD_S seconds of the stream, mono, and how many samples came before them."""

    def __init__(self, seconds=HEARD_S, rate=RATE):
        self.buffer = np.zeros(seconds * rate, np.float32)  # a ring: sample i sits at i % its length
        self.total = 0
        self.lock = threading.Lock()

    def add(self, mono):
        with self.lock:
            size = len(self.buffer)
            self.total += len(mono)
            mono = mono[-size:]  # only the newest fit
            at = (self.total - len(mono)) % size
            first = min(len(mono), size - at)
            self.buffer[at: at + first] = mono[:first]
            self.buffer[: len(mono) - first] = mono[first:]

    def latest(self, length):
        """(the latest length samples, the stream index of the first), or (None, 0) when not that many came yet."""
        with self.lock:
            if self.total < length or length > len(self.buffer):
                return None, 0
            start = self.total - length
            return np.roll(self.buffer, -(self.total % len(self.buffer)))[-length:].copy(), start


class Tracker:
    """Works out what's playing and where, from what was heard; the main loop reads .playing as it goes. on_state
    hears LISTENING or FILTERING, on_problem what went wrong."""

    def __init__(self, heard, library, on_state, on_problem, recognize=songs.recognize, load=songs.load,
                 clock=time.monotonic, on_ready=None, on_step=None, on_until=None):
        self.heard, self.library, self.on_state = heard, library, on_state
        self.told = None  # the problem told last (None: none is)

        def tell(problem):
            self.told = problem
            on_problem(problem)
        self.on_problem = tell
        self.on_ready = on_ready or (lambda seconds: None)  # hears the seconds until Shazam may be asked again
        # hears what it's doing just now, in a few words and never a song's name (status.py)
        self.on_step = on_step or (lambda text: None)
        # hears a countdown for the step or the problem just told (status.STEP or PROBLEM, seconds)
        self.on_until = on_until or (lambda which, seconds: None)
        self.stopped = False  # its tab's filter has ended (the look under way may still finish)
        self.retry_wanted = False  # the app's retry button: handled at the next look (set from another thread)
        self.round = 0  # retries so far: each has the cancellers start afresh
        self.avoid = None  # (song key, video id) of a copy a retry gave up on: tried last, if no other lines up
        self.recognize, self.load, self.clock = recognize, load, clock
        self.playing = None
        self.misses = 0
        self.next_at = 0.0
        self.unusable = {}  # song key -> why it can't be taken out: not looked for again, told again
        self.limited = 0  # times in a row Shazam said there are too many requests
        self.shazam_after = 0.0  # Shazam refused: it's left alone until then (the rest goes on)
        self.refused = False  # its refusal is being told: taken back once Shazam may be asked again
        self.budget = Budget(clock)
        self.retry = None  # (song, tries left): a song named, to be tried again without asking Shazam
        self.ask_at = 0.0  # when Shazam is next asked while no song is taken out (the looks in between are local)
        # the next clip is a routine one, sent only when a request is left after it: Shazam's last answer was no song,
        # or a song that can't be taken out, or whose copies couldn't be looked for or had (tried enough)
        # (a new tab's or channel's first clip is one too, user's choice 2026-12-07: hopping through channels doesn't
        # spend the spare request each time, the first clip waits for Shazam's usual 20 s as any other)
        self.routine = True
        self.known_at = -math.inf  # when the songs heard before were last looked through (the look's start)
        self.known_took = 0.0  # how long that look took
        self.known_for = None  # the ask_at of the clip that look was for (None: for none yet)
        self.longer = False  # the next clip is LONGER_ASK_S (Shazam's last answer was no song), else ASK_S
        self.clip_at = 0.0  # when the next clip is thought to go out (its sound is heard the clip's length before)
        self.counting = False  # the countdown to that clip's start is shown (WAITING_STEP)
        self.mismatched = set()  # songs whose copies didn't line up once: a second time, they're given up on
        self.loaded = {}  # video id -> (sound, reduced), for a song that comes back
        self.asked_from = 0  # the stream sample the sound Shazam was last asked about began at
        # video id -> how far its copy runs from Shazam's (samples): a copy with a longer intro is ahead all along
        self.shifts = {}
        # how much faster the song runs in the stream than in its copy (the streamer's clocks, see follow.py): kept
        # across songs, learned from where the song is found (places: (stream sample, song sample) since it last moved)
        self.rate = 0.0
        self.places = []
        self.playing_since = 0.0
        # how far the tab's filter turned the sound down, each second ((clock, dB), from the tab); copies that hardly
        # turned anything down ((song key, video id)), not tried again
        self.removed = []
        self.removal_lock = threading.Lock()
        self.poor = set()
        self.lost_s = 0  # seconds running both ears' cancellers heard none of the song (removal)

    def step(self):
        """One look, when it's due; called over and over by run(). A retry asked for comes first."""
        if self.refused and self.clock() >= self.shazam_after:
            self.refused = False
            self.on_problem(None)  # its wait is over: the refusal isn't told any more, whatever comes next
        if self.retry_wanted:
            self.retry_wanted = False
            self._retry()
            return
        if self.counting and not self.playing and self.clock() >= self._clip_due() - self._clip_s():
            self._idle()  # the clip is being heard now
        if self.clock() < self.next_at:
            return
        if self.playing:
            self._check()
        else:
            self._listen()

    def run(self):
        _warm_up()
        while True:
            self.look()
            time.sleep(0.2)

    def look(self):
        """A step, with whatever goes wrong in it told rather than ending the filter."""
        try:
            self.step()
        except songs.RateLimited as problem:  # asking sooner would only keep it going
            wait = min(LIMITED_S * 2 ** self.limited, LIMITED_MAX_S)
            self.limited += 1
            self.shazam_after = self.clock() + wait  # only Shazam waits: following the song goes on
            self.refused = True
            self.on_problem(status.problem(problem.short, f"{problem}, asking again in {wait} s"))
            self.on_until(status.PROBLEM, wait)
            self._tell_ready()
            self._idle()
        except songs.Problem as problem:  # Shazam or YouTube couldn't be reached: the next look tries again
            if not self.playing:
                self.routine = True  # (and again, as long as it takes: those asks leave the spare request too)
            self.on_problem(status.problem(problem.short, str(problem)))
            self._idle()
        except Exception as error:  # never the stream's end, but always said
            self.on_problem(status.problem("Music filter error", "The music filter ran into an error: "
                                           f"{type(error).__name__}: {songs.reason(error)}"))
            self.next_at = self.clock() + LISTEN_S
            self._idle()

    def _idle(self):
        """The step while nothing else is being done: following the song; or listening, while the clip Shazam is
        asked about next is being heard, and before that counting down to it."""
        self.counting = False
        if self.playing:
            self.on_step(LOST_STEP if self.misses else REMOVING_STEP)
            return
        wait = self._clip_due() - self._clip_s() - self.clock()
        if wait >= 1:
            self.counting = True
            self.on_step(WAITING_STEP)
            self.on_until(status.STEP, wait)
        else:
            self.on_step(LISTENING_STEP)

    def _clip_due(self):
        """When the next clip goes out as far as can be told now: at its time, but not before Shazam may be asked
        again, nor, for a routine clip, before the budget has a request to spare for it after the tabs ahead of it
        in line (counted, not joined: it joins only when it's due)."""
        due = max(self.clip_at, self.shazam_after)
        if self.routine:
            due = max(due, self.clock() + self.budget.wait(2, self, peek=True))
        return due

    def _clip_s(self):
        """Seconds of the stream the next clip for Shazam holds."""
        return LONGER_ASK_S if self.longer else ASK_S

    def _clip(self):
        """(the next clip's sound, the stream index of its first sample), or (None, 0) with too little heard."""
        sound, start = self.heard.latest(self._clip_s() * RATE)
        return (sound, start) if sound is not None else self.heard.latest(ASK_S * RATE)

    def _check(self):
        """Is the song still where it's thought to be? Follows it when it moved; lets go when it's gone."""
        self.next_at = self.clock() + CHECK_S
        sound, start = self.heard.latest(FOLLOW_S * RATE)
        playing = self.playing
        expected = round(playing.at(start, self.rate))
        if sound is not None and expected >= playing.sound.shape[1]:
            self._set(None)  # the song is over: listen for the next one right away
            self._listen()
            return
        at = None
        if sound is not None:
            at, _ = align.still(sound, Mono(playing.sound), playing.reduced, expected)
        if at is None:
            self.misses += 1
            self.on_step(LOST_STEP)
            if self.misses >= LOST:
                self._set(None)
                return
            if sound is not None:  # the same song somewhere else (skipped, arranged differently)? Or another?
                self._ask_again(playing)
            return
        if self.misses:
            self.on_step(REMOVING_STEP)  # found again
        self.misses = 0
        if abs(at - expected) > WAVER:
            self.playing = playing.moved_to(at, start, self.rate)
            self.places = []
        else:
            self._follow_speed(start, at)
        if self._not_removed(playing):
            return
        if self.clock() >= self.shazam_after:
            self.on_problem(None)  # the song is where it should be: all is well (but Shazam's refusal still holds)

    def _follow_speed(self, start, at):
        """The song found at song sample at under stream sample start: how fast it runs against its copy (rate),
        from where it was found over the last checks (FIT_S at least apart)."""
        self.places = (self.places + [(start, at)])[-FIT_PLACES:]
        if len(self.places) < 3 or self.places[-1][0] - self.places[0][0] < FIT_S * RATE:
            return
        x = np.array([p[0] for p in self.places], np.float64)
        y = np.array([p[1] for p in self.places], np.float64)
        slope = np.polyfit(x - x[0], y - y[0], 1)[0]
        self.rate = float(min(max(slope - 1.0, -follow.MAX_RATE), follow.MAX_RATE))

    def removal(self, removed_db, clear=None, heard=None):
        """How far the tab's filter turned the stream's sound down the last second (dB), how many times it found the
        song in step with its copy then (None: not told), and the gain each ear's canceller heard the song at ([left,
        right], None: not told), from another thread."""
        with self.removal_lock:
            self.removed.append((self.clock(), float(removed_db), clear))
            self.removed = self.removed[-(POOR_S * 2):]
            lost = heard is not None and all(g < QUIET_VOLUME for g in heard)
            self.lost_s = self.lost_s + 1 if lost else 0

    def _not_removed(self, playing):
        """The song plays where its copy says, but the tab's filter has hardly turned anything down for POOR_S and
        never once found the song in step with the copy: that copy isn't the version playing (or mastered too
        differently). (A song quiet under talking or a game comes out little of the whole sound, but is found in
        step: its copy stays.) Said, and the song's other copies tried; none left: said for good, as for a song with
        only other versions. Whether it was so."""
        now = self.clock()
        with self.removal_lock:
            recent = [(db, clear) for at, db, clear in self.removed if now - at <= POOR_S]
            lost = self.lost_s >= LOST_S
        if not lost and (now - self.playing_since < POOR_S + CHECK_S or len(recent) < POOR_S - 3
                         or max(db for db, _ in recent) >= POOR_DB or any(clear != 0 for _, clear in recent)):
            return False
        self.poor.add((playing.song.key, playing.video_id))
        with self.removal_lock:
            self.removed = []
            self.lost_s = 0
        log_poor = (f"YouTube's copy of {playing.song} lost the song (none of it heard for {LOST_S} s)" if lost
                    else f"YouTube's copy of {playing.song} doesn't match the version playing")
        self._set(None, wait=0)
        self.on_problem(status.problem("Song not removed", f"{log_poor}, trying another"))
        self.retry = (playing.song, RETRIES)  # (the other copies, without asking Shazam)
        self.next_at = self.clock()
        return True

    def retry_soon(self):
        """The app's retry button (from the status server's thread): at the next look, forget the song and ask
        Shazam afresh."""
        self.retry_wanted = True

    def _retry(self):
        """Start it all over (the filter didn't take the song out): ask Shazam afresh (never the songs heard before,
        which may be what went wrong), try the song's other copies before the one that was in use (it lined up but
        didn't take the song out: another version, or mastered differently), read the copy again, and have the
        cancellers start from nothing, what they learned of the stream's EQ and delay too. Within Shazam's budget,
        shared with everything else the filter asks: out of it, says how long until it's back and leaves the song
        be."""
        wait = self._shazam_wait()
        if wait > 0:
            self.on_problem(status.problem("Shazam busy", f"Shazam can be asked again in {math.ceil(wait)} s"))
            self.on_until(status.PROBLEM, wait)
            self._tell_ready()
            return
        # (with too little heard yet, as right at the start, nothing is sent now: no request taken for it)
        taken = self.heard.latest(ASK_S * RATE)[0] is not None
        if taken and not self._take():  # (another tab took it this instant)
            self.on_problem(status.problem("Shazam busy", "Shazam can be asked again in a moment"))
            self._tell_ready()
            return
        playing = self.playing
        self.avoid = (playing.song.key, playing.video_id) if playing and playing.video_id else None
        self.round += 1
        self.longer = False  # (a round of its own)
        self.loaded = {}
        self.unusable.clear()
        self.mismatched.clear()
        self.shifts.clear()
        self.poor.clear()
        self.on_step("Restarting")
        self._set(None, wait=0)
        self._listen(fresh=True, taken=taken)

    def _copies(self, song):
        """The song's YouTube copies to try, the one a retry gave up on last; never one that didn't take it out."""
        avoided = self.avoid[1] if self.avoid and self.avoid[0] == song.key else None
        later = []
        try:
            for video_id in self.library.candidates(song):
                if (song.key, video_id) in self.poor:
                    continue
                if video_id == avoided:
                    later.append(video_id)
                else:
                    yield video_id
        except songs.Problem:
            if not later:
                raise
        yield from later

    def _take(self, need=1, who=None):
        """A request to Shazam is going out, if there is one (need of them, and its turn, for a routine clip):
        taken from the budget, and the app told when the next may. Whether there was."""
        return self._taken(self.budget.take(need, who))

    def _taken(self, took):
        if took:
            self._tell_ready()
        return took

    def _tell_ready(self):
        self.on_ready(math.ceil(self._shazam_wait()))

    def _shazam_wait(self, need=1, who=None):
        """Seconds until Shazam may be asked: its own refusal, or the budget (with need requests in it; who: this
        tracker, for a routine clip that's due, which waits for its turn among the tabs)."""
        refused = self.shazam_after - self.clock()
        if refused > 0 or self.stopped:
            who = None  # (not in line meanwhile: the others needn't wait for it)
            self.budget.leave(self)
        return max(self.budget.wait(need, who), refused, 0.0)

    def _ask_again(self, playing):
        """While the song can't be found where it should be: look for it all over its copy first (the streamer
        skipped ahead, or plays a version arranged differently), and follow it there; only when it isn't anywhere in
        it, ask Shazam (a couple of times at most) and switch at once if it hears another song."""
        # only what was heard since it went missing: a longer stretch would still hold the song where it was
        heard, start = self.heard.latest(min(MATCH_S, FOLLOW_S * self.misses) * RATE)
        # (of places that sound alike, the one nearest where it was: a shout over a loop isn't a jump to its copy)
        at, _ = (align.find(heard, Mono(playing.sound), playing.reduced, expected=start + playing.offset)
                 if heard is not None else (None, 0))
        if at is not None:
            self.misses = 0
            self.playing = playing.moved_to(at, start, self.rate)
            self.places = []
            self.on_step(REMOVING_STEP)
            return
        if self.misses not in SHAZAM_ON_MISSES or self._shazam_wait():
            return  # (out of budget: the song is held on to meanwhile, and Shazam asked at a later miss)
        if not self._take():
            return  # (another tab took it this instant)
        sound, self.asked_from = self.heard.latest(ASK_S * RATE)
        self.on_step(ASKING_STEP)
        song = self.recognize(sound)
        self.limited = 0
        if song and song != playing.song:
            self._set(None, wait=0)  # (Shazam just named the next one)
            self._listen(song)
        else:
            self.on_step(LOST_STEP)  # the same song, or none: still looked for in its copy

    def _next_look(self, after, wait, lead):
        """When to look next, with Shazam asked wait s after `after`: every KNOWN_S the songs heard before are looked
        for, the last of those looks lead s before the clip."""
        rest = (wait - lead) % KNOWN_S
        at = after + (rest if rest > 0.5 else rest + KNOWN_S)
        # (never sooner after the last look than KNOWN_S, but for the clip's own)
        return min(max(at, self.known_at + KNOWN_S), max(after + wait - lead, after))

    def _listen(self, song=None, fresh=False, taken=False):
        """Ask Shazam (unless it just named the song); for a song it knows, find a copy that lines up with the
        stream. fresh: straight to Shazam, never a song tried before or heard before (a retry; taken: its request
        is taken from the budget already)."""
        sound, sound_from = self.heard.latest(ASK_S * RATE)
        if sound is None:  # not enough heard yet: looked at again the moment there is
            self.next_at = self.clip_at = self.clock() + max(0.0, ASK_S * RATE - self.heard.total) / RATE
            self._idle()
            return
        now = self.clock()
        self.next_at = now + KNOWN_S
        if not song and self.retry and self.retry[1] and not fresh:  # named before and not done with: tried again,
            song, left = self.retry  # no request ((song, 0): tried enough, Shazam is asked first)
            self.retry = (song, left - 1)
        # (not looked through again for the clip the last look was for, which only waits for its time or for Shazam's
        # budget: the look takes seconds, in which the clip would wait on, a look later each time)
        looked = self.known_for is not None and self.known_for == self.ask_at and now - self.known_at < KNOWN_S
        if not song and not fresh and not looked:
            song = self._known()  # a song heard before: told without asking Shazam
            self.known_at, self.known_took, self.known_for = now, self.clock() - now, None
        if not song:
            after = self.clock()  # (the look may have taken a while)
            lead = min(KNOWN_LEAD * self.known_took, KNOWN_S / 2)
            need, due_in = 2 if self.routine else 1, self.ask_at - after
            who = self if self.routine and due_in <= 0 else None  # a routine clip that's due: in turn among the tabs
            wait = 0.0 if taken else max(self._shazam_wait(need, who), due_in)
            if not wait and not taken and not self._take(need, who):
                wait = 1.0  # (another tab took it this instant)
            if wait > 0:
                self.clip_at = after + wait
                if not looked and not fresh and due_in <= lead:
                    self.known_for = self.ask_at  # this look was the clip's: it goes out as soon as it may
                if self.known_for == self.ask_at:  # (or, kept waiting, after a look again in KNOWN_S)
                    self.next_at = min(now + KNOWN_S, after + wait)
                else:  # meanwhile still looked for among the songs heard before
                    self.next_at = self._next_look(after, wait, lead)
                self._idle()
                return
            self.ask_at = after + listen_wait()
            self.next_at = self._next_look(after, listen_wait(), lead)
            if after - self.known_at < KNOWN_S:  # (a clip that waited went out without a look: the next isn't put off)
                self.next_at = min(self.next_at, self.known_at + KNOWN_S)
            sound, sound_from = self._clip()  # the latest: the look may have taken a while
            self.asked_from = sound_from
            self.clip_at = self.ask_at  # (also when Shazam can't be reached: asked again then)
            self.counting = False
            self.on_step(ASKING_STEP)
            song = self.recognize(sound)
            self.limited = 0  # Shazam answered
            self.routine = self.longer = not song
            if self.retry and not self.retry[1] and song != self.retry[0]:
                self.retry = None  # the song that was tried enough isn't what plays now: afresh, should it come back
        if not song:
            self._idle()  # listening for the next try
            self.on_problem(None)  # Shazam answered: whatever failed before works again
            return  # nothing Shazam knows playing: talking, or a song it hasn't got
        self.budget.leave(self)  # (no clip waits for its turn while a song is seen to: that may take a while)
        if song.key in self.unusable:
            self.on_problem(self.unusable[song.key])
            self.ask_at = self.clip_at = self.clock() + UNUSABLE_S  # still that song: Shazam needn't be asked again so soon
            self.routine = True  # (asked on and on while it plays: those asks leave the spare request too)
            self._idle()
            return
        compared, failed, too_long = False, None, None
        if self.told and not self.refused:
            self.on_problem(None)  # what was told of another song, or of the try before, is over (Shazam's refusal isn't)
        self.on_step("Finding a copy")
        for video_id in self._copies(song):
            try:
                sound, reduced = self._copy(video_id)
            except songs.TooLong as problem:
                too_long = problem  # this copy never does (it costs one look at its length if it comes up again); another might
                continue
            except songs.Problem as problem:
                failed = problem  # this copy can't be had; another might
                continue
            compared = True
            self.on_step("Lining up")
            heard, start = self.heard.latest(MATCH_S * RATE)
            if heard is None:
                heard, start = self.heard.latest(ASK_S * RATE)
            said = None  # where Shazam's place in the song puts this stretch (by Shazam's copy)
            if song.offset is not None:
                said = round(song.offset * RATE) + start - self.asked_from
            expected = None if said is None else said + self.shifts.get(video_id, 0)
            at, _ = align.find(heard, Mono(sound), reduced, expected=expected)
            if at is not None:
                if said is not None:
                    self.shifts[video_id] = at - said
                self.library.remember(song, video_id)
                self.avoid = None
                # a retry pressed while this copy was being had asked for what's done now: acted on, it would throw
                # the copy away and fetch another
                self.retry_wanted = False
                self._set(Playing(song, sound, reduced, at - start, video_id, self.round, self.rate, start))
                return
        if compared and song.key not in self.mismatched:  # once could be talking over it: tried again
            self.mismatched.add(song.key)
            self.on_problem(status.problem("No match yet", f"YouTube's copy of {song} doesn't line up with the "
                                           "stream yet, trying again"))
            self._try_again(song)
            return
        if compared:
            self.unusable[song.key] = status.problem("Only other versions",
                                                     f"YouTube has only other versions of {song} than the one playing")
        elif failed:  # not held against the song: it may download next time
            self.on_problem(status.problem(failed.short, f"Couldn't get {song} from YouTube: {failed}"))
            self._try_again(song)
            return
        elif too_long:
            self.unusable[song.key] = status.problem(
                too_long.short, f"YouTube has {song} only in videos longer than {songs.MAX_S // 60} min: {too_long}")
        elif any(key == song.key for key, _ in self.poor):  # (every copy it has was tried, none took it out)
            self.unusable[song.key] = status.problem(
                "Song not removed", f"YouTube's copies of {song} don't match the version playing")
        else:
            self.unusable[song.key] = status.problem("Not on YouTube", f"{song} isn't on YouTube Music or YouTube")
        self.on_problem(self.unusable[song.key])
        self.ask_at = self.clip_at = self.clock() + UNUSABLE_S
        self.routine = True
        self._idle()

    def _known(self):
        """The song playing, if it's one heard before (by the prints of the copies kept), else None. Looked for in
        the same ASK_S seconds Shazam would hear (MATCH_S once there are that many), so a song heard before never
        costs a request for lack of sound: on 5 s of a stand-in stream (an EQ, a voice over it), the right song
        scored 18 to 36, other songs 12 at most, against KNOWN_SURE (2026-11-20, 16 stored songs among 60)."""
        heard, _ = self.heard.latest(MATCH_S * RATE)
        if heard is None:
            heard, _ = self.heard.latest(ASK_S * RATE)
        before = self.library.heard_before()[:KNOWN_MAX]
        if heard is None or not before:
            return None
        self.on_step("Checking known songs")
        prints = []
        for _, _, path in before:
            try:
                prints.append(np.load(path, mmap_mode="r"))
            except (OSError, ValueError):
                prints.append(np.zeros(0, np.float16))  # a broken print: passed over, made again with its copy
        found, _ = align.known(heard, prints)
        song = before[found][0] if found is not None else None
        return None if songs.is_sound_effect(song) else song  # (one kept before sound effects were passed over)

    def _try_again(self, song):
        """Have the next look (soon) try this song again, without asking Shazam. Tried enough that way (RETRIES
        times since Shazam first named it, and it wasn't taken out since): it's Shazam that is asked next, at its
        usual time, as a routine clip, and the song tried once more if it names it again; so another song starting
        meanwhile is noticed."""
        if not (self.retry and self.retry[0] == song):
            self.retry = (song, RETRIES)
        if not self.retry[1]:
            self.routine = True
            self.next_at = min(self.next_at, max(self.ask_at, self.clock()))  # (a look when Shazam's time comes)
            self._idle()
            return
        self.on_step("Retrying")
        self.on_until(status.STEP, LISTEN_S)
        self.next_at = self.clock() + LISTEN_S

    def _copy(self, video_id):
        """(16-bit stereo sound, its reduction for lining up) of a YouTube song; Problem when it can't be had."""
        if video_id not in self.loaded:
            stored = getattr(self.library, "path", None)
            if not (stored and stored(video_id)):
                self.on_step("Downloading")
            path = self.library.fetch(video_id)
            self.on_step("Decoding")
            try:
                sound = self.load(path)
            except songs.Problem:
                try:
                    path.unlink()  # a broken download: fetched afresh next time
                except OSError:
                    pass  # still told (the Problem goes on); it's tried again as it is
                raise
            reduced = align.reduce(Mono(sound)[:])
            self.loaded = {video_id: (sound, reduced)}  # one kept: memory
            self.library.keep_print(video_id, align.thin(reduced))
        return self.loaded[video_id]

    def _set(self, playing, wait=NEXT_SONG_WAIT_S):
        """The song being taken out now, or None; with None, Shazam is asked what's next after wait s."""
        had = self.playing is not None
        self.playing, self.misses, self.retry, self.routine, self.known_for = playing, 0, None, False, None
        self.longer = False  # (a song found or over: the next listening starts a round)
        self.playing_since, self.places = self.clock(), []
        with self.removal_lock:
            self.lost_s = 0  # (counted afresh for this copy)
        self.budget.leave(self)
        # a song just over: the next one is asked about after a moment (none before: at once)
        self.ask_at = self.clock() + wait if had and not playing else 0.0
        self.clip_at = self.ask_at
        self.next_at = self.clock() + (CHECK_S if playing else 0)
        self.on_state(status.FILTERING if playing else status.LISTENING)
        self._idle()


_WARM_UP = threading.Lock()  # tabs starting together would otherwise import the same modules at once (a deadlock)


def _warm_up():
    """Load what recognizing and fetching use before the first song comes, not while it plays (seconds of it)."""
    try:
        with _WARM_UP:
            import shazamio  # noqa: F401
            import yt_dlp  # noqa: F401
    except ImportError as error:
        raise songs.Problem(f"The music filter is missing a part, set it up again: {songs.reason(error)}",
                            "Setup incomplete") from error


# One ear's canceller can lock itself out: a wrong EQ learned (on a copy that didn't match) makes the song seem too
# quiet there, and a song too quiet isn't learned from, so it stays wrong, song after song. Such an ear (taking out
# less than EAR_STUCK_DB a second while the other takes out EAR_WORKS_DB or more, EAR_STUCK_S seconds running) gets a
# fresh start (reset: what it learned goes, the sound flowing through it stays), and learns the stream's EQ again in a
# few seconds. Only a canceller locked out that way: its volume under QUIET_VOLUME (one ear's talk over the song, a mic
# in one ear, keeps a working canceller's volume up, and it keeps what it learned). (Twin: the tab's
# filter-worklet.js.)
REMOVAL_SLICES = round(RATE / HOP)  # slices per second's check
EAR_STUCK_DB = 2.0
EAR_WORKS_DB = 6.0
EAR_STUCK_S = 5


class Filter:
    """The stream's sound in, the same with the song taken out; DELAY samples behind (push() says which samples)."""

    def __init__(self, heard, tracker, on_problem):  # on_problem(text, lasting=...)
        self.heard, self.tracker, self.on_problem = heard, tracker, on_problem
        self.cancellers = [Canceller(RATE), Canceller(RATE)]
        self.pending = np.zeros((2, 0), np.float32)
        self.fed = 0  # stream samples handed to the cancellers so far
        self.playing = None  # the Playing the cancellers follow, to start over when it changes
        self.follower = follow.Follower()  # where in the song the stream is, to a fraction of a sample, and its speed
        self.broken = False
        self.held = np.zeros((2, DELAY), np.float32)  # once broken: the sound held back as long as the filter did
        self.ear_in, self.ear_out, self.ear_slices = [0.0, 0.0], [0.0, 0.0], 0  # this second's sound in and out
        self.stuck = [0, 0]  # seconds running each ear took nothing out while the other did

    def push(self, sound):
        """Stereo float samples (2, n) in; [(stream index of the first sample, samples (2, HOP))] out."""
        self.heard.add(sound.mean(0))
        self.pending = np.concatenate([self.pending, sound], axis=1)
        out = []
        while self.pending.shape[1] >= HOP:
            block, self.pending = self.pending[:, :HOP], self.pending[:, HOP:]
            if not self.broken:
                song = self._song(self.fed)
                try:
                    result = np.stack([c.process(block[ch], None if song is None else song[ch])
                                       for ch, c in enumerate(self.cancellers)])
                    if song is not None:
                        self.follower.measure([c.parts[:3] for c in self.cancellers])
                        self._ears(block, result)
                    else:
                        self.ear_in, self.ear_out, self.ear_slices, self.stuck = [0.0, 0.0], [0.0, 0.0], 0, [0, 0]
                except Exception as error:  # the filter must never stop the sound: from now on it goes through
                    self.broken = True
                    self.on_problem(status.problem("Filter broke", "The music filter broke, the sound plays "
                                                   f"unfiltered: {type(error).__name__}: {songs.reason(error)}"),
                                    lasting=True)
            if self.broken:  # still DELAY behind, so it stays in step with the picture
                joined = np.concatenate([self.held, block], axis=1)
                result, self.held = joined[:, :HOP], joined[:, HOP:]
            out.append((self.fed - DELAY, result))
            self.fed += HOP
        return out

    def _ears(self, block, result):
        """A slice taken out: each ear's sound in and out, and once a second the check for a stuck ear."""
        for ch in range(2):
            x, y = block[ch].astype(np.float64), result[ch].astype(np.float64)
            self.ear_in[ch] += float(np.dot(x, x))
            self.ear_out[ch] += float(np.dot(y, y))
        self.ear_slices += 1
        if self.ear_slices < REMOVAL_SLICES:
            return
        ears = [10 * math.log10(self.ear_in[ch] / max(self.ear_out[ch], 1e-12)) if self.ear_in[ch] > 1e-9 else None
                for ch in range(2)]
        self.check_ears(ears)
        self.ear_in, self.ear_out, self.ear_slices = [0.0, 0.0], [0.0, 0.0], 0

    def check_ears(self, ears):
        """A second's dB taken out of each ear (None: nothing heard there): the ears whose canceller was stuck and was
        made afresh just now."""
        for ch in range(2):
            other = ears[1 - ch]
            stuck = (ears[ch] is not None and other is not None and ears[ch] < EAR_STUCK_DB and other >= EAR_WORKS_DB
                     and self.cancellers[ch].volume < QUIET_VOLUME)
            self.stuck[ch] = self.stuck[ch] + 1 if stuck else 0
        fresh = []
        for ch in range(2):
            if self.stuck[ch] >= EAR_STUCK_S:
                self.cancellers[ch].reset()  # (not a new one: its sound buffers would start empty, a gap)
                self.stuck[ch] = 0
                fresh.append(ch)
        return fresh

    def _song(self, start):
        playing = self.tracker.playing
        if playing is not self.playing:
            place = playing.at(start) if playing else None
            if playing and self.playing and playing.round != self.playing.round:
                # a retry: from nothing, what they learned of the stream's EQ, delay and speed too (it may be what
                # failed)
                for c in self.cancellers:
                    c.reset()  # (not new ones: their sound buffers would start empty, a gap in the sound)
                self.follower = follow.Follower()
                self.stuck = [0, 0]
            elif (playing is None or self.playing is None or playing.song != self.playing.song
                  or abs(place - self.follower.pos) > JUMP):
                for c in self.cancellers:
                    c.restart()  # the streamer's EQ, delay and speed they learned stay
            if playing:
                self.follower.place(place, playing.rate)
            self.playing = playing
        if not playing:
            return None
        if self.follower.pos + HOP * 2 <= 0 or self.follower.pos >= playing.sound.shape[1]:
            self.follower.pos += HOP  # (before it starts, or over: nothing to take out, but its place goes on)
            return None
        return self.follower.slice(playing.sound)
