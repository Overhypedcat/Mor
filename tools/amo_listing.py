"""Fills Mor's page on the add-on store (addons.mozilla.org) from store/: the texts in store/listing.md, the
screenshots and (only when asked) the icon, through AMO's API with the API keys in .amo-keys (git-ignored). Run with
the helper's Python, which has `requests`:

    helper\\.venv\\Scripts\\python tools\\amo_listing.py --dry-run   says what it would send, sends nothing
    helper\\.venv\\Scripts\\python tools\\amo_listing.py --texts     the summary and the description
    helper\\.venv\\Scripts\\python tools\\amo_listing.py --images    the screenshots
    helper\\.venv\\Scripts\\python tools\\amo_listing.py --icon      the icon

AMO's limits on listing edits escalate (a burst of retries once cost a day without API access), so this sends each
request once, a few seconds apart, and never tries again: the first refusal for too many requests stops the whole
run and says how long AMO asks to wait. A run is a handful of requests: one for the texts, one to list the old
screenshots, two per new screenshot (the picture, then its caption), one per old one taken down. New screenshots go up before the old ones come
down, so a refused upload never leaves the page without any.
"""
import base64
import hashlib
import hmac
import json
import re
import sys
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STORE = ROOT / "store"
API = "https://addons.mozilla.org/api/v5/addons/addon/mor@overhypedcat"
LOCALE = "en-US"
GAP_S = 4  # between two requests


class Stop(Exception):
    """AMO said too many requests: nothing more is sent."""


def token():
    """A JWT for AMO's API, good for a minute."""
    key, secret = [line.strip() for line in (ROOT / ".amo-keys").read_text().splitlines() if line.strip()][:2]
    enc = lambda data: base64.urlsafe_b64encode(data).rstrip(b"=")
    now = int(time.time())
    head = enc(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
    body = enc(json.dumps({"iss": key, "jti": str(uuid.uuid4()), "iat": now, "exp": now + 60}).encode())
    sig = enc(hmac.new(secret.encode(), head + b"." + body, hashlib.sha256).digest())
    return {"Authorization": "JWT " + (head + b"." + body + b"." + sig).decode()}


def sections(text):
    """listing.md's sections: heading -> its text."""
    found = {}
    for part in re.split(r"^## ", text, flags=re.M)[1:]:
        title, _, rest = part.partition("\n")
        found[title.strip()] = rest.strip()
    return found


def unwrap(text):
    """listing.md's text as the store shows it: each paragraph, heading and list item on one line (the store keeps
    every line break, so lines wrapped for an editor would break mid-sentence there)."""
    out = []
    for line in text.splitlines():
        s = line.strip()
        new = (not out or not s or not out[-1] or s.startswith("- ") or s.startswith("**")
               or (out[-1].startswith("**") and out[-1].endswith("**")))  # (after a heading of its own)
        if new:
            out.append(s)
        else:
            out[-1] += " " + s
    return "\n".join(out)


def texts():
    s = sections((STORE / "listing.md").read_text(encoding="utf-8"))
    summary = " ".join(s["Summary (250 characters at most)"].split())
    if len(summary) > 250:
        raise SystemExit(f"the summary is {len(summary)} characters, 250 at most")
    return {"summary": {LOCALE: summary}, "description": {LOCALE: unwrap(s["Description"])}}


def captions():
    s = sections((STORE / "listing.md").read_text(encoding="utf-8"))["Screenshots (with captions)"]
    found = sorted(re.findall(r"`([^`]+\.png)`:\s*(.+?)(?=\s+\d+\.\s+`|\n|$)", s))  # (one caption each, to the next)
    for name, _ in found:
        if not (STORE / name).is_file():
            raise SystemExit(f"store/{name} is named in listing.md but isn't there")
    return found


def send(what, method, url, **kwargs):
    """One request, once. -> the response when AMO took it, None when it refused it (said); Stop on a rate limit."""
    import requests
    response = requests.request(method, url, headers=token(), timeout=120, **kwargs)
    time.sleep(GAP_S)
    if response.status_code == 429:
        wait = re.search(r"(\d+) seconds", response.text)
        raise Stop(f"{what}: AMO says too many requests"
                   + (f", wait {int(wait.group(1)) // 60 + 1} minutes" if wait else "") + ". Nothing more was sent.")
    if not response.ok:
        print(f"{what}: refused ({response.status_code}) {response.text[:400]}")
        return None
    print(f"{what}: done")
    return response


def put_texts(dry):
    fields = texts()
    if dry:
        print(f"would send the texts: summary ({len(fields['summary'][LOCALE])} characters), "
              f"description ({len(fields['description'][LOCALE])} characters)")
        return
    send("texts", "PATCH", API + "/", json=fields)


def put_images(dry):
    shots = captions()
    if dry:
        for name, caption in shots:
            print(f"would upload {name}: {caption.strip()}")
        print("would then take down the screenshots there now")
        return
    listed = send("listing the screenshots there now", "GET", API + "/")
    if listed is None:
        return
    old = [p["id"] for p in listed.json().get("previews", [])]
    for i, (name, caption) in enumerate(shots):
        # (the picture goes up as a file, its caption after it as JSON: AMO takes a caption only as an object)
        made = send(f"screenshot {name}", "POST", API + "/previews/",
                    files={"image": (name, (STORE / name).read_bytes(), "image/png")},
                    data={"position": str(len(old) + i)})
        if made is None or send(f"caption of {name}", "PATCH", f"{API}/previews/{made.json()['id']}/",
                                json={"caption": {LOCALE: caption.strip()}}) is None:
            print("The old screenshots stay; the new ones that went up are there beside them.")
            return
    for preview in old:
        send(f"taking down old screenshot {preview}", "DELETE", f"{API}/previews/{preview}/")


def put_icon(dry):
    if dry:
        print("would upload store/icon-128.png")
        return
    send("icon", "PATCH", API + "/", files={"icon": ("icon-128.png", (STORE / "icon-128.png").read_bytes(), "image/png")})


if __name__ == "__main__":
    dry = "--dry-run" in sys.argv
    asked = [a for a in ("--texts", "--images", "--icon") if a in sys.argv] or (["--texts", "--images"] if dry else [])
    if not asked:
        raise SystemExit(__doc__)
    try:
        if "--texts" in asked:
            put_texts(dry)
        if "--images" in asked:
            put_images(dry)
        if "--icon" in asked:
            put_icon(dry)
    except Stop as stop:
        raise SystemExit(str(stop))
