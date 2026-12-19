// Mor's background: the hub's state, the connection to the helper, the music filter's messages between each Twitch
// tab and the helper, the 1440p unlock (the playlist swap and the tab's video through the VPN tunnel), and the ad
// blocker's place in each tab's playlist requests (background/adblock.js does the work).
//
// The helper only runs while something needs it: a tab with the music filter on, a stream through the tunnel, an
// unlock being asked, or the hub open. Then it's let go, and Firefox ends it.
"use strict";

const HELPER = "mor_helper";
const IDLE_MS = 30000; // nothing needed the helper this long: it's let go
const TUNNEL_KEPT_MS = 60000; // the tunnel stays up this long after the last tab using it left (the next channel's
// stream finds it up: no new connection to wait for)
const NOTHING_LOCKED_MS = 5 * 60000; // a channel the VPN offered nothing more on isn't asked again for this long
const UNLOCK_FAILED_MS = 60000; // ...nor one whose ask failed (the stream starts at once meanwhile)
const UNLOCK_WAIT_MS = 45000; // the longest the VPN's answer is waited for (servers are tried in turn)
const UNLOCKED_KEPT_MS = 5 * 60000; // an unlocked list of qualities waits this long for the player started again on it
const SWITCH_ANSWER_MS = 3000; // the tab's answer to "start Twitch's player again on it", before the tab is reloaded
const SLOW_KEPT_MS = 10 * 60000; // a VPN server the stream kept running out of video through isn't used for this long
// (a free server's speed changes with how busy it is: measured 2026-12-14, one his stream froze on was fast an hour on)
const TUNNEL_HOSTS = ["*://*.ttvnw.net/*", "*://*.live-video.net/*"];
const TUNNEL_HOST = /(^|\.)(ttvnw|live-video)\.net$/;
const DIRECT_HOSTS = new Set(["usher.ttvnw.net"]); // the playlist Twitch gives Firefox is compared, never tunneled

// the music filter is on for every channel but those switched off (kept as a list of logins)
const settings = { filterOn: [], unlock: true, adblock: true }; // the music filter is off until switched on for a channel
const tabs = new Map(); // tabId -> {port, channel, hevc, sid, filter: {...}, audio, unlock: {...}}
const sids = new Map(); // music filter session -> tabId
const vpnTabs = new Map(); // tabId -> {channel, port (socks), server, extra}
const tunnelAsks = new Map(); // address -> how many of Mor's own asks for a tunneled tab's ad-free copies are on it
const unlockMemo = new Map(); // channel -> {until, unlock (what the tab is told)}: an answer that needs no new ask
let tunnelStopTimer = null;
let tunnelKeptUntil = 0;
const slowServers = new Map(); // server -> until when it isn't used (too slow for the stream: content/starve-watch.js)
let movingServer = false; // a move to another server is being asked (one at a time: every tab follows the one tunnel)
let movedAt = Number.NEGATIVE_INFINITY; // when the last move ended (its own gap in the video isn't the new server's)
const MOVE_SETTLE_MS = 30000; // starved reports this soon after a move are left out (the page's window: 30 s)
const SOURCE_STALL_MS = 2000; // the stream's playlist had nothing new this long past its step in the waiting's
// window: the streamer's side stalled (the waiting is laid to it, not to the VPN)
// the live playlists of Twitch's players: the ad blocker's to read and rewrite
const PLAYLIST_URLS = ["*://*.ttvnw.net/*.m3u8*", "*://*.live-video.net/*.m3u8*"];
const AD_REQUEST_MS = 4000; // how long one of the ad blocker's own asks may take
const AD_LOG_LINES = 1500;
const AD_LOG_SEND_MS = 2000; // lines go to the helper's log in batches
const AD_LOG_AT_ONCE = 400;
const AD_LOG_START_MS = 60000;
const AD_LOG_HELPER = "2.0.1"; // the first helper that keeps them
const RELOAD_WAIT_MS = 6000;
const PAGE_SWITCH_WAIT_MS = 1000; // the ad blocker's switch, told to the page before it loads again
const blockers = new Map(); // tabId -> the tab's ad blocker (background/adblock.js)
// tabId -> the headers of the page's own asks to Twitch's GQL (its login, client version and session, integrity):
// the ad blocker's token asks carry them too, as vaft's do
const gqlHeaders = new Map();
const recentPlaylists = new Map(); // tabId -> its latest playlists as Twitch sent them and as served, for a report
const KEPT_PLAYLISTS = 30;
const PLAYLIST_CHARS = 60000; // of each, kept for a report (whole: an ad's newest segments and prefetch are at its end)
const pageWaiters = new Map(); // snapshot id -> resolve: a page asked how it is now, for a report
let nextSnapshot = 1;
const SNAPSHOT_WAIT_MS = 1500;
const REPORT_WAIT_MS = 20000;
const REPORT_HELPER = "2.0.1"; // the first helper that saves reports
const reportsRunning = new Map();
const LAST_ERROR_KEPT_MS = 30000; // how long the hub shows something the helper said went wrong
const HELLO_WAIT_MS = 3000; // a report waits this long at most for a helper just started to say which it is // "ads" or "music" -> the report being made (a second press waits for it)
const adLog = []; // what the ad blockers did lately
const adLogUnsent = []; // lines the helper's log doesn't have yet
let adLogTimer = null;
let adLogStarted = Number.NEGATIVE_INFINITY; // when the helper was last started to take the log's lines
let adLogDetailed = true; // every playlist gets its lines in the log (storage debugAdLog: false switches it off)
let noAdFreeCopies = false; // for trying it out: every ask for an ad-free stream fails (debugAdNoCopy)
let fakeAdSegments = 0; // for trying it out: this many of each playlist's newest segments are made an ad (debugFakeAd)
// tabId -> the channel whose stream the unlock already decided on, in the page that's open: later playlist asks for
// it (another ad blocker's backup streams, asked with tokens of their own) go through untouched, never held up. An
// ask while the tab plays it unlocked, with the same token as the one decided on or with one the page itself asked for
// since, is that player starting over (Mor's restart after a break, 7TV's "Restart player" button, Twitch's player
// reloading): its list of qualities comes through the VPN again, or the stream would play Twitch's own (1080p) from
// there on.
const decided = new Map();
const decidedAs = new Map(); // tabId -> {type, sig, at}: the decided ask's token (its player type and signature)
const pageTokens = new Map(); // tabId -> when the page last asked Twitch for its own stream token (token-type.js)
// tabId -> {channel, master, until}: an unlocked list of qualities the VPN found after the stream had started on
// Twitch's own (a stream never waits for the VPN, user 2026-12-19: it waited up to 47 s, black and paused): the
// player started again (or the tab reloaded) gets it at its next ask, without asking the VPN again.
const unlockedReady = new Map();
const switchWaiters = new Map(); // tabId -> the answer to the tab's "start Twitch's player again" being waited for
const switchSeq = new Map(); // tabId -> the number of its latest stream started ahead of the VPN (only that one switches)
const addressChannel = new Map(); // tabId -> the channel its address shows (Firefox says it at once; the page later)

// settings

async function loadSettings() {
  const saved = await browser.storage.local.get(["filterOn", "unlock", "adblock", "debugFakeAd", "debugAdLog", "debugAdNoCopy"]);
  if (Array.isArray(saved.filterOn)) settings.filterOn = saved.filterOn;
  if (typeof saved.unlock === "boolean") settings.unlock = saved.unlock;
  if (typeof saved.adblock === "boolean") settings.adblock = saved.adblock;
  fakeAdSegments = Number(saved.debugFakeAd) || 0;
  adLogDetailed = saved.debugAdLog !== false; // (on unless switched off: the log file is what a problem is read from)
  noAdFreeCopies = Boolean(saved.debugAdNoCopy);
}

// The ad breaks blocked since Mor was installed, all channels and tabs together (the hub's count): kept in storage,
// added to as breaks are blocked (also before the stored count has been read: both are added up).
let breaksBlocked = 0;
const breaksRead = browser.storage.local.get("breaksBlocked")
  .then((saved) => { breaksBlocked += Number(saved.breaksBlocked) || 0; })
  .catch((error) => console.error("Mor: the ad breaks blocked so far couldn't be read", error));

function countBlockedBreak(tabId) {
  breaksBlocked += 1;
  breaksRead.then(() => browser.storage.local.set({ breaksBlocked }))
    .catch((error) => noteAds(tabId, `The count of ad breaks blocked couldn't be saved: ${error.message}`));
}

function saveSettings() {
  return browser.storage.local.set({ filterOn: settings.filterOn, unlock: settings.unlock, adblock: settings.adblock });
}

// the helper

