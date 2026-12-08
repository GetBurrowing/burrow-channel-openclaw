// Fake `phoenix` module for check-reconnect-resilience.mjs (task 01a252c9).
//
// Ported from the burrow-channel-claude-code reconnect-resilience test
// (PR #33). Every FakeSocket is recorded in `sockets`; its onOpen/onClose/
// onError callbacks are stored so a check can deliver those events by hand,
// late, to a socket the client has already replaced.

export const sockets = [];
// Channel joins attempted across all sockets (see FakeChannel.join).
export let joins = 0;

export function resetJoins() {
  joins = 0;
}

export function reset() {
  sockets.length = 0;
  joins = 0;
  FakeSocket.closeOnDisconnect = false;
  FakeSocket.openOnConnect = false;
  FakeSocket.closeSyncOnDisconnect = false;
  FakeChannel.autoJoinOk = false;
}

export class FakePush {
  constructor() {
    this.handlers = {};
  }
  receive(kind, cb) {
    this.handlers[kind] = cb;
    return this;
  }
  trigger(kind, reason) {
    this.handlers[kind]?.(reason);
  }
}

export class FakeChannel {
  // When set, every join is answered "ok" on a microtask, after the client
  // has chained its `.receive()` handlers.
  static autoJoinOk = false;

  constructor(topic, params) {
    this.topic = topic;
    this.params = params;
    this.joinPush = new FakePush();
    this.bindings = {};
  }
  on(event, cb) {
    (this.bindings[event] ||= []).push(cb);
  }
  // Deliver a channel event to the handlers registered with `on()`.
  trigger(event, payload) {
    for (const cb of this.bindings[event] || []) cb(payload);
  }
  push() {
    return new FakePush();
  }
  join() {
    joins += 1;
    const push = this.joinPush;
    if (FakeChannel.autoJoinOk) queueMicrotask(() => push.trigger("ok"));
    return push;
  }
  leave() {}
}

export class FakeSocket {
  // Models phoenix's async teardown: `disconnect()` delivers this socket's
  // own close callbacks on a later tick (phoenix `teardown` ->
  // `waitForSocketClosed` -> `onConnClose`), i.e. after `connect()` has
  // already installed the replacement socket.
  static closeOnDisconnect = false;
  // Models a server that accepts the WebSocket: `connect()` delivers open on
  // a microtask.
  static openOnConnect = false;
  // Models phoenix where the WebSocket shim closes synchronously (measured
  // under Bun with phoenix 1.8.5): `disconnect()` of an OPEN socket fires its
  // close callbacks inside the call, before `disconnect()` returns. A socket
  // that already closed (a server drop) emits no second close.
  static closeSyncOnDisconnect = false;

  constructor(url, opts) {
    this.url = url;
    this.opts = opts;
    this.createdAt = Date.now();
    this.onOpenCbs = [];
    this.onCloseCbs = [];
    this.onErrorCbs = [];
    this.onMessageCbs = [];
    this.connected = false;
    this.closed = false;
    this.lastChannel = null;
    sockets.push(this);
  }
  channel(topic, params) {
    this.lastChannel = new FakeChannel(topic, params);
    return this.lastChannel;
  }
  onOpen(cb) {
    this.onOpenCbs.push(cb);
  }
  onClose(cb) {
    this.onCloseCbs.push(cb);
  }
  onError(cb) {
    this.onErrorCbs.push(cb);
  }
  onMessage(cb) {
    this.onMessageCbs.push(cb);
  }
  isConnected() {
    return this.connected;
  }
  connect() {
    this.connected = true;
    if (FakeSocket.openOnConnect) queueMicrotask(() => this.deliverOpen());
  }
  disconnect() {
    this.connected = false;
    if (FakeSocket.closeSyncOnDisconnect && !this.closed) {
      this.deliverClose({ code: 1000, reason: "" });
    }
    if (FakeSocket.closeOnDisconnect) {
      setTimeout(() => this.deliverClose({ code: 1000, reason: "" }), 0);
    }
  }
  deliverOpen() {
    for (const cb of this.onOpenCbs) cb();
  }
  // Models one inbound frame (a heartbeat reply, a push): phoenix runs its
  // stateChangeCallbacks.message for every frame it decodes.
  deliverMessage(msg = {}) {
    for (const cb of this.onMessageCbs) cb(msg);
  }
  deliverClose(event = { code: 1006, reason: "" }) {
    // phoenix `isConnected()` (phoenix.mjs 1504) reads the conn readyState,
    // which is CLOSED once the close event has fired.
    this.connected = false;
    this.closed = true;
    for (const cb of this.onCloseCbs) cb(event);
  }
  // Models phoenix 1.8.5 `heartbeatTimeout()` (phoenix.mjs 1386-1397) on a
  // stalled link: `triggerChanError()` (1479) errors every channel, then
  // `teardown()` (1405-1428) calls `conn.close(1000)`. The ws stays CLOSING,
  // so `waitForSocketClosed()` (1441-1447) gives up after its polls, no-ops
  // `conn.onclose` / `conn.onerror` and sets `conn = null`; only phoenix's own
  // reconnect timer is scheduled. `stateChangeCallbacks.close` and `.error`
  // never run, so this delivers NO close and NO error callbacks, now or
  // later. `isConnected()` reads false afterwards (conn is null).
  simulateHeartbeatTimeout() {
    this.lastChannel?.trigger("phx_error");
    this.connected = false;
    this.closed = true;
  }
  deliverError(err = new Error("synthetic socket error")) {
    for (const cb of this.onErrorCbs) cb(err);
  }
}

export { FakeSocket as Socket };
