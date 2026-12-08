// Reconnect-resilience check (task 01a252c9, stage 1).
//
// The runtime channel could fall into a reconnect loop: `connect()` calls
// `disconnect()` on the old phoenix socket, phoenix delivers that socket's
// close asynchronously, after the replacement is installed, and `onClose`
// had no check that the closing socket was still the current one. The stale
// close scheduled another reconnect, whose replaced socket closed late in
// turn, forever. Resetting the backoff on socket open kept the loop at the
// base interval.
//
// Each case drives SuiteClient against a fake phoenix module
// (_fake-phoenix-reconnect.mjs, via _phoenix-reconnect-loader.mjs) with
// node:test fake timers. Every case runs, then the script exits non-zero if
// any failed, so one run lists every failure.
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

function joinOk(socket) {
  socket.lastChannel.joinPush.trigger("ok");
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

function delaysBetween(list) {
  const out = [];
  for (let i = 1; i < list.length; i++) out.push(list[i].createdAt - list[i - 1].createdAt);
  return out;
}

const DOUBLING = [1000, 2000, 4000, 8000, 16000, 30000, 30000];

class CaseFailure extends Error {}
function expect(cond, detail) {
  if (!cond) throw new CaseFailure(detail);
}

const cases = [
  {
    name: "timer-driven reconnect: the replaced socket's close does not schedule another reconnect",
    async run({ client }) {
      client.connect();
      sockets[0].deliverOpen();
      joinOk(sockets[0]);
      sockets[0].deliverClose(); // the server drop
      await step(1000);
      expect(sockets.length === 2, `expected sockets[1] after 1000 ms, have ${sockets.length} sockets`);
      sockets[1].deliverOpen();
      joinOk(sockets[1]);
      const counter = countScheduleReconnect(client);
      sockets[0].deliverClose({ code: 1000, reason: "" }); // the late teardown close
      const extra = counter.calls;
      await step(60000);
      expect(
        extra === 0 && sockets.length === 2,
        `extra scheduleReconnect calls=${extra} (want 0), sockets after 60 s=${sockets.length} (want 2)`,
      );
    },
  },
  {
    name: "one forced drop yields exactly one join over 60 s",
    async run({ client }) {
      FakeSocket.closeOnDisconnect = true;
      FakeSocket.openOnConnect = true;
      FakeChannel.autoJoinOk = true;
      client.connect();
      await flush();
      expect(fake.joins === 1, `expected the first join, have ${fake.joins}`);
      fake.resetJoins();
      sockets[0].deliverClose();
      await step(60000);
      const observed = { joins: fake.joins, sockets: sockets.length };
      expect(
        observed.joins === 1 && observed.sockets === 2,
        `joins over 60 s=${observed.joins} (want 1), sockets=${observed.sockets} (want 2)`,
      );
    },
  },
  {
    name: "replaced socket's error does not schedule a reconnect",
    async run({ client, counts }) {
      client.connect();
      sockets[0].deliverOpen();
      joinOk(sockets[0]);
      sockets[0].deliverClose();
      await step(1000);
      expect(sockets.length === 2, `expected sockets[1] after 1000 ms, have ${sockets.length} sockets`);
      sockets[1].deliverOpen();
      joinOk(sockets[1]);
      const counter = countScheduleReconnect(client);
      const before = counts.onDisconnect;
      sockets[0].deliverError(new Error("late error from the replaced socket"));
      const onDisconnectCalls = counts.onDisconnect - before;
      await step(60000);
      expect(
        onDisconnectCalls === 0 && counter.calls === 0 && sockets.length === 2,
        `onDisconnect calls for the replaced socket's error=${onDisconnectCalls} (want 0), ` +
          `scheduleReconnect calls=${counter.calls} (want 0), sockets=${sockets.length} (want 2)`,
      );
    },
  },
  {
    name: "disconnect() then connect() before the old close lands schedules nothing extra",
    async run({ client }) {
      client.connect();
      sockets[0].deliverOpen();
      joinOk(sockets[0]);
      client.disconnect();
      fake.resetJoins();
      client.connect(); // resets `stopped` to false before the old close arrives
      sockets[0].deliverClose({ code: 1000, reason: "" });
      const timerArmed = client.reconnectTimer !== null;
      await step(60000);
      expect(
        !timerArmed && fake.joins === 1,
        `reconnect timer armed after the old close=${timerArmed} (want false), joins over 60 s=${fake.joins} (want 1)`,
      );
    },
  },
  {
    name: "backoff while the server is down: 1s,2s,4s,8s,16s,30s,30s",
    async run({ client }) {
      client.connect();
      let closed = 0;
      const closeNew = () => {
        while (closed < sockets.length) sockets[closed++].deliverClose();
      };
      closeNew();
      while (sockets.length < DOUBLING.length + 1) {
        await step(100, closeNew);
        expect(Date.now() < 200000, `stalled at ${sockets.length} sockets`);
      }
      const delays = delaysBetween(sockets);
      expect(
        JSON.stringify(delays) === JSON.stringify(DOUBLING),
        `delays=${JSON.stringify(delays)} (want ${JSON.stringify(DOUBLING)})`,
      );
    },
  },
  {
    name: "backoff grows while sockets open but never join, and resets only on a join ok",
    async run({ client }) {
      client.connect();
      let handled = 0;
      // Sockets 0..7 open and close without a join reply; socket 8 opens, gets
      // a join ok, then drops.
      const handleNew = () => {
        while (handled < sockets.length) {
          const s = sockets[handled];
          s.deliverOpen();
          if (handled === DOUBLING.length + 1) joinOk(s);
          s.deliverClose();
          handled += 1;
        }
      };
      handleNew();
      while (sockets.length < DOUBLING.length + 3) {
        await step(100, handleNew);
        expect(Date.now() < 200000, `stalled at ${sockets.length} sockets`);
      }
      const all = delaysBetween(sockets);
      const growth = all.slice(0, DOUBLING.length);
      const afterJoin = all[DOUBLING.length + 1];
      expect(
        JSON.stringify(growth) === JSON.stringify(DOUBLING) && afterJoin === 1000,
        `delays without a join=${JSON.stringify(growth)} (want ${JSON.stringify(DOUBLING)}), ` +
          `delay after a join ok then drop=${afterJoin} (want 1000)`,
      );
    },
  },

  // ── Synchronous close inside disconnect() ─────────────────────────────
  //
  // Depending on the runtime's WebSocket, phoenix may fire the old socket's
  // close INSIDE `disconnect()`. If `this.socket` still points at the old
  // socket at that moment, the identity guard reads it as current and arms a
  // reconnect. Ported from burrow-channel-claude-code 1d5b5e9. This client
  // reconnects only from onClose (a socket error, a refused join and a join
  // timeout do not reconnect here), so the error / refused / timeout cases
  // assert the loop bound (at most one join, at most two sockets over 60 s)
  // rather than exactly one reconnect.
  {
    name: "sync close: socket error with the old socket open does not start a reconnect loop",
    async run({ client }) {
      FakeSocket.closeSyncOnDisconnect = true;
      client.connect();
      sockets[0].deliverOpen();
      joinOk(sockets[0]);
      fake.resetJoins();
      sockets[0].deliverError(new Error("half-open"));
      await step(60000);
      expect(
        fake.joins <= 1 && sockets.length <= 2,
        `joins over 60 s=${fake.joins} (want <= 1), sockets=${sockets.length} (want <= 2)`,
      );
    },
  },
  {
    name: "sync close: refused join with the old socket open does not start a reconnect loop",
    async run({ client }) {
      FakeSocket.closeSyncOnDisconnect = true;
      client.connect();
      sockets[0].deliverOpen();
      fake.resetJoins();
      sockets[0].lastChannel.joinPush.trigger("error", { reason: "refused" });
      FakeChannel.autoJoinOk = true;
      await step(60000);
      expect(
        fake.joins <= 1 && sockets.length <= 2,
        `joins over 60 s=${fake.joins} (want <= 1), sockets=${sockets.length} (want <= 2)`,
      );
    },
  },
  {
    name: "sync close: one socket error (old socket open) yields at most one join over 60 s",
    async run({ client }) {
      FakeSocket.closeSyncOnDisconnect = true;
      FakeChannel.autoJoinOk = true;
      client.connect();
      await flush();
      fake.resetJoins();
      sockets[0].deliverError(new Error("half-open"));
      await step(60000);
      expect(
        fake.joins <= 1 && sockets.length <= 2,
        `joins over 60 s=${fake.joins} (want <= 1), sockets=${sockets.length} (want <= 2)`,
      );
    },
  },
  {
    name: "sync close: join timeout with the socket open yields at most one join over 60 s",
    async run({ client }) {
      FakeSocket.closeSyncOnDisconnect = true;
      client.connect();
      sockets[0].lastChannel.joinPush.trigger("timeout");
      fake.resetJoins();
      FakeChannel.autoJoinOk = true;
      await step(60000);
      expect(
        fake.joins <= 1 && sockets.length <= 2,
        `joins over 60 s=${fake.joins} (want <= 1), sockets=${sockets.length} (want <= 2)`,
      );
    },
  },
  {
    name: "sync close: connect() over a live socket schedules nothing extra",
    async run({ client }) {
      FakeSocket.closeSyncOnDisconnect = true;
      FakeChannel.autoJoinOk = true;
      client.connect();
      await flush();
      fake.resetJoins();
      // `stopped` is false and sockets[0] is open; its close fires in here.
      client.connect();
      await flush();
      const closed = sockets[0].closed;
      const timerArmed = client.reconnectTimer !== null;
      await step(60000);
      expect(
        closed && !timerArmed && fake.joins === 1 && sockets.length === 2,
        `old socket closed=${closed} (want true), reconnect timer armed=${timerArmed} (want false), ` +
          `joins over 60 s=${fake.joins} (want 1), sockets=${sockets.length} (want 2)`,
      );
    },
  },
  {
    name: "sync close: disconnect() fires the close inside the call and schedules nothing",
    async run({ client, counts }) {
      FakeSocket.closeSyncOnDisconnect = true;
      FakeChannel.autoJoinOk = true;
      client.connect();
      await flush();
      const before = counts.onDisconnect;
      client.disconnect();
      const closed = sockets[0].closed;
      const timerArmed = client.reconnectTimer !== null;
      const onDisconnectCalls = counts.onDisconnect - before;
      await step(60000);
      expect(
        closed && !timerArmed && onDisconnectCalls === 0 && sockets.length === 1,
        `old socket closed=${closed} (want true), reconnect timer armed=${timerArmed} (want false), ` +
          `onDisconnect calls=${onDisconnectCalls} (want 0), sockets=${sockets.length} (want 1)`,
      );
    },
  },
];

let failures = 0;
for (const c of cases) {
  fake.reset();
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const ctx = makeClient();
  let error = null;
  silence();
  try {
    await c.run(ctx);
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
    console.log(`ok  ${c.name}`);
  }
}

if (failures > 0) {
  console.log(`\n${failures}/${cases.length} reconnect-resilience case(s) failed`);
  process.exit(1);
}
console.log(`\nreconnect-resilience: ${cases.length}/${cases.length} ok`);
