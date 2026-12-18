"""Reports the user makes from Mor's hub when the ad blocker or the music filter fails: how things stood at that
moment, saved on this computer (the reports folder in Mor's local folder, paths.local()), one folder each, for the
user to look at or send along.
Nothing here is sent anywhere. Only the latest KEEP stay.

A report folder holds report.json (how the extension, the page and the helper stood), log.txt (what led up to it)
and, for the music filter, stream.wav (the last minute of the stream's sound as the filter took it in).
"""
import json
import shutil
import time

from mor_helper import paths
from mor_helper.musicfilter import songs

KEEP = 20  # report folders kept, the latest (a music filter's is about 6 MB)
LOG_TAIL_BYTES = 400_000  # of the helper's own log, the end of it


def folder():
    return paths.local() / "reports"


def tail(path, size=LOG_TAIL_BYTES):
    """The last `size` bytes of a text file, from a whole line on ("" when there is none)."""
    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            end = f.tell()
            f.seek(max(0, end - size))
            data = f.read()
    except OSError:
        return ""
    text = data.decode("utf-8", "replace")
    if end > size and "\n" in text:
        text = text.split("\n", 1)[1]
    return text


def write(kind, state, lines, sound=None, rate=songs.RATE, where=None, now=None, limit=KEEP):
    """Saves one report; returns its folder. kind: "ads" or "music". OSError when it can't be saved."""
    where = where or folder()
    where.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime(now))
    name = f"{stamp} {kind}"
    path, n = where / name, 1
    while path.exists():
        n += 1
        path = where / f"{name} {n}"
    path.mkdir()
    try:
        # (text cut in the middle of a character, as JavaScript can, is written escaped rather than refused)
        (path / "report.json").write_text(json.dumps(state, indent=1, ensure_ascii=False, default=str), "utf-8",
                                          errors="backslashreplace")
        (path / "log.txt").write_text("\n".join(str(line) for line in lines) + "\n", "utf-8",
                                      errors="backslashreplace")
        if sound is not None and len(sound):
            (path / "stream.wav").write_bytes(songs.wav_bytes(sound, rate))
    except BaseException:
        shutil.rmtree(path, ignore_errors=True)  # (no half a report left behind)
        raise
    # (the oldest go; one taken away meanwhile, say in Explorer, is simply skipped)
    olds = []
    try:
        for p in where.iterdir():
            try:
                if p.is_dir():
                    olds.append((p.stat().st_mtime, p.name, p))
            except OSError:
                pass
    except OSError:
        return path
    for *_, old in sorted(olds)[:-limit]:
        shutil.rmtree(old, ignore_errors=True)
    return path
