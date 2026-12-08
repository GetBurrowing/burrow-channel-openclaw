// Heartbeat-timeout check (task 01a25309, stage 1).
//
// When phoenix's heartbeat times out on a stalled link, phoenix 1.8.5 tears
// the socket down without running the close or error callbacks (it no-ops
// `conn.onclose` first; phoenix.mjs 1386-1448) and only schedules its own
// reconnect timer, which this client disables. The client's onClose never
// runs, nothing schedules a reconnect, and the runtime goes silent for good.
// The same silence follows a half-open link that stays "connected" but
// carries no traffic.
//
// Each case drives SuiteClient against the fake phoenix module
// (_fake-phoenix-reconnect.mjs, via _phoenix-reconnect-loader.mjs) with
// node:test fake timers, setInterval included. "Healthy" means the server
// answers heartbeats: the check calls `deliverMessage()` on a connected socket
// every 30 000 ms, as phoenix heartbeat replies do. Every case runs, then the
// script exits non-zero if any failed, so one run lists every failure.
//
// Loads the COMPILED file from dist/. Run `npm run build` first.

import path from "node:path";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { register } from "node:module";
import { mock } from "node:test";

const repoRoot = path.resolve(new URL("..", import.meta.url).pathname);
const compiled = path.join(repoRoot, "dist", "src", "suite-client.js");
const fakePath = path.join(repoRoot, "scripts", "_fake-phoenix-reconnect.mjs");

if (!existsSync(compiled)) {
  console.error(`Missing ${compiled}. Run \`npm run build\` first.`);
  process.exit(1);
}

// Register the loader BEFORE importing the compiled client.
register("./_phoenix-reconnect-loader.mjs", import.meta.url);

const { SuiteClient } = await import(pathToFileURL(compiled).href);
const fake = await import(pathToFileURL(fakePath).href);
const { sockets, FakeSocket, FakeChannel } = fake;

// Keep the client's own logging out of the result lines.
const quiet = { log: console.log, warn: console.warn, error: console.error };
function silence() {
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
}
function unsilence() {
  Object.assign(console, quiet);
}

function makeClient() {
  const counts = { onDisconnect: 0 };
  const client = new SuiteClient(
    {
      url: "ws://localhost/socket",
      runtimeId: "test-runtime",
      token: "test-token",
      autoJoinSpaces: [],
      reconnectIntervalMs: 1000,
      maxReconnectIntervalMs: 30000,
    },
    {
      onAttention: () => {},
      onToolResult: () => {},
      onDisconnect: () => {
        counts.onDisconnect += 1;
      },
    },
  );
  return { client, counts };
}

async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

// Advance fake time in 100 ms ticks, flushing microtasks between ticks.
async function step(ms, onTick) {
  for (let t = 0; t < ms; t += 100) {
    mock.timers.tick(100);
    await flush();
    if (onTick) await onTick();
  }
}

const HEARTBEAT_MS = 30000;
// The client's base reconnect delay (reconnectIntervalMs in makeClient). The
// backoff resets to it on a join ok, so a reconnect scheduled at time T
// creates its socket at T + BASE_BACKOFF_MS.
const BASE_BACKOFF_MS = 1000;
// H3: a watchdog ticking every 30 s with a 120 s stale threshold detects a
// silent link on the first tick past 120 s, i.e. by 150 s; the socket is then
// created one base backoff later.
const H3_MAX_MS = 150000 + BASE_BACKOFF_MS;

// Returns an onTick that answers heartbeats on every connected socket
// accepted by `which(index)`, every HEARTBEAT_MS from that socket's creation.
function healthy(which = () => true) {
  const lastBeat = new Map();
  return () => {
    sockets.forEach((s, i) => {
      if (!s.connected || !which(i)) return;
      const last = lastBeat.get(s) ?? s.createdAt;
      if (Date.now() - last >= HEARTBEAT_MS) {
        s.deliverMessage({ event: "phx_reply", topic: "phoenix", payload: { status: "ok" } });
        lastBeat.set(s, Date.now());
      }
    });
  };
}

function countScheduleReconnect(client) {
  const counter = { calls: 0 };
  const original = client.scheduleReconnect.bind(client);
  client.scheduleReconnect = (...args) => {
    counter.calls += 1;
    return original(...args);
  };
  return counter;
}

class CaseFailure extends Error {}
function expect(cond, detail) {
  if (!cond) throw new CaseFailure(detail);
}

// Connect with a server that accepts and joins, then fire phoenix's
// heartbeat-timeout teardown on the first socket and step 60 s. The sockets
// created after the first answer heartbeats. Shared by H1 and H2.
async function heartbeatTimeoutThenStep60s(client) {
  FakeSocket.openOnConnect = true;
  FakeChannel.autoJoinOk = true;
  client.connect();
  await flush();
  expect(fake.joins === 1, `expected the first join, have ${fake.joins}`);
  fake.resetJoins();
  const counter = countScheduleReconnect(client);
  const timeoutAt = Date.now();
  sockets[0].simulateHeartbeatTimeout();
  await step(60000, healthy((i) => i >= 1));
  const delayMs = sockets[1] ? sockets[1].createdAt - timeoutAt : null;
  return { counter, timeoutAt, delayMs };
}