const helper = {
  port: null,
  error: null, // why it isn't connected, as the hub shows it
  hello: null, // what it said it has
  known: null, // {tunnel, servers} as the last helper said: kept after it is let go, so a stream that can't be
  // unlocked (no servers) doesn't wait for the helper to start and say so again
  lastVersion: null, // the version the last helper said it was
  lastError: null, // the latest thing it said went wrong (shown for LAST_ERROR_KEPT_MS, then gone by itself)
  lastErrorAt: 0,
  asking: new Map(), // id of a question waiting for its answer -> the question's type (an error about it answers it)
  servers: null, // {servers, inUse}
  waiting: new Map(), // unlock id -> resolve
  serverWaiters: [],
  hubOpen: 0,
  idleTimer: null,
  nextId: 1,

  connect() {
    if (this.port) return this.port;
    let port;
    try {
      port = openHelper();
    } catch (error) {
      this.error = describeHelperError(error.message);
      this.missing = isMissing(error.message);
      return null;
    }
    this.port = port;
    this.error = null;
    port.onMessage.addListener((message) => {
      this.missing = false;
      onHelperMessage(message);
    });
    port.onDisconnect.addListener((p) => {
      const why = p.error ? p.error.message : null;
      const wasUp = Boolean(this.hello);
      this.port = null;
      this.hello = null;
      this.error = why ? describeHelperError(why) : (this.letGo ? null : "Mor's helper stopped");
      this.missing = isMissing(why);
      this.letGo = false;
      onHelperGone(wasUp);
      if (this.missing && justInstalled) {
        justInstalled = false;
        openSetup(); // installed without its helper: shown how to set it up, once, right away
      }
    });
    port.postMessage({ type: "hello" });
    this.touch();
    return port;
  },

  post(message) {
    const port = this.connect();
    if (!port) return false;
    try {
      port.postMessage(message);
    } catch (error) {
      this.error = `Couldn't reach Mor's helper: ${error.message}`;
      return false;
    }
    // (the ad blocker's log lines keep it too: while a stream plays the extension has its log to hand over, and
    // it goes IDLE_MS after the stream stops)
    if (message.type !== "heard") this.touch();
    return true;
  },

  needed() {
    return this.hubOpen > 0 || sids.size > 0 || vpnTabs.size > 0 || this.waiting.size > 0
      || Date.now() < tunnelKeptUntil;
  },

  touch() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.port && !this.needed()) {
        this.letGo = true;
        this.port.disconnect();
        this.port = null;
        this.hello = null;
      } else if (this.port) {
        this.touch();
      }
    }, IDLE_MS);
  },

  ask(message, timeout) {
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        this.asking.delete(id);
        resolve({ error: "Helper timeout | Mor's helper didn't answer in time" });
      }, timeout);
      this.waiting.set(id, (reply) => { clearTimeout(timer); this.asking.delete(id); resolve(reply); });
      this.asking.set(id, message.type);
      if (!this.post({ ...message, id })) {
        this.waiting.delete(id);
        this.asking.delete(id);
        clearTimeout(timer);
        resolve({ error: helperProblem(this.error || "Mor's helper isn't running") });
      }
    });
  },

  askServers(message) {
    return new Promise((resolve) => {
      if (!this.post(message)) {
        resolve({ servers: [], error: this.error });
        return;
      }
      const timer = setTimeout(() => resolve({ servers: [], error: "Mor's helper didn't answer in time" }), 10000);
      this.serverWaiters.push((reply) => { clearTimeout(timer); resolve(reply); });
    });
  },
};

// Firefox found no helper registered for Mor: it isn't installed on this computer (only the extension is).
function isMissing(text) {
  return /no such native application|not found|manifest/i.test(text || "");
}

let justInstalled = false; // the extension was just installed: a missing helper opens the setup page
// the system Firefox runs on ("win", "linux", ...): which installer the texts name
let platformOs = "win";
if (browser.runtime.getPlatformInfo) {
  browser.runtime.getPlatformInfo().then((info) => { platformOs = info.os; }).catch(() => {});
}

// On Linux a Firefox that can't start the helper itself (snap, Flathub) reaches it through its background service
// (helper-port.js); native messaging is always tried first. (navigator.platform: getPlatformInfo's
// answer may not be in yet at the first connection.)
function onLinux() {
  return platformOs === "linux" || /^linux/i.test((typeof navigator !== "undefined" && navigator.platform) || "");
}

function openHelper() {
  const native = () => browser.runtime.connectNative(HELPER);
  if (!onLinux() || typeof WebSocket === "undefined") return native();
  return MorHelperPort.open({ WebSocket, connectNative: native });
}

function openSetup() {
  browser.tabs.create({ url: browser.runtime.getURL("hub/hub.html?page") });
}

browser.runtime.onInstalled.addListener((details) => {
  if (details.reason !== "install") return;
  justInstalled = true;
  helper.connect(); // a missing helper answers at once, and the setup page opens
  helper.touch();
});

// The helper's state as a problem for the music filter or the unlock: a few words, then why (shared.js splitProblem).
function helperProblem(why) {
  return `${helper.missing ? "Helper missing" : "Helper stopped"}${Mor.SEP}${why || "Mor's helper stopped"}`;
}

function describeHelperError(text) {
  if (isMissing(text)) {
    return "Mor needs its helper on this computer: click Mor's button in the toolbar to set it up";
  }
  return `Mor's helper stopped: ${text}`;
}

function onHelperMessage(message) {
  switch (message.type) {
    case "hello":
      helper.hello = message;
      helper.lastVersion = message.version; // (kept after the helper is let go)
      // (only the servers: a missing tunnel program is checked by a helper that runs, as the installer may have
      // put it back meanwhile)
      helper.known = { servers: message.servers || [] };
      break;
    case "status": {
      const tab = tabs.get(sids.get(message.sid));
      if (tab && tab.sid === message.sid) {
        tab.filter = Mor.applyStatus(tab.filter, message.line, Date.now());
        tellState(tab);
      }
      break;
    }
    case "copy":
    case "playing": {
      const tab = tabs.get(sids.get(message.sid));
      if (tab && tab.sid === message.sid) tab.port.postMessage(message);
      if (message.type === "playing" && tab && tab.sid === message.sid) {
        tab.filter = { ...tab.filter, playing: message.playing ? songName(message.playing) : null };
        tellState(tab);
      }
      break;
    }
    case "report":
    case "unlock": {
      const resolve = helper.waiting.get(message.id);
      helper.waiting.delete(message.id);
      if (resolve) resolve(message);
      break;
    }
    case "servers":
      helper.servers = message;
      if (helper.hello) helper.hello.servers = message.servers;
      if (helper.known) helper.known.servers = message.servers || [];
      unlockMemo.clear(); // (another server may offer what this one didn't)
      for (const resolve of helper.serverWaiters.splice(0)) resolve(message);
      break;
    case "tunnel":
      break;
    case "error": {
      // (the list of VPN servers is answered by an error only about it: helpers before 2.0.1 give theirs no id)
      const aboutServers = message.id == null && ["servers", "server-add", "server-remove"].includes(message.about);
      const servers = aboutServers ? helper.serverWaiters.splice(0) : [];
      for (const resolve of servers) resolve({ servers: [], error: message.text });
      // A question it couldn't handle is answered with that, not left to its time running out: the one with the
      // error's id, or (helpers before 2.0.1 send none) every one of its type.
      const answered = message.id != null ? (helper.asking.has(message.id) ? [message.id] : [])
        : [...helper.asking].filter(([, type]) => type === message.about).map(([id]) => id);
      for (const id of answered) {
        const resolve = helper.waiting.get(id);
        helper.waiting.delete(id);
        helper.asking.delete(id);
        if (resolve) resolve({ error: message.text });
      }
      // (what answered a question is said where it was asked, not twice)
      if (!servers.length && !answered.length) {
        helper.lastError = message.text;
        helper.lastErrorAt = Date.now();
      }
      break;
    }
    default:
      break;
  }
}

// The music filter's state, for the row on the tab's player.
function tellState(tab) {
  try {
    tab.port.postMessage({ type: "state", filter: tab.filter });
  } catch (error) { /* the page is going away */ }
}

function songName(playing) {
  return playing.artist ? `${playing.artist} - ${playing.title}` : playing.title;
}

function onHelperGone(wasUp) {
  clearTimeout(tunnelStopTimer); // (the tunnel went with it)
  tunnelStopTimer = null;
  tunnelKeptUntil = 0;
  // a filter mid-song keeps the sound going unfiltered: its tab is told; when the helper had been running (it
  // crashed), the filter starts again with a fresh one, once (one that can't start at all isn't tried over and over)
  for (const [tabId, tab] of tabs) {
    if (tab.sid) {
      tab.filter = { ...tab.filter, problem: helperProblem(helper.error), state: "listening", playing: null };
      tellState(tab);
      tab.port.postMessage({ type: "playing", sid: tab.sid, seq: -1, playing: null });
      sids.delete(tab.sid);
      tab.sid = null;
      if (wasUp) tab.port.postMessage({ type: "filter", on: filterOn(tab.channel), restart: true });
    }
    if (vpnTabs.has(tabId)) {
      vpnTabs.delete(tabId);
      tab.unlock = { via: false, error: helperProblem(helper.error || "Mor's helper stopped, the VPN went with it") };
    }
  }
  for (const resolve of helper.waiting.values()) resolve({ error: helperProblem(helper.error) });
  helper.waiting.clear();
  for (const resolve of helper.serverWaiters.splice(0)) resolve({ servers: [], error: helper.error });
}

// the tabs

function filterOn(channel) {
  return Boolean(channel) && settings.filterOn.includes(channel);
}

