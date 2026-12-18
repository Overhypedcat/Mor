"use strict";
// The helper over Linux's background service, with native messaging behind it (background/helper-port.js).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function load() {
  const context = { JSON, Error };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../background/helper-port.js"), "utf8") + "\nthis.MorHelperPort = MorHelperPort;", context);
  return context.MorHelperPort;
}

function event() {
  const ls = [];
  return { addListener: (f) => ls.push(f), fire: (...a) => ls.slice().forEach((f) => f(...a)) };
}

// a WebSocket that the test opens, answers or refuses
function sockets() {
  const made = [];
  class FakeSocket {
    constructor(url) { this.url = url; this.sent = []; this.closed = false; made.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; }
  }
  return { FakeSocket, made };
}

function natives({ missing = false } = {}) {
  const made = [];
  const connect = () => {
    const port = { onMessage: event(), onDisconnect: event(), posted: [], disconnected: false,
      postMessage(m) { this.posted.push(m); }, disconnect() { this.disconnected = true; } };
    made.push(port);
    if (missing) setTimeout(() => port.onDisconnect.fire({ error: { message: "No such native application mor_helper" } }), 1);
    return port;
  };
  return { connect, made };
}

const MISSING = "No such native application mor_helper";

test("Firefox that can start the helper: native messaging only, no local port is touched", () => {
  const P = load();
  const { FakeSocket, made } = sockets();
  const n = natives();
  const port = P.open({ WebSocket: FakeSocket, connectNative: n.connect });
  const got = [];
  port.onMessage.addListener((m) => got.push(m));
  port.postMessage({ type: "hello" });
  n.made[0].onMessage.fire({ type: "hello", version: "2.5.0" });
  port.postMessage({ type: "servers" });
  assert.deepStrictEqual(n.made[0].posted.map((m) => m.type), ["hello", "servers"]);
  assert.strictEqual(got.length, 1);
  assert.strictEqual(made.length, 0);
});

test("Firefox that can't start it (snap, Flathub): the service gets the same messages, in order", async () => {
  const P = load();
  const { FakeSocket, made } = sockets();
  const n = natives({ missing: true });
  const port = P.open({ WebSocket: FakeSocket, connectNative: n.connect });
  const got = [];
  const ended = [];
  port.onMessage.addListener((m) => got.push(m));
  port.onDisconnect.addListener(() => ended.push(1));
  port.postMessage({ type: "hello" });
  port.postMessage({ type: "servers" });
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(made[0].url, "ws://127.0.0.1:48613/");
  port.postMessage({ type: "unlock" });
  made[0].onopen();
  port.postMessage({ type: "heard" });
  assert.deepStrictEqual(made[0].sent.map((m) => m.type), ["hello", "servers", "unlock", "heard"]);
  made[0].onmessage({ data: JSON.stringify({ type: "hello", version: "2.5.0" }) });
  assert.strictEqual(got.length, 1);
  assert.deepStrictEqual(ended, []);
});

test("a connectNative that throws 'missing' goes to the service at once", () => {
  const P = load();
  const { FakeSocket, made } = sockets();
  const port = P.open({ WebSocket: FakeSocket, connectNative: () => { throw new Error(MISSING); } });
  port.postMessage({ type: "hello" });
  made[0].onopen();
  assert.deepStrictEqual(made[0].sent, [{ type: "hello" }]);
});

test("no service either: the port ends with Firefox's 'missing', once", async () => {
  const P = load();
  const { FakeSocket, made } = sockets();
  const port = P.open({ WebSocket: FakeSocket, connectNative: natives({ missing: true }).connect });
  const ended = [];
  port.onDisconnect.addListener((p) => ended.push(p.error && p.error.message));
  port.postMessage({ type: "hello" });
  await new Promise((r) => setTimeout(r, 5));
  made[0].onclose({ code: 1006 });
  made[0].onclose({ code: 1006 });
  assert.deepStrictEqual(ended, [MISSING]);
  assert.throws(() => port.postMessage({ type: "x" }));
});

test("a helper that stops (not missing) ends the port, and no local port is tried", () => {
  const P = load();
  const { FakeSocket, made } = sockets();
  const n = natives();
  const port = P.open({ WebSocket: FakeSocket, connectNative: n.connect });
  const ended = [];
  port.onDisconnect.addListener((p) => ended.push(p.error && p.error.message));
  port.postMessage({ type: "hello" });
  n.made[0].onDisconnect.fire({ error: { message: "An unexpected error occurred" } });
  assert.deepStrictEqual(ended, ["An unexpected error occurred"]);
  assert.strictEqual(made.length, 0);
});

test("a service helper that ends after opening ends the port with no error (it stopped)", async () => {
  const P = load();
  const { FakeSocket, made } = sockets();
  const port = P.open({ WebSocket: FakeSocket, connectNative: natives({ missing: true }).connect });
  const ended = [];
  port.onDisconnect.addListener((p) => ended.push(p.error));
  await new Promise((r) => setTimeout(r, 5));
  made[0].onopen();
  made[0].onclose({});
  assert.deepStrictEqual(ended, [null]);
});

test("letting the port go closes the socket, without calling its own onDisconnect", async () => {
  const P = load();
  const { FakeSocket, made } = sockets();
  const port = P.open({ WebSocket: FakeSocket, connectNative: natives({ missing: true }).connect });
  const ended = [];
  port.onDisconnect.addListener(() => ended.push(1));
  await new Promise((r) => setTimeout(r, 5));
  made[0].onopen();
  port.disconnect();
  made[0].onclose({});
  assert.strictEqual(made[0].closed, true);
  assert.deepStrictEqual(ended, []);
});
