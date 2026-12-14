"""The 1440p unlock's ask: Twitch's playlist for a channel, asked for through the VPN tunnel, logged in, with HEVC
allowed, through streamlink's Twitch plugin: the extension hands it to the tab's
player in place of the one Twitch gave Firefox, and sends that tab's video through the same tunnel.

The servers are tried one after another, in case a free one is busy; a rejected login stops at the first, since no
other server would take it either. Servers the extension found too slow for the stream lately (the video kept running
out through them) are left out.
"""
from mor_helper import netcompat  # noqa: F401  (before streamlink: see netcompat)
from streamlink import Streamlink
from streamlink.options import Options

from mor_helper import vpn
from mor_helper.musicfilter.status import problem as told

USHER = ("https://usher.ttvnw.net/api/v2/channel/hls/", "https://usher.ttvnw.net/api/channel/hls/")
NOT_QUALITIES = {"worst", "best", "audio_only"}


def is_quality(name):
    """Whether a stream name is a quality; Twitch's vertical copies (…_portrait) aren't."""
    return name not in NOT_QUALITIES and not name.endswith("_portrait")


def fetch(channel, proxy, token, session_factory=Streamlink, as_page=False):
    """(multivariant playlist text, qualities, error) for a live channel through the proxy; text None on failure.
    as_page: the token asked as the page's own is while Mor's ad blocker is on (content/token-type.js): Twitch's
    embed player on the web platform, no device id (streamlink sends none), which Twitch gives fewer pre-rolls; the
    stream the player plays is this token's (streamlink's own default is embed on platform "site")."""
    session = session_factory({"http-proxy": proxy})
    seen = {}

    def keep_master(response, *args, **kwargs):
        if response.url.startswith(USHER) and response.ok:
            seen["master"] = response.text

    session.http.hooks["response"].append(keep_master)
    settings = {"api-header": [("Authorization", f"OAuth {token}")],
                "supported-codecs": vpn.CODECS.split(","), "low-latency": True}
    if as_page:
        settings["access-token-param"] = [("playerType", "embed"), ("platform", "web")]
    options = Options(settings)
    try:
        streams = session.streams(f"https://twitch.tv/{channel}", options=options)
    except Exception as error:  # streamlink's PluginError and the connection's own
        return None, [], str(error) or type(error).__name__
    qualities = [name for name in streams if is_quality(name)]
    if not qualities or "master" not in seen:
        return None, [], f"{channel} isn't live through the VPN"
    return seen["master"], qualities, None


def probe(channel, token, tunnel, servers=None, fetcher=fetch, in_use=False, as_page=False, avoid=()):
    """Ask through each server until one answers: {master, qualities, error, port, server}. The tunnel stays up on
    the server that answered (the tab's video goes through it); when none did it's stopped. in_use: another tab's
    video goes through the tunnel now: only its server is asked, and it stays up whatever the answer. avoid: the
    names of servers found too slow lately, not asked (unless in_use keeps the one up)."""
    servers = vpn.configs() if servers is None else servers
    if not vpn.wireproxy_path():
        return _failed(told("Tunnel missing", "The tunnel program is missing, run Mor's installer again"))
    if not servers:
        return _failed(told("No VPN servers", "No VPN servers yet"))
    error = None
    keep = in_use and tunnel.running()
    if keep:
        ordered = [tunnel.conf]
    else:
        slow = set(avoid or ())
        ordered = [conf for conf in servers if conf.stem not in slow]
        if not ordered:
            tunnel.stop()
            return _failed(told("VPN too slow", "Every VPN server was too slow for 1440p a moment ago (the video kept "
                                "running out), so Twitch's own qualities play for now"))
        ordered.sort(key=lambda conf: conf != tunnel.conf)  # the one up already first: no restart
    for conf in ordered:
        if not (tunnel.running() and tunnel.conf == conf) and not tunnel.start(conf):
            error = error or f"Couldn't connect to {conf.stem}"
            continue
        master, qualities, problem = fetcher(channel, tunnel.proxy, token, as_page=as_page)
        if master:
            return {"master": master, "qualities": qualities, "error": None, "port": tunnel.port,
                    "server": conf.stem}
        error = problem
        if problem and "authorization" in problem.lower():
            break  # the token, not the server: no point trying the others
    if not keep:
        tunnel.stop()
    if error and "authorization" in error.lower():
        return _failed(told("Login rejected", "Twitch rejected the login, log in to Twitch in Firefox again"))
    if error and error.startswith("Couldn't connect"):
        return _failed(told("VPN connect failed", error))
    if error and error.endswith("isn't live through the VPN"):
        return _failed(told("Not live via VPN", error))
    return _failed(told("No server answered", error or "No VPN server answered"))


def _failed(error):
    return {"master": None, "qualities": [], "error": error, "port": None, "server": None}