browser.runtime.onConnect.addListener((port) => {
  if (port.name !== "mor-tab" || !port.sender.tab) return;
  const tabId = port.sender.tab.id;
  const tab = { port, channel: null, hevc: null, sid: null, filter: freshFilter(), audio: null, unlock: null };
  tabs.set(tabId, tab);
  port.onMessage.addListener((message) => onTabMessage(tabId, tab, message));
  // (a page going away doesn't end the tab's tunnel: the next page's stream may already be using it; the tunnel
  // follows the tab's address instead, below)
  port.onDisconnect.addListener(() => {
    if (tabs.get(tabId) === tab) tabs.delete(tabId);
    endFilter(tab);
  });
});

function freshFilter() {
  return { state: "listening", problem: null, step: null, retryAt: 0, stepUntil: 0, problemUntil: 0, playing: null };
}

function onTabMessage(tabId, tab, message) {
  switch (message.type) {
    case "page":
      if (message.channel !== tab.channel) {
        if (decided.get(tabId) !== message.channel) decided.delete(tabId);
        tab.channel = message.channel;
        tab.unlock = null;
        if (vpnTabs.has(tabId) && vpnTabs.get(tabId).channel !== message.channel) leaveTunnel(tabId);
      }
      tab.hevc = message.hevc;
      tab.port.postMessage({ type: "filter", on: filterOn(tab.channel) });
      tellAds(tabId);
      break;
    case "filter-start":
      endFilter(tab);
      tab.sid = message.sid;
      tab.filter = freshFilter();
      sids.set(message.sid, tabId);
      if (!helper.post({ type: "filter-start", sid: message.sid })) {
        tab.filter.problem = helperProblem(helper.error);
      }
      tellState(tab);
      break;
    case "filter-stop":
      if (tab.sid === message.sid) endFilter(tab);
      break;
    case "heard":
      if (tab.sid === message.sid && helper.port) {
        const bytes = new Uint8Array(message.samples.buffer, message.samples.byteOffset, message.samples.byteLength);
        helper.post({ type: "heard", sid: message.sid, data: Mor.toBase64(bytes) });
      }
      break;
    case "removal":
      if (tab.sid === message.sid && helper.port && Number.isFinite(message.removed)) {
        helper.post({ type: "removal", sid: message.sid, removed: message.removed,
          clear: Number.isFinite(message.clear) ? message.clear : null,
          rate: Number.isFinite(message.rate) ? message.rate : null,
          gap: Number.isFinite(message.gap) ? message.gap : null,
          // (each ear's dB, and the ears whose stuck canceller was made afresh: for the log)
          ears: Array.isArray(message.ears) ? message.ears.slice(0, 2).map((db) => (Number.isFinite(db) ? db : null)) : null,
          fresh: Array.isArray(message.fresh) ? message.fresh.filter((ch) => ch === 0 || ch === 1) : [],
          volumes: Array.isArray(message.volumes)
            ? message.volumes.slice(0, 2).map((v) => (Number.isFinite(v) ? v : null)) : null });
      }
      break;
    case "broken":
      if (tab.sid === message.sid) {
        tab.filter = { ...tab.filter, problem: message.text };
        tellState(tab);
        helper.post({ type: "broken", sid: message.sid, text: message.text });
      }
      break;
    case "audio":
      tab.audio = message.problem || null;
      break;
    case "guard": // what keeps the Ear condom from working in the tab, and what else the hub says of it
      tab.guard = message.problem || null;
      tab.guardNote = message.note || null;
      break;
    case "player-restart": {
      restartAnswered(tabId, Boolean(message.ok), message.why || "no reason given", message.how);
      break;
    }
    case "player-started-again": { // the answer to switchWhenUnlocked's "start-player-again"
      const waiter = switchWaiters.get(tabId);
      if (waiter) waiter({ ok: Boolean(message.ok), why: message.why || "no reason given", how: message.how || null });
      break;
    }
    case "snapshot": {
      const resolve = pageWaiters.get(message.id);
      pageWaiters.delete(message.id);
      if (resolve) resolve(message.data);
      break;
    }
    case "retry": // the retry button in the player's controls
      if (tab.sid === message.sid) retryFilter(tab);
      break;
    default:
      break;
  }
}

function endFilter(tab) {
  if (!tab.sid) return;
  sids.delete(tab.sid);
  if (helper.port) helper.post({ type: "filter-stop", sid: tab.sid });
  tab.sid = null;
  tab.filter = freshFilter();
  tellState(tab);
}

// The music filter on or off for the tab's channel, kept for next time; every tab on that channel follows.
function toggleFilter(tab) {
  if (!tab || !tab.channel) return Promise.resolve();
  const list = settings.filterOn.filter((c) => c !== tab.channel);
  if (!filterOn(tab.channel)) list.push(tab.channel);
  settings.filterOn = list;
  for (const t of tabs.values()) if (t.channel) t.port.postMessage({ type: "filter", on: filterOn(t.channel) });
  return saveSettings();
}

// The retry: the filter forgets the song and asks Shazam afresh. False when it can't be sent.
function retryFilter(tab) {
  if (tab && !tab.sid && tab.audio) { // the tab's sound couldn't start: its start is tried again at once
    try {
      tab.port.postMessage({ type: "start-again" });
      return true;
    } catch (error) {
      return false;
    }
  }
  if (!tab || !tab.sid) return false;
  if (!helper.post({ type: "retry", sid: tab.sid })) {
    tab.filter = { ...tab.filter, problem: "Retry failed | Couldn't reach the music filter to retry" };
    tellState(tab);
    return false;
  }
  tab.filter = { ...tab.filter, retryAt: Date.now() + 3000 }; // until the helper says how its budget is
  tellState(tab);
  return true;
}

// The tab went to another channel, or off Twitch: its stream no longer goes through the tunnel.
browser.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url) addressChannel.set(tabId, Mor.pageChannel(change.url));
  if (change.url && Mor.pageChannel(change.url) !== decided.get(tabId)) decided.delete(tabId);
  const kept = unlockedReady.get(tabId);
  if (kept && change.url && Mor.pageChannel(change.url) !== kept.channel) unlockedReady.delete(tabId);
  const entry = vpnTabs.get(tabId);
  if (entry && change.url && Mor.pageChannel(change.url) !== entry.channel) leaveTunnel(tabId);
}, { properties: ["url"] });

browser.tabs.onRemoved.addListener((tabId) => {
  const tab = tabs.get(tabId);
  if (tab) endFilter(tab);
  tabs.delete(tabId);
  decided.delete(tabId);
  decidedAs.delete(tabId);
  pageTokens.delete(tabId);
  unlockedReady.delete(tabId);
  switchSeq.delete(tabId);
  addressChannel.delete(tabId);
  blockers.delete(tabId);
  gqlHeaders.delete(tabId);
  recentPlaylists.delete(tabId);
  leaveTunnel(tabId);
});

// the 1440p unlock

function leaveTunnel(tabId) {
  if (!vpnTabs.delete(tabId)) return;
  if (vpnTabs.size > 0) return;
  // (kept up a minute: switching channels, the next stream's ask finds it up)
  clearTimeout(tunnelStopTimer);
  tunnelKeptUntil = Date.now() + TUNNEL_KEPT_MS;
  tunnelStopTimer = setTimeout(stopTunnel, TUNNEL_KEPT_MS);
}

function stopTunnel() {
  clearTimeout(tunnelStopTimer);
  tunnelStopTimer = null;
  tunnelKeptUntil = 0;
  if (vpnTabs.size === 0 && helper.port) helper.post({ type: "tunnel-stop" });
}

function joinTunnel(tabId, entry) {
  clearTimeout(tunnelStopTimer);
  tunnelStopTimer = null;
  tunnelKeptUntil = 0;
  vpnTabs.set(tabId, entry);
}

async function twitchToken(cookieStoreId) {
  try {
    const cookie = await browser.cookies.get({ url: "https://www.twitch.tv/", name: "auth-token",
      ...(cookieStoreId ? { storeId: cookieStoreId } : {}) });
    return cookie && cookie.value ? cookie.value : null;
  } catch (error) {
    return null;
  }
}

// Why the unlock can't be tried for this stream, or null when it can.
function unlockBlocker(tab, token) {
  if (!settings.unlock) return "off";
  if (tab && tab.hevc === false) return "No HEVC | This Firefox can't play HEVC, which 1440p streams are sent in";
  if (!token) return "Not logged in | Log in to Twitch in Firefox to unlock 1440p";
  const known = helper.hello || helper.known;
  if (helper.hello && !helper.hello.tunnel) {
    return `Tunnel missing | The tunnel program is missing, run ${Mor.installer(platformOs)} again`;
  }
  if (known && known.servers.length === 0) return "No VPN servers | Add a VPN server to unlock 1440p";
  return null;
}

