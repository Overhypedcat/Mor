"use strict";
// Mor's helper through native messaging, with Linux's background service (helper/mor_helper/service.py) behind it.
// Firefox from a snap or from Flathub can't start a native messaging host ("No such native application"), but it
// can open a WebSocket to this computer, where the service starts a helper for each connection. MorHelperPort.open
// gives a port that looks like runtime.connectNative's: native messaging first, and only when Firefox can't start
// the helper does it go to the service, with the messages posted so far, in order. (Native first: a Firefox that
// can start the helper never talks to a local port, which another account on the computer could have taken.)
// eslint-disable-next-line no-unused-vars
const MorHelperPort = (() => {
  const URL = "ws://127.0.0.1:48613/"; // (service.py's PORT)
  const MISSING = /no such native application|not found|manifest/i;

  function event() {
    const listeners = [];
    return {
      addListener: (fn) => listeners.push(fn),
      removeListener: (fn) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
      hasListener: (fn) => listeners.includes(fn),
      fire: (...args) => listeners.slice().forEach((fn) => fn(...args)),
    };
  }

  // open({WebSocket, connectNative}): connectNative() is runtime.connectNative bound to the helper's name
  function open({ WebSocket, connectNative, url = URL }) {
    const port = { onMessage: event(), onDisconnect: event(), error: null };
    let sent = []; // posted to native messaging before it answered: what the service gets if it takes over
    let queue = null; // posted while the socket opens
    let native = null;
    let socket = null;
    let ended = false;

    const end = (error) => {
      if (ended) return;
      ended = true;
      port.error = error || null;
      port.onDisconnect.fire(port);
    };

    const toService = (missing) => {
      native = null;
      queue = sent;
      sent = null;
      try {
        socket = new WebSocket(url);
      } catch (error) {
        end(missing);
        return;
      }
      let opened = false;
      socket.onopen = () => {
        if (ended) return;
        opened = true;
        const waiting = queue;
        queue = null;
        for (const message of waiting) socket.send(JSON.stringify(message));
      };
      socket.onmessage = (event) => {
        if (ended) return;
        let message;
        try {
          message = JSON.parse(event.data);
        } catch (error) {
          return; // (the helper writes JSON only)
        }
        port.onMessage.fire(message);
      };
      // a service that ends after opening: "Mor's helper stopped"; none at all: the helper is missing, as Firefox said
      socket.onclose = () => end(opened ? null : missing);
    };

    port.postMessage = (message) => {
      if (ended) throw new Error("Attempt to postMessage on disconnected port");
      if (native) {
        if (sent) sent.push(message);
        native.postMessage(message);
      } else if (queue) {
        queue.push(message);
      } else {
        socket.send(JSON.stringify(message));
      }
    };

    // (as with Firefox's own ports, letting go doesn't call this side's onDisconnect)
    port.disconnect = () => {
      if (ended) return;
      ended = true;
      queue = null;
      if (native) native.disconnect();
      else if (socket) socket.close();
    };

    try {
      native = connectNative();
    } catch (error) {
      if (!MISSING.test(error.message)) throw error;
      toService({ message: error.message });
      return port;
    }
    native.onMessage.addListener((message) => {
      sent = null; // (the helper is there: nothing to hand over any more)
      port.onMessage.fire(message);
    });
    native.onDisconnect.addListener((p) => {
      if (ended || !native) return;
      const error = p.error || null;
      if (sent && error && MISSING.test(error.message)) toService(error);
      else end(error);
    });
    return port;
  }

  return { open, URL };
})();