const cases = [
  {
    name: "H1 heartbeat-timeout teardown with no close delivered: exactly one reconnect within 60 s",
    async run({ client }) {
      const { counter, delayMs } = await heartbeatTimeoutThenStep60s(client);
      const observed = {
        sockets: sockets.length,
        joins: fake.joins,
        scheduleReconnect: counter.calls,
        delayMs,
      };
      expect(
        observed.sockets === 2 && observed.joins === 1 && observed.scheduleReconnect === 1,
        `sockets=${observed.sockets} (want 2), joins=${observed.joins} (want 1), ` +
          `scheduleReconnect calls=${observed.scheduleReconnect} (want 1), ` +
          `timeout-to-reconnect ms=${observed.delayMs}`,
      );
      return `timeout-to-reconnect ${delayMs} ms`;
    },
  },
  {
    name: "H2 after the heartbeat-timeout reconnect the join count stays flat for 5 min",
    async run({ client }) {
      await heartbeatTimeoutThenStep60s(client);
      expect(
        sockets.length === 2 && fake.joins === 1,
        `after the 60 s setup: sockets=${sockets.length} (want 2), joins=${fake.joins} (want 1)`,
      );
      await step(300000, healthy((i) => i >= 1));
      expect(
        sockets.length === 2 && fake.joins === 1,
        `after 5 more min: sockets=${sockets.length} (want 2), joins=${fake.joins} (want 1)`,
      );
    },
  },
  {
    name: "H3 half-open: connected but silent past 120 s forces one reconnect",
    async run({ client }) {
      FakeSocket.openOnConnect = true;
      FakeChannel.autoJoinOk = true;
      client.connect();
      await flush();
      expect(fake.joins === 1, `expected the first join, have ${fake.joins}`);
      const lastTrafficAt = Date.now(); // the join ok
      fake.resetJoins();
      // sockets[0] stays connected and never receives a frame.
      await step(180000, healthy((i) => i >= 1));
      const sinceTraffic = sockets[1] ? sockets[1].createdAt - lastTrafficAt : null;
      expect(
        sockets.length === 2 &&
          sinceTraffic !== null &&
          sinceTraffic > 120000 &&
          sinceTraffic <= H3_MAX_MS &&
          fake.joins === 1,
        `sockets by 180 s=${sockets.length} (want 2), ` +
          `ms from last traffic to sockets[1]=${sinceTraffic} (want >120000 and <=${H3_MAX_MS}), ` +
          `joins=${fake.joins} (want 1)`,
      );
      return `silence-to-reconnect ${sinceTraffic} ms`;
    },
  },
  {
    name: "H4 a healthy socket is never torn down: 0 reconnects over 5 min",
    async run({ client }) {
      FakeSocket.openOnConnect = true;
      FakeChannel.autoJoinOk = true;
      client.connect();
      await flush();
      const counter = countScheduleReconnect(client);
      await step(300000, healthy());
      expect(
        sockets.length === 1 && counter.calls === 0,
        `sockets=${sockets.length} (want 1), scheduleReconnect calls=${counter.calls} (want 0)`,
      );
    },
  },
  {
    name: "H5 disconnect() stops detection: no socket created after a deliberate disconnect",
    async run({ client }) {
      FakeSocket.openOnConnect = true;
      FakeChannel.autoJoinOk = true;
      client.connect();
      await flush();
      client.disconnect();
      sockets[0].simulateHeartbeatTimeout();
      await step(300000);
      expect(sockets.length === 1, `sockets=${sockets.length} (want 1)`);
    },
  },
  {
    name: "H6 a close plus a later watchdog tick arms one reconnect",
    async run({ client }) {
      FakeSocket.openOnConnect = true;
      FakeChannel.autoJoinOk = true;
      client.connect();
      await flush();
      expect(fake.joins === 1, `expected the first join, have ${fake.joins}`);
      fake.resetJoins();
      sockets[0].deliverClose();
      await step(60000, healthy((i) => i >= 1));
      expect(
        sockets.length === 2 && fake.joins === 1,
        `sockets=${sockets.length} (want 2), joins=${fake.joins} (want 1)`,
      );
    },
  },
];

let failures = 0;
for (const c of cases) {
  fake.reset();
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 0 });
  const ctx = makeClient();
  let error = null;
  let note = null;
  silence();
  try {
    note = await c.run(ctx);
  } catch (err) {
    error = err;
  } finally {
    try {
      ctx.client.disconnect();
    } catch {}
    mock.timers.reset();
    unsilence();
  }
  if (error) {
    failures += 1;
    const detail = error instanceof CaseFailure ? error.message : error?.stack || String(error);
    console.log(`FAIL ${c.name}: ${detail}`);
  } else {
    console.log(`ok  ${c.name}${note ? ` (${note})` : ""}`);
  }
}

if (failures > 0) {
  console.log(`\n${failures}/${cases.length} heartbeat-timeout case(s) failed`);
  process.exit(1);
}
console.log(`\nheartbeat-timeout: ${cases.length}/${cases.length} ok`);