// A stream's list of qualities (usher): the unlock decides on it once per stream, and the ad blocker reads the one
// the player gets, to know the stream's qualities.
browser.webRequest.onBeforeRequest.addListener((details) => {
  if (details.tabId < 0) return {}; // Mor's own asks
  const channel = Mor.usherChannel(details.url);
  if (channel && !settings.unlock) leaveTunnel(details.tabId);
  // (decided once for this stream: the rest pass)
  // (not for previews: the front page's carousel and the players that play on hover show no 1440p)
  const playerType = MorAdblock.tokenPlayerType(details.url);
  const sig = (/[?&]sig=([^&]+)/.exec(details.url) || [])[1] || null;
  const before = decidedAs.get(details.tabId);
  const startsOver = vpnTabs.has(details.tabId) && vpnTabs.get(details.tabId).channel === channel && Boolean(before)
    && before.type === playerType
    && ((sig !== null && sig === before.sig) || (pageTokens.get(details.tabId) || 0) > before.at);
  // (the unlocked list of qualities found after the stream started: this is the player started again for it)
  const kept = unlockedReady.get(details.tabId);
  const ready = Boolean(channel) && settings.unlock && !MorAdblock.isPreview(details.url) && kept
    && kept.channel === channel && Date.now() < kept.until ? kept : null;
  if (ready) unlockedReady.delete(details.tabId);
  const unlock = Boolean(ready) || (Boolean(channel) && settings.unlock && !MorAdblock.isPreview(details.url)
    && (decided.get(details.tabId) !== channel || startsOver));
  const ads = settings.adblock && MorAdblock.isMasterPlaylist(details.url);
  if (!unlock && !ads) return {};
  if (unlock) {
    decided.set(details.tabId, channel);
    decidedAs.set(details.tabId, { type: playerType, sig, at: Date.now() });
  }
  const filter = browser.webRequest.filterResponseData(details.requestId);
  const parts = [];
  const answer = ready ? readyAnswer(details.tabId, ready) : unlock ? decideUnlock(details, channel, startsOver) : null;
  // (the stream starts on Twitch's own list unless the VPN has answered by the time Twitch has, or the player is
  // starting over on a stream that plays unlocked (going back to 1080p would mean starting it again twice), or it
  // isn't the channel page's own player (one embedded in another site, a small one of another channel: Mor can't
  // start those again, so they wait for the VPN as before))
  const later = Boolean(answer) && !ready && !startsOver && onPage(details.tabId, channel);
  const seq = later ? (switchSeq.get(details.tabId) || 0) + 1 : 0;
  if (later) switchSeq.set(details.tabId, seq);
  // (the tab's blocker as it is now: the unlock's answer can take long, and the tab may close, load another page or
  // have its ad blocker switched off meanwhile; what's read then goes to a blocker nothing uses any more)
  const blocker = ads ? blockerFor(details.tabId) : null;
  filter.ondata = (event) => parts.push(new Uint8Array(event.data));
  filter.onerror = () => { /* the request itself failed: Twitch's player says so */ };
  filter.onstop = async () => {
    const direct = new TextDecoder().decode(join(parts));
    let master = null;
    // (an answer that has just come in is taken: a turn of the event loop lets it settle)
    if (later && !answer.settled()) await Promise.race([answer.asked, new Promise((r) => setTimeout(r, 0))]).catch(() => {});
    const waitForIt = answer && !(later && !answer.settled());
    if (waitForIt) {
      try {
        master = await answer(direct);
      } catch (error) {
        noteUnlock(details.tabId, { via: false, error: `Unlock error | The 1440p unlock ran into an error: ${error.message}` });
      }
    } else if (answer) {
      switchWhenUnlocked(details.tabId, channel, answer, direct, seq);
    }
    if (blocker && isPlaylist(master || direct)) {
      try {
        await blocker.process(details.url, master || direct);
      } catch (error) {
        blocker.report("failed", `the list of qualities: ${error.message}`);
      }
    }
    try {
      if (master) filter.write(new TextEncoder().encode(master));
      else for (const part of parts) filter.write(part);
      filter.close();
    } catch (error) { /* the player gave the request up */ }
  };
  return {};
}, { urls: ["https://usher.ttvnw.net/*"] }, ["blocking"]);

// A page loading in the tab is a new player: its stream is decided afresh.
browser.webRequest.onBeforeRequest.addListener((details) => {
  if (details.url) addressChannel.set(details.tabId, Mor.pageChannel(details.url));
  decided.delete(details.tabId);
  decidedAs.delete(details.tabId);
  pageTokens.delete(details.tabId);
  if (blockers.delete(details.tabId)) tellAds(details.tabId);
  return {};
}, { urls: ["*://*.twitch.tv/*"], types: ["main_frame"] });

// A request of the stream's that failed (a playlist, a video piece, a list of qualities), with Firefox's reason, into
// the ad blocker's log: when Twitch's player stops with an error (#1000, the download cancelled), whether Mor had a
// hand in it (a request it cancelled, the VPN tunnel) or the network did is read from there.
browser.webRequest.onErrorOccurred.addListener((details) => {
  if (details.tabId < 0 || !adLogDetailed) return; // (Mor's own asks say their failures themselves)
  const path = details.url.replace(/^https?:\/\//, "").split("?")[0];
  const what = /usher\.ttvnw\.net/.test(path) ? "list of qualities" : /\.m3u8$/.test(path) ? "playlist" : "video piece";
  const via = vpnTabs.has(details.tabId) && vpnTabs.get(details.tabId).port ? ", through the VPN" : "";
  noteAds(details.tabId, `Request failed (${what}${via}): ${details.error} ${path.slice(0, 90)}`);
}, { urls: ["*://*.ttvnw.net/*", "*://*.live-video.net/*"] });

// A rewritten playlist has another length than Twitch's: its stated length goes, so nothing is cut off.
browser.webRequest.onHeadersReceived.addListener((details) => {
  if (details.tabId < 0 || !(settings.unlock || settings.adblock)) return {};
  return { responseHeaders: details.responseHeaders.filter((h) => h.name.toLowerCase() !== "content-length") };
}, { urls: ["https://usher.ttvnw.net/*", ...PLAYLIST_URLS] }, ["blocking", "responseHeaders"]);

function join(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

function noteUnlock(tabId, unlock) {
  const tab = tabs.get(tabId);
  if (tab) tab.unlock = unlock;
}

// Starts the VPN's ask right away (while Twitch answers Firefox), and returns what decides between the two once
// Twitch's own playlist is in: the tunnel's when it offers more, else null (Twitch's goes through untouched).
// startsOver: the tab's unlocked player starting over, which a recent answer for the channel (another tab's) mustn't
// send to Twitch's own stream.
function decideUnlock(details, channel, startsOver = false) {
  const tabId = details.tabId;
  // (the tab leaves the tunnel only for this channel: another player in the tab, a small one Twitch opens, mustn't
  // take the stream that plays unlocked off it)
  const leave = () => { if (vpnTabs.has(tabId) && vpnTabs.get(tabId).channel === channel) leaveTunnel(tabId); };
  const memo = startsOver ? null : unlockMemo.get(channel);
  if (memo && Date.now() < memo.until) {
    // (answered a little while ago: the stream starts at once, as it did then)
    return settledWith(async () => {
      leave();
      noteUnlock(tabId, memo.unlock);
      return null;
    }, Promise.resolve(), () => true);
  }
  unlockMemo.delete(channel);
  const asked = (async () => {
    const token = await twitchToken(details.cookieStoreId);
    const blocker = unlockBlocker(tabs.get(tabId), token);
    if (blocker) return { error: blocker === "off" ? null : blocker, local: true };
    noteUnlock(tabId, { via: false, checking: true });
    // (inUse: another tab's video goes through the tunnel, so a failed ask mustn't stop it or move it elsewhere;
    // adblock: the ask's token as the page's own is while the ad blocker is on, the embed player's without a device
    // id, which Twitch gives fewer pre-rolls: the player plays this token's stream)
    return helper.ask({ type: "unlock", channel, token, inUse: [...vpnTabs].some(([id, entry]) => id !== tabId || entry.channel !== channel),
      adblock: settings.adblock, avoid: slowList() }, UNLOCK_WAIT_MS);
  })();
  let settled = false;
  asked.then(() => { settled = true; }, () => { settled = true; });
  return settledWith(async (direct) => {
    const reply = await asked;
    const directQualities = Mor.qualities(direct);
    if (!reply.master) {
      leave();
      const unlock = { via: false, error: reply.error || null };
      noteUnlock(tabId, unlock);
      // (a reason of the browser's own, such as no login, is checked afresh each time: it costs nothing)
      // (nor a rejected login: logging in again and reloading tries again at once)
      if (reply.error && !reply.local && !reply.error.startsWith("Login rejected")) {
        unlockMemo.set(channel, { until: Date.now() + UNLOCK_FAILED_MS, unlock });
      }
      return null;
    }
    const unlocked = Mor.qualities(reply.master);
    if (!Mor.needsVpn("best", directQualities, unlocked)) {
      leave();
      const unlock = { via: false, nothingLocked: true, direct: directQualities, unlocked };
      noteUnlock(tabId, unlock);
      unlockMemo.set(channel, { until: Date.now() + NOTHING_LOCKED_MS, unlock });
      return null;
    }
    for (const entry of vpnTabs.values()) entry.port = reply.port; // one tunnel: every tab follows it
    const extra = Mor.unlockedOnly(directQualities, unlocked);
    // (another, small player of another channel in a tab whose own stream plays unlocked: its videos go through the
    // tab's tunnel anyway; the tab stays the stream's, as the hub shows it)
    const own = vpnTabs.get(tabId);
    if (own && own.channel !== channel) return reply.master;
    joinTunnel(tabId, { channel, port: reply.port, server: reply.server, extra });
    noteUnlock(tabId, { via: true, server: reply.server, extra });
    return reply.master;
  }, asked, () => settled);
}

// decideUnlock's answer: decide(direct) -> the list of qualities to play instead of Twitch's own, or null; with
// decide.asked (the VPN's ask, done) and decide.settled() (whether it is done already).
function settledWith(decide, asked, settled) {
  decide.asked = asked;
  decide.settled = settled;
  return decide;
}

// The answer for a player started again on the unlocked list of qualities kept for it (switchWhenUnlocked).
function readyAnswer(tabId, ready) {
  return settledWith(async () => {
    const own = vpnTabs.get(tabId);
    if (own && own.channel === ready.channel) noteUnlock(tabId, { via: true, server: own.server, extra: own.extra });
    return ready.master;
  }, Promise.resolve(), () => true);
}

// Whether this channel's page is open in the tab: as its address says it (at once, also for a channel opened inside
// Twitch's page) or as Mor's page script there said it. (Not a player embedded in another site.)
function onPage(tabId, channel) {
  const tab = tabs.get(tabId);
  return addressChannel.get(tabId) === channel || Boolean(tab && tab.channel === channel);
}

// Whether the tab is on this channel's page still (not another channel, not off Twitch, not closed).
async function stillOn(tabId, channel) {
  try {
    const tab = await browser.tabs.get(tabId);
    return Boolean(tab) && (tab.url === undefined || Mor.pageChannel(tab.url) === channel);
  } catch (error) {
    return false;
  }
}

// A stream that started on Twitch's own list of qualities while the VPN was still being asked: when the VPN offers
// more, Twitch's player starts again on it at once (content/player-restart.js), in an ad break too; a tab whose player
// can't be started again that way is reloaded. Either way its next ask gets the kept list at once (unlockedReady).
async function switchWhenUnlocked(tabId, channel, decide, direct, seq) {
  try {
    await decide.asked;
  } catch (error) { /* decide says it */ }
  // (the tab's page is still this channel's, its stream not started again meanwhile (a reload asks anew), the unlock on)
  const current = () => switchSeq.get(tabId) === seq && settings.unlock && onPage(tabId, channel);
  const before = tabs.has(tabId) ? tabs.get(tabId).unlock : null; // (what the hub says of what plays now)
  const joined = vpnTabs.has(tabId); // (on the tunnel already: a newer answer's doing, left as it is)
  let master = null;
  try {
    master = await decide(direct);
  } catch (error) {
    if (current()) noteUnlock(tabId, { via: false, error: `Unlock error | The 1440p unlock ran into an error: ${error.message}` });
    return;
  }
  if (!current() || !(await stillOn(tabId, channel))) {
    // (gone elsewhere, or a newer start of the stream decides: this answer leaves the tab and the hub as they were)
    const own = vpnTabs.get(tabId);
    if (!joined && own && own.channel === channel) leaveTunnel(tabId);
    if (tabs.has(tabId)) noteUnlock(tabId, before);
    return;
  }
  const own = vpnTabs.get(tabId);
  if (!master || !own || own.channel !== channel) return; // (nothing more through the VPN)
  unlockedReady.set(tabId, { channel, master, until: Date.now() + UNLOCKED_KEPT_MS });
  noteAds(tabId, `More qualities through the VPN (${own.server}: ${own.extra.join(", ")}): Twitch's player starts again on them`);
  // (at once, also in an ad break (user, 2026-12-19): waiting for its end and starting again then would likely bring
  // the new session's own ad right after it (a restart after a break got one ~1 s later, his logs, 2026-12-10))
  // (its feeds, asked directly so far, asked again through the tunnel)
  const tabBlocker = blockers.get(tabId);
  if (tabBlocker && tabBlocker.routeChanged) tabBlocker.routeChanged(channel);
  const answered = await startPlayerAgain(tabId);
  const kept = unlockedReady.get(tabId);
  if (!kept || kept.master !== master) return; // (the player asked: done)
  if (!answered.ok) {
    noteAds(tabId, `Twitch's player couldn't be started again on them (${answered.why}): the tab is reloaded`);
    browser.tabs.reload(tabId).catch(() => { /* the tab has closed */ });
  }
}

// Asks the tab to start Twitch's player again (setSrc) -> {ok, how} or {ok: false, why}.
function startPlayerAgain(tabId) {
  const tab = tabs.get(tabId);
  if (!tab || !tab.port) return Promise.resolve({ ok: false, why: "Mor's page script isn't running in the tab" });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      switchWaiters.delete(tabId);
      resolve({ ok: false, why: "the Twitch tab didn't answer" });
    }, SWITCH_ANSWER_MS);
    const before = switchWaiters.get(tabId);
    if (before) before({ ok: false, why: "asked again" });
    switchWaiters.set(tabId, (answer) => {
      clearTimeout(timer);
      switchWaiters.delete(tabId);
      resolve(answer);
    });
    try {
      tab.port.postMessage({ type: "start-player-again" });
    } catch (error) {
      switchWaiters.get(tabId)({ ok: false, why: "the Twitch tab didn't answer" });
    }
  });
}

// The servers found too slow lately (their time out gone by).
function slowList() {
  const now = Date.now();
  for (const [server, until] of slowServers) if (until <= now) slowServers.delete(server);
  return [...slowServers.keys()];
}

// A tab's stream kept running out of video (content/starve-watch.js). Through the tunnel, outside an ad break (the
// stream waits on empty pieces then): its server is marked slow and the tunnel moves to the next one, under the
// playing stream (its playlists and pieces work from any address: measured 2026-12-14), so the player carries on
// without a reload or a new session. With every server slow, the tab plays Twitch's own stream again (a reload: the
// unlocked list of qualities would keep asking for 1440p) and the hub says why until a server is tried again.
async function onStarved(tabId, message, cookieStoreId) {
  const entry = vpnTabs.get(tabId);
  const waited = `${(Number(message.starvedMs) / 1000).toFixed(1)} s of the last ${Math.round(Number(message.windowMs) / 1000)} s`;
  const blocker = blockers.get(tabId);
  if (!entry || !entry.port || entry.channel !== message.channel) {
    noteAds(tabId, `Stream ran out of video for ${waited} (not through the VPN)`);
    return;
  }
  if (blocker && blocker.inBreak()) {
    noteAds(tabId, `Stream ran out of video for ${waited} in an ad break: not the VPN's doing, its server is kept`);
    return;
  }
  if (blocker && blocker.sourceStallMs(entry.channel, Number(message.windowMs) || 30000) >= SOURCE_STALL_MS) {
    noteAds(tabId, `Stream ran out of video for ${waited} while Twitch's playlist got no new pieces: the streamer's side `
      + "stalled, not the VPN; its server is kept");
    return;
  }
  if (movingServer || Date.now() - movedAt < MOVE_SETTLE_MS) return;
  movingServer = true;
  try {
    const slow = entry.server;
    slowServers.set(slow, Date.now() + SLOW_KEPT_MS);
    noteAds(tabId, `Stream ran out of video for ${waited} through the VPN (${slow}): moving to another server`);
    const token = await twitchToken(cookieStoreId);
    const reply = token
      ? await helper.ask({ type: "unlock", channel: entry.channel, token, inUse: false, adblock: settings.adblock,
        avoid: slowList() }, UNLOCK_WAIT_MS)
      : { error: "Not logged in | Log in to Twitch in Firefox to unlock 1440p" };
    if (reply.master && vpnTabs.size > 0) {
      for (const [id, e] of vpnTabs) {
        e.port = reply.port;
        e.server = reply.server;
        noteUnlock(id, { via: true, server: reply.server, extra: e.extra });
      }
      noteAds(tabId, `Moved to ${reply.server} (${slow} was too slow)`);
      return;
    }
    if (reply.master) { // (every tab left meanwhile: nothing to carry on)
      stopTunnel();
      return;
    }
    // no other server: every tab off the tunnel (the helper stopped it), their streams started again without it
    const unlock = { via: false, error: reply.error || "No server answered | No other VPN server answered" };
    noteAds(tabId, `No other server for the stream: ${unlock.error}`);
    const left = [...vpnTabs];
    vpnTabs.clear();
    stopTunnel();
    for (const [id, e] of left) {
      noteUnlock(id, unlock);
      unlockMemo.set(e.channel, { until: Date.now() + SLOW_KEPT_MS, unlock });
      browser.tabs.reload(id).catch(() => {});
    }
  } finally {
    movingServer = false;
    movedAt = Date.now();
  }
}

browser.proxy.onRequest.addListener((details) => {
  if (details.tabId < 0) {
    // Mor's own asks for a tunneled tab's ad-free copies go the way its video does: the same country's stream,
    // in the same qualities and codec (a copy asked directly has no 1440p, and is H.264 where the player has HEVC)
    const through = tunnelAsks.has(details.url) && [...vpnTabs.values()].find((entry) => entry.port);
    return through ? { type: "socks", host: "127.0.0.1", port: through.port, proxyDNS: true } : { type: "direct" };
  }
  const entry = vpnTabs.get(details.tabId);
  if (!entry || !entry.port) return { type: "direct" };
  let host;
  try { host = new URL(details.url).hostname; } catch (error) { return { type: "direct" }; }
  // (the page's own requests: only its video, never its GQL asks or Twitch's list of qualities)
  if (DIRECT_HOSTS.has(host) || !TUNNEL_HOST.test(host)) return { type: "direct" };
  return { type: "socks", host: "127.0.0.1", port: entry.port, proxyDNS: true };
}, { urls: [...TUNNEL_HOSTS, "https://gql.twitch.tv/*"] });

// Firefox calls this only when routing one request threw (proxy.onRequest's answer, or Firefox reading the request),
// never for the network or the tunnel: that request went its default way, the others still go through the tunnel.
// So it goes into the log, not onto the screen.
browser.proxy.onError.addListener((error) => {
  for (const [tabId] of vpnTabs) noteAds(tabId, `Routing a request through the VPN threw: ${error.message}`);
});

// The tunnel itself refusing or failing a tab's request: the problem shows until a request gets through it again.
const TUNNEL_ERROR = /^NS_ERROR_(PROXY_|SOCKS_|UNKNOWN_PROXY_HOST)/;
const MOVED_LEFTOVERS_MS = 3000;
browser.webRequest.onErrorOccurred.addListener((details) => {
  // (the old tunnel stops on purpose in a move; requests sent to it before the move fail for a moment after)
  if (movingServer || Date.now() - movedAt < MOVED_LEFTOVERS_MS || !TUNNEL_ERROR.test(details.error || "")) return;
  const tab = tabs.get(details.tabId);
  if (!tab || !tab.unlock || !tab.unlock.via || !vpnTabs.has(details.tabId)) return;
  const working = tab.unlock.error ? tab.unlock.working : tab.unlock;
  if (!working) return;
  if (!tab.unlock.error) noteAds(details.tabId, `Tunnel failed: ${details.error}`);
  noteUnlock(details.tabId, { via: true, error: `Tunnel failed | The VPN tunnel refused Twitch's video: ${details.error}`, working });
}, { urls: TUNNEL_HOSTS });
browser.webRequest.onCompleted.addListener((details) => {
  // (only a request that went through the tunnel: Twitch's list of qualities always goes direct, a cached piece not at all)
  if (details.fromCache || !details.proxyInfo || !/^socks/.test(details.proxyInfo.type || "")) return;
  const tab = tabs.get(details.tabId);
  if (!tab || !tab.unlock || !tab.unlock.working || !vpnTabs.has(details.tabId)) return;
  noteAds(details.tabId, "Tunnel working again");
  noteUnlock(details.tabId, tab.unlock.working);
}, { urls: TUNNEL_HOSTS });

// the ad blocker

// The headers the page sends with its own asks to Twitch's GQL. (Each of the page's own asks replaces the last one's:
// after logging out, the old login is gone with the next ask; an ask without the page's session id, another
// extension's, changes nothing once the page's are known.)
browser.webRequest.onBeforeSendHeaders.addListener((details) => {
  if (details.tabId < 0) return; // Mor's own asks
  const seen = {};
  for (const header of details.requestHeaders || []) {
    const name = header.name.toLowerCase();
    if (MorAdblock.PAGE_HEADERS[name] && header.value) seen[name] = header.value;
  }
  if (Object.keys(seen).length === 0) return;
  if (seen["client-session-id"] || !gqlHeaders.has(details.tabId)) gqlHeaders.set(details.tabId, seen);
}, { urls: ["https://gql.twitch.tv/*"] }, ["requestHeaders"]);

// Each live playlist a tab's player asks for goes through that tab's blocker, which hands the player one without ads.
browser.webRequest.onBeforeRequest.addListener((details) => {
  if (!settings.adblock || details.tabId < 0) return {}; // (below 0: Mor's own asks for the ad-free streams)
  const url = details.url;
  const blocker = blockerFor(details.tabId);
  if (url.includes("usher.ttvnw.net") || !blocker.shouldInspect(url)) {
    if (!MorAdblock.isMasterPlaylist(url)) blocker.checkRequest(url); // (a list of qualities is read above)
    if (adLogDetailed && !MorAdblock.isMasterPlaylist(url)) noteAds(details.tabId, `Not looked at: ${url.slice(0, 120)}${MorAdblock.tokenPlayerType(url) ? ` (as ${MorAdblock.tokenPlayerType(url)})` : ""}`);
    return {};
  }
  const filter = browser.webRequest.filterResponseData(details.requestId);
  const parts = [];
  filter.ondata = (event) => parts.push(new Uint8Array(event.data));
  filter.onerror = () => { /* the request itself failed: Twitch's player asks again */ };
  filter.onstop = async () => {
    const bytes = join(parts);
    let served = null;
    let text = null;
    try {
      text = new TextDecoder().decode(bytes);
      if (isPlaylist(text)) { // (anything else is Twitch saying no: handed on as it is)
        const sent = text;
        if (fakeAdSegments > 0) text = MorHls.fakeAd(text, fakeAdSegments);
        const out = await blocker.process(url, text);
        if (out !== sent) served = out; // (a made-up ad handed on as it is still differs from what Twitch sent)
      }
    } catch (error) {
      blocker.report("failed", error.message);
    }
    keepPlaylist(details.tabId, url, text, served);
    try {
      filter.write(served == null ? bytes : new TextEncoder().encode(served));
      filter.close();
    } catch (error) { /* the player gave the request up */ }
  };
  return {};
}, { urls: PLAYLIST_URLS }, ["blocking"]);

// An ad segment of a playlist the ad blocker handed on is answered with an empty clip (vaft's): the player holds the
// stream's last frame, silent, through the ad. (Its own request goes out as Twitch's player made it.)
const BLANK = MorAdblock.blankBytes();
const isBlankRequest = (details) => settings.adblock && details.tabId >= 0 && blockers.has(details.tabId)
  && blockers.get(details.tabId).isBlank(details.url);
browser.webRequest.onBeforeRequest.addListener((details) => {
  if (!isBlankRequest(details)) return {};
  const filter = browser.webRequest.filterResponseData(details.requestId);
  filter.ondata = () => { /* the ad's own bytes: dropped */ };
  filter.onerror = () => { /* the request itself failed: as it would have for the ad */ };
  filter.onstop = () => {
    try {
      filter.write(BLANK);
      filter.close();
    } catch (error) { /* the player gave the request up */ }
  };
  return {};
}, { urls: ["*://*.ttvnw.net/*", "*://*.live-video.net/*"] }, ["blocking"]);
browser.webRequest.onHeadersReceived.addListener((details) => {
  if (!isBlankRequest(details)) return {};
  return { responseHeaders: details.responseHeaders.filter((h) => h.name.toLowerCase() !== "content-length") };
}, { urls: ["*://*.ttvnw.net/*", "*://*.live-video.net/*"] }, ["blocking", "responseHeaders"]);

// Twitch's own ad server (banner and display ads) is refused.
browser.webRequest.onBeforeRequest.addListener(
  () => (settings.adblock ? { cancel: true } : {}),
  { urls: MorAdblock.BLOCKED_HOSTS.flatMap((host) => [`*://${host}/*`, `*://*.${host}/*`]) }, ["blocking"]);

function keepPlaylist(tabId, url, text, served) {
  let kept = recentPlaylists.get(tabId);
  if (!kept) recentPlaylists.set(tabId, (kept = []));
  kept.push({ at: localTime(new Date()), url: url.slice(0, 200), got: text == null ? null : text.slice(0, PLAYLIST_CHARS),
    served: served == null ? "(as Twitch sent it)" : served.slice(0, PLAYLIST_CHARS) });
  if (kept.length > KEPT_PLAYLISTS) kept.shift();
}

function isPlaylist(text) {
  return text.trimStart().startsWith("#EXTM3U");
}

function noteAds(tabId, text) {
  adLog.push(`${new Date().toISOString().slice(11, 23)} tab ${tabId}: ${text}`);
  if (adLog.length > AD_LOG_LINES) adLog.splice(0, adLog.length - AD_LOG_LINES);
  // also into a log file on the PC (adblock.log, kept by the helper), where a problem can be read back from
  adLogUnsent.push(`${localTime(new Date())} tab ${tabId}: ${text}`); // (when it happened, not when it's written)
  if (adLogUnsent.length > AD_LOG_LINES) adLogUnsent.splice(0, adLogUnsent.length - AD_LOG_LINES);
  if (adLogTimer == null) adLogTimer = setTimeout(sendAdLog, AD_LOG_SEND_MS);
}

// A moment as the log file says it: the PC's own date and time, to the millisecond.
function localTime(at) {
  const two = (n) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:`
    + `${two(at.getMinutes())}:${two(at.getSeconds())}.${String(at.getMilliseconds()).padStart(3, "0")}`;
}

// Hands the lines not yet in the ad blocker's log file to the helper. A helper that isn't installed, or is from before it
// kept them (2.0.1), gets none: the lines wait (the newest AD_LOG_LINES) for one that does.
function sendAdLog() {
  adLogTimer = null;
  if (adLogUnsent.length === 0 || helper.missing) return;
  if (!helper.hello) {
    // (its hello says which helper it is; started at most once a minute for this, so a helper that can't start
    // isn't started again and again, and never when the last one seen was too old to keep the lines)
    if (helper.lastVersion && Mor.helperOutdated(helper.lastVersion, AD_LOG_HELPER)) return;
    if (!helper.port && Date.now() - adLogStarted >= AD_LOG_START_MS) {
      adLogStarted = Date.now();
      helper.connect();
    }
    if (helper.port) adLogTimer = setTimeout(sendAdLog, AD_LOG_SEND_MS);
    return;
  }
  if (Mor.helperOutdated(helper.hello.version, AD_LOG_HELPER)) return;
  const lines = adLogUnsent.splice(0, AD_LOG_AT_ONCE);
  if (!helper.post({ type: "log", lines })) adLogUnsent.unshift(...lines);
  else if (adLogUnsent.length > 0) adLogTimer = setTimeout(sendAdLog, 0);
}

// A report of how the ad blocker or the music filter stands now, saved by the helper on this computer (Mor/reports), for
// when one of them fails: -> {path} or {error}. A press while one is being made gets that one.
function report(kind, askedFor) {
  if (reportsRunning.has(kind)) return reportsRunning.get(kind);
  const made = makeReport(kind, kind === "ads" ? adsTab(askedFor) : hubTabId(askedFor))
    .catch((error) => ({ error: `Report not saved | ${error.message}` }))
    .finally(() => reportsRunning.delete(kind));
  reportsRunning.set(kind, made);
  return made;
}

async function makeReport(kind, tabId) {
  const missing = { error: "Report not saved | Reports are saved by Mor's helper, which isn't installed" };
  const tooOld = (version) => ({ error: `Report not saved | Helper ${version} can't save reports: run ${Mor.installer(platformOs)} from the latest release` });
  if (helper.missing) return missing;
  if (!helper.hello) {
    // (started, or starting: which helper it is decides whether it can save a report)
    if (!helper.port) helper.connect();
    for (let waited = 0; !helper.hello && helper.port && waited < HELLO_WAIT_MS; waited += 100) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (helper.missing) return missing;
  }
  // (a helper that hasn't said which it is yet is asked all the same: one too old answers at once that it can't)
  if (helper.hello && Mor.helperOutdated(helper.hello.version, REPORT_HELPER)) return tooOld(helper.hello.version);
  const tab = tabs.get(tabId);
  const state = {
    kind, made: new Date().toString(), mor: browser.runtime.getManifest().version,
    helper: helper.hello ? helper.hello.version : null, firefox: typeof navigator === "undefined" ? null : navigator.userAgent,
    settings: { adblock: settings.adblock, unlock: settings.unlock, filterOn: tab ? filterOn(tab.channel) : null,
      fakeAdSegments, noAdFreeCopies, detailedLog: adLogDetailed },
    tab: tab ? { id: tabId, channel: tab.channel, hevc: tab.hevc, sid: tab.sid, filter: tab.filter, audio: tab.audio,
      unlock: tab.unlock } : null,
    page: tab ? await askPage(tab) : null,
  };
  let lines = [];
  if (kind === "ads") {
    const blocker = blockers.get(tabId);
    state.adblock = blocker ? blocker.snapshot() : null;
    state.playlists = (recentPlaylists.get(tabId) || []).slice();
    lines = adLog.slice();
  }
  const reply = await helper.ask({ type: "report", kind, sid: kind === "music" && tab ? tab.sid : null, state, lines },
    REPORT_WAIT_MS);
  if (reply.error && reply.error.includes("doesn't know 'report'")) {
    return tooOld(helper.hello ? helper.hello.version : helper.lastVersion || "older than 2.0.1");
  }
  if (reply.error) return { error: reply.error.includes(" | ") ? reply.error : `Report not saved | ${reply.error}` };
  return { path: reply.path };
}

// How the page stands now (content/twitch.js), or null when it doesn't answer in time.
function askPage(tab) {
  const id = nextSnapshot++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pageWaiters.delete(id);
      resolve(null);
    }, SNAPSHOT_WAIT_MS);
    pageWaiters.set(id, (data) => { clearTimeout(timer); resolve(data); });
    try {
      tab.port.postMessage({ type: "snapshot", id });
    } catch (error) {
      pageWaiters.delete(id);
      clearTimeout(timer);
      resolve(null);
    }
  });
}

// Starts Twitch's player in the tab again (content/player-restart.js), after an ad break answered with an
// ad-free copy. (An unlocked stream's new list of qualities comes through the VPN again, as any of an unlocked tab.)
function restartPlayer(tabId, blocker) {
  if (blockers.get(tabId) !== blocker) return; // (the tab's ad blocker was dropped since: its retries end here)
  const tab = tabs.get(tabId);
  if (!tab) {
    blocker.restarted(false, "Mor's page script isn't running where this stream plays (a player embedded in another site?)");
    return;
  }
  try {
    tab.port.postMessage({ type: "restart-player" });
  } catch (error) {
    restartAnswered(tabId, false, "the Twitch tab didn't answer");
  }
}

// The tab's answer to restartPlayer.
function restartAnswered(tabId, ok, why, how) {
  const blocker = blockers.get(tabId);
  if (blocker) blocker.restarted(ok, why, how);
}

function blockerFor(tabId) {
  let blocker = blockers.get(tabId);
  if (!blocker) {
    blocker = new MorAdblock.Blocker({ http: adHttpFor(tabId), log: (text) => noteAds(tabId, text),
      changed: () => tellAds(tabId), blocked: () => countBlockedBreak(tabId), detailed: () => adLogDetailed, restart: () => restartPlayer(tabId, blocker),
      pageHeaders: () => gqlHeaders.get(tabId) || {} });
    blockers.set(tabId, blocker);
    // (a request can come in after its tab closed, when nothing would take its blocker away again)
    const made = blocker;
    browser.tabs.get(tabId).catch(() => {
      if (blockers.get(tabId) === made) blockers.delete(tabId);
    });
  }
  return blocker;
}

// The ad blocker's label on the tab's player: its words while an ad break is on, and with the stream held, when
// the ad is over (the page counts down to it).
function tellAds(tabId) {
  const tab = tabs.get(tabId);
  if (!tab) return;
  const blocker = settings.adblock ? blockers.get(tabId) : null;
  const status = blocker ? blocker.status() : null;
  try {
    const shown = status && status.onPlayer;
    tab.port.postMessage({ type: "ads", on: Boolean(settings.adblock), banner: shown ? status.banner : null,
      until: shown ? status.until : 0, endsAt: shown ? status.endsAt : null });
  } catch (error) { /* the page is going away */ }
}

// The ad blocker's own asks (the tokens and playlists of the ad-free streams): without cookies (the login goes as
// the page's own header, pageHeaders), never from the cache, each given up after AD_REQUEST_MS.
const adHttp = {
  async request(url, init, signal) {
    if (noAdFreeCopies) throw new Error("switched off for a test (debugAdNoCopy)");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AD_REQUEST_MS);
    const stop = () => controller.abort();
    if (signal) {
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    }
    try {
      const response = await fetch(url, { ...init, signal: controller.signal, credentials: "omit", cache: "no-store" });
      return { status: response.status, body: await response.text() };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", stop);
    }
  },
  get(url, signal) { return this.request(url, { method: "GET" }, signal); },
  post(url, headers, body, signal) { return this.request(url, { method: "POST", headers, body }, signal); },
};

// The same for one tab: while its video goes through the tunnel, its ad-free copies' playlists and their tokens go
// through it too (proxy above). Each such ask is marked by its own address: a token ask's carries a number of its
// own (Twitch's GQL ignores it), so another tab's ask to the same address at the same moment goes direct; the same
// playlist asked twice is counted, so the first answer doesn't send the second direct.
let tunnelAskNumber = 0;
function adHttpFor(tabId) {
  const through = async (url, ask) => {
    tunnelAsks.set(url, (tunnelAsks.get(url) || 0) + 1);
    try {
      return await ask(url);
    } finally {
      const left = tunnelAsks.get(url) - 1;
      if (left > 0) tunnelAsks.set(url, left);
      else tunnelAsks.delete(url);
    }
  };
  return {
    get(url, signal) {
      if (!vpnTabs.has(tabId) || !/\.(ttvnw|live-video)\.net\//.test(url)) return adHttp.get(url, signal);
      return through(url, (marked) => adHttp.get(marked, signal));
    },
    // (its token too: a token asked from one address and used from another may not be taken)
    post(url, headers, body, signal) {
      if (!vpnTabs.has(tabId)) return adHttp.post(url, headers, body, signal);
      tunnelAskNumber += 1;
      const marked = `${url}${url.includes("?") ? "&" : "?"}mor=${tunnelAskNumber}`;
      return through(marked, (address) => adHttp.post(address, headers, body, signal));
    },
  };
}

// One press of the ad blocker's switch at a time, in the order pressed (two hubs can be open): each is a whole step,
// saved and its stream started again, before the next begins.
let adblockToggles = Promise.resolve();
function toggleAdblock(askedFor) {
  const step = adblockToggles.then(() => switchAdblock(askedFor));
  adblockToggles = step.catch(() => { /* told to the hub that pressed */ });
  return step;
}

async function switchAdblock(askedFor) {
  const was = settings.adblock;
  settings.adblock = !was;
  try {
    await saveSettings();
  } catch (error) {
    settings.adblock = was; // not kept, so not switched: the hub says why
    // (another switch's save may have kept the new value meanwhile: what's kept is put back too)
    saveSettings().catch(() => { /* still not saving: nothing was kept */ });
    throw new Error(`Firefox couldn't save the setting (${error.message})`);
  }
  const own = hubTabId(askedFor);
  // like a quality pick: the stream starts again, so its player gets its playlists one way from the start (the page's
  // own token request, content/token-type.js, told first: it reads the switch at once when the page loads)
  const reloading = tabs.has(own) && tabs.get(own).channel;
  if (reloading) await tellPageSwitch(own, settings.adblock);
  if (!settings.adblock) switchedOff(own);
  if (reloading) await reloaded(own);
}

function switchedOff(own) {
  // (a player in a page that isn't Twitch's has a blocker too, and no entry in tabs)
  for (const [tabId, blocker] of blockers) {
    const reloaded = tabId === own && tabs.has(tabId) && tabs.get(tabId).channel;
    if (!reloaded && blocker.inBreak()) browser.tabs.reload(tabId).catch(() => { /* the tab has closed */ });
  }
  const had = [...blockers.keys()];
  blockers.clear();
  for (const tabId of had) tellAds(tabId);
}

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.debugFakeAd) fakeAdSegments = Number(changes.debugFakeAd.newValue) || 0;
  if (changes.debugAdLog) adLogDetailed = changes.debugAdLog.newValue !== false;
  if (changes.debugAdNoCopy) noAdFreeCopies = Boolean(changes.debugAdNoCopy.newValue);
});

// the hub

function reloadChannelTabs(filter) {
  for (const [tabId, tab] of tabs) if (tab.channel && filter(tabId, tab)) browser.tabs.reload(tabId);
}

// The tab the hub is about: the one it was opened on when that's a Twitch channel; opened anywhere else, the Twitch tab
// Mor is working in (filtering first, then one through the VPN, then any channel), which keeps going in the background.
function hubTabId(tabId) {
  const own = tabs.get(tabId);
  if (own && own.channel) return tabId;
  const channels = [...tabs].filter(([, t]) => t.channel);
  const pick = channels.find(([, t]) => t.sid) || channels.find(([id]) => vpnTabs.has(id)) || channels[0];
  return pick ? pick[0] : tabId;
}

// What the ad blocker says in the hub: of the tab the hub is about, or, when no stream is being read there, of a
// tab whose stream plays on with no channel page open (Twitch's small player in the corner of another page).
function adsStatus(askedFor, tabId) {
  if (!settings.adblock) return null;
  const id = adsTab(askedFor, tabId);
  // (the breaks blocked: since Mor was installed, not in this stream only)
  return blockers.has(id) ? { ...blockers.get(id).status(), breaks: breaksBlocked } : null;
}

// The tab whose ad blocker the hub speaks of (and an ad blocker report is of).
function adsTab(askedFor, tabId = hubTabId(askedFor)) {
  const watching = (id) => blockers.has(id) && blockers.get(id).isWatching();
  // (another tab's only when the hub has no channel page to be about: its other cards are about tabId)
  const channelPage = tabs.has(tabId) && tabs.get(tabId).channel;
  const pick = [askedFor, tabId, ...(channelPage ? [] : blockers.keys())].find(watching);
  return pick != null ? pick : tabId;
}

// The ad blocker's switch, where content/token-type.js reads it in the tab's page (its localStorage; kept there by
// content/token-type-relay.js too, which may be later than a reload). Waits PAGE_SWITCH_WAIT_MS at most.
function tellPageSwitch(tabId, on) {
  const code = on ? 'localStorage.removeItem("mor-adblock-off");' : 'localStorage.setItem("mor-adblock-off", "1");';
  let timer;
  return Promise.race([
    Promise.resolve().then(() => browser.tabs.executeScript(tabId, { code })).catch(() => { /* not a page it can reach */ }),
    new Promise((resolve) => { timer = setTimeout(resolve, PAGE_SWITCH_WAIT_MS); }),
  ]).finally(() => clearTimeout(timer));
}

// Starts a tab's page again, and waits until it has loaded (or RELOAD_WAIT_MS, whichever is first): what asked for it
// isn't answered before, so the next press of its switch can't start the page again while it's still loading.
function reloaded(tabId) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      browser.tabs.onUpdated.removeListener(loaded);
      resolve();
    };
    // (Firefox says "complete" once or twice more for the page being left, before the new load's "loading")
    let loading = false;
    const loaded = (id, change) => {
      if (id !== tabId) return;
      if (change.status === "loading") loading = true;
      else if (change.status === "complete" && loading) done();
    };
    const timer = setTimeout(done, RELOAD_WAIT_MS);
    browser.tabs.onUpdated.addListener(loaded);
    browser.tabs.reload(tabId).catch(done);
  });
}

function guardTab(askedFor, tabId) {
  const id = tabs.has(askedFor) ? askedFor : tabId;
  const tab = tabs.get(id);
  return tab ? { tabId: id, problem: tab.guard || tab.audio || null, note: tab.guardNote || null } : null;
}

async function hubState(askedFor) {
  const tabId = hubTabId(askedFor);
  const tab = tabs.get(tabId);
  let token = null;
  try {
    const info = tabId != null ? await browser.tabs.get(tabId) : null;
    token = await twitchToken(info && info.cookieStoreId);
  } catch (error) { /* the tab is gone */ }
  return {
    os: platformOs,
    tabId,
    helper: { connected: Boolean(helper.port && helper.hello), error: helper.error,
      lastError: Date.now() - helper.lastErrorAt < LAST_ERROR_KEPT_MS ? helper.lastError : null,
      missing: Boolean(helper.missing),
      version: helper.hello ? helper.hello.version : null, tunnel: helper.hello ? helper.hello.tunnel : null,
      javascript: helper.hello ? helper.hello.javascript : null },
    servers: helper.hello ? helper.hello.servers : [],
    inUse: [...vpnTabs.values()].map((v) => v.server)[0] || null,
    unlockOn: settings.unlock,
    adblockOn: settings.adblock,
    ads: adsStatus(askedFor, tabId),
    loggedIn: Boolean(token),
    tab: tab ? { channel: tab.channel, hevc: tab.hevc, filterOn: filterOn(tab.channel), filter: tab.filter,
      audio: tab.audio, unlock: tab.unlock, via: vpnTabs.has(tabId) } : null,
    // the Ear condom's card is about the Twitch tab the hub was opened on (a video, a clip, the stream in the small
    // player), else about the tab the other cards are about
    guard: guardTab(askedFor, tabId),
    now: Date.now(),
  };
}

browser.runtime.onConnect.addListener((port) => {
  if (port.name !== "mor-hub") return;
  helper.hubOpen += 1;
  helper.connect();
  port.onDisconnect.addListener(() => { helper.hubOpen -= 1; helper.touch(); });
});

browser.runtime.onMessage.addListener((message, sender) => {
  switch (message.type) {
    case "media-note": // what Twitch's player did with the stream (content/media-watch.js), for the ad blocker's log
      if (sender && sender.tab && typeof message.text === "string"
        && message.text.startsWith("Page's own stream token asked as")) {
        pageTokens.set(sender.tab.id, Date.now()); // (a new token of the page's own: its player's next ask is a start)
      }
      if (settings.adblock && sender && sender.tab && typeof message.text === "string") {
        noteAds(sender.tab.id, `Player: ${message.text.slice(0, 600)}`);
      }
      return undefined;
    case "starved": // the stream kept running out of video (content/starve-watch.js)
      if (sender && sender.tab) onStarved(sender.tab.id, message, sender.tab.cookieStoreId);
      return undefined;
    case "report":
      return report(message.kind === "music" ? "music" : "ads", message.tabId);
    case "hub-state":
      return hubState(message.tabId);
    case "helper-check": // the setup card's "Check again": the helper may have just been installed
      if (!helper.port) helper.connect();
      return new Promise((resolve) => setTimeout(() => resolve(hubState(message.tabId)), 1500));
    case "toggle-filter": {
      const tab = tabs.get(hubTabId(message.tabId));
      if (!tab || !tab.channel) return Promise.resolve(null);
      return toggleFilter(tab).then(() => hubState(message.tabId));
    }
    case "toggle-unlock":
      settings.unlock = !settings.unlock;
      unlockMemo.clear();
      unlockedReady.clear();
      return saveSettings().then(() => {
        // like a quality pick: the stream starts again, through the tunnel or past it
        if (settings.unlock) reloadChannelTabs((tabId) => tabId === hubTabId(message.tabId));
        else {
          const through = [...vpnTabs.keys()];
          for (const tabId of through) leaveTunnel(tabId);
          stopTunnel(); // (switched off: not kept up for a next channel)
          reloadChannelTabs((tabId) => through.includes(tabId));
        }
        return hubState(message.tabId);
      });
    case "toggle-adblock":
      return toggleAdblock(message.tabId).then(() => hubState(message.tabId));
    case "adblock-log": // what the ad blocker did lately, for problem reports
      return Promise.resolve(adLog.slice());
    case "retry":
      return Promise.resolve(retryFilter(tabs.get(hubTabId(message.tabId))));
    case "servers":
      return helper.askServers({ type: "servers" });
    case "server-add":
      return helper.askServers({ type: "server-add", name: message.name, text: message.text });
    case "server-remove":
      return helper.askServers({ type: "server-remove", name: message.name });
    case "reload-tab":
      return browser.tabs.reload(message.tabId);
    default:
      return undefined;
  }
});

loadSettings();
