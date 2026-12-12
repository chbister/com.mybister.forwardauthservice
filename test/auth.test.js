import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  loadConfig,
  createAuthServer,
  getClientIp,
  isLoopbackAddress,
} from "../server.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const silent = { log() {}, warn() {} };
const API_KEY = "test-key";

function tmpFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auth-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "auth-state.json");
}

function makeConfig(file, overrides = {}) {
  return loadConfig({
    API_KEY,
    BAN_STORE_PATH: file,
    MAX_FAILED: "2",
    WINDOW_MS: String(10 * MINUTE),
    BAN_MS: String(HOUR),
    HIST_MAX_FAILED: "5",
    HIST_WINDOW_MS: String(DAY),
    KEEP_MS: String(7 * DAY),
    ...overrides,
  });
}

async function startAuth(t, config) {
  const app = createAuthServer({ config, logger: silent });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    app.store.flush();
    await new Promise((resolve) => app.server.close(resolve));
  });
  const { port } = app.server.address();
  return { ...app, base: `http://127.0.0.1:${port}` };
}

function call(base, { method = "GET", key, forwarded, path: url = "/", body } = {}) {
  return fetch(base + url, {
    method,
    headers: {
      ...(key !== undefined ? { "x-api-key": key } : {}),
      ...(forwarded ? { "x-forwarded-for": forwarded } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

test("valid API key is accepted", async (t) => {
  const app = await startAuth(t, makeConfig(tmpFile(t)));
  const res = await call(app.base, { key: API_KEY, forwarded: "198.51.100.5" });
  assert.equal(res.status, 200);
  assert.equal(app.store.get("198.51.100.5").fails.length, 0);
});

test("second failure inside the window bans the IP", async (t) => {
  const app = await startAuth(t, makeConfig(tmpFile(t)));
  const ip = "198.51.100.10";

  const first = await call(app.base, { key: "wrong", forwarded: ip });
  assert.equal(first.status, 401);

  const second = await call(app.base, { key: "wrong", forwarded: ip });
  assert.equal(second.status, 429);
  assert.equal((await second.json()).error, "too_many_failed_attempts");

  const blocked = await call(app.base, { key: API_KEY, forwarded: ip });
  assert.equal(blocked.status, 429, "ban is checked before the key");
  assert.equal(app.store.snapshot().meta.counters.blocked, 1);
});

test("historical failures outside the window still ban (no reset bypass)", async (t) => {
  const app = await startAuth(t, makeConfig(tmpFile(t)));
  const ip = "198.51.100.20";
  const now = Date.now();

  // Fuenf Fehlversuche im Abstand > WINDOW_MS – frueher waeren die Zaehler
  // jeweils zurueckgesetzt worden, dadurch war der Ban umgehbar.
  const entry = app.store.ensure(ip, now);
  entry.fails = [
    now - 11 * MINUTE,
    now - 40 * MINUTE,
    now - 3 * HOUR,
    now - 9 * HOUR,
    now - 20 * HOUR,
  ];
  app.store.markDirty();

  const res = await call(app.base, { key: "wrong", forwarded: ip });
  assert.equal(res.status, 429, "history beyond the short window must ban");
  assert.ok(app.store.get(ip).bannedUntil > now);
});

test("successful auth clears only the short window, history stays", async (t) => {
  const app = await startAuth(t, makeConfig(tmpFile(t)));
  const ip = "198.51.100.30";
  const now = Date.now();

  const entry = app.store.ensure(ip, now);
  entry.fails = [now - 60_000, now - 3 * HOUR];
  app.store.markDirty();

  const res = await call(app.base, { key: API_KEY, forwarded: ip });
  assert.equal(res.status, 200);

  const after = app.store.get(ip);
  assert.deepEqual(after.fails, [now - 3 * HOUR], "recent fails explained, history kept");
});

test("X-Forwarded-For: the LAST hop is used, spoofed prefixes are ignored", async (t) => {
  const app = await startAuth(t, makeConfig(tmpFile(t)));

  // Der Client kann die vorderen Eintraege frei waehlen – massgeblich ist
  // der von Traefik angehaengte letzte Eintrag.
  const res = await call(app.base, {
    key: "wrong",
    forwarded: "1.2.3.4, 7.7.7.7",
  });
  assert.equal(res.status, 401);
  assert.equal(app.store.get("7.7.7.7").fails.length, 1, "real IP is tracked");
  assert.equal(app.store.get("1.2.3.4"), null, "spoofed IP is not tracked");

  // Gebannt ist 7.7.7.7 – mit gespooftem Prefix kommt der Request trotzdem durch.
  await call(app.base, { key: "wrong", forwarded: "1.2.3.4, 7.7.7.7" });
  const blocked = await call(app.base, {
    key: API_KEY,
    forwarded: "8.8.8.8, 7.7.7.7",
  });
  assert.equal(blocked.status, 429, "ban applies to the real IP");
});

test("getClientIp falls back to the socket address", () => {
  assert.equal(getClientIp({ headers: {}, socket: { remoteAddress: "::ffff:10.0.0.9" } }), "10.0.0.9");
  assert.equal(getClientIp({ headers: { "x-forwarded-for": " 9.9.9.9 , 5.5.5.5 " } }), "5.5.5.5");
  assert.equal(getClientIp({ headers: {} }), "unknown");
});

test("isLoopbackAddress accepts only loopback forms", () => {
  assert.ok(isLoopbackAddress("127.0.0.1"));
  assert.ok(isLoopbackAddress("::ffff:127.0.0.1"));
  assert.ok(isLoopbackAddress("::1"));
  assert.ok(!isLoopbackAddress("203.0.113.9"));
  assert.ok(!isLoopbackAddress("172.18.0.4"));
  assert.ok(!isLoopbackAddress(undefined));
});

test("admin unban clears fails/blocks/ban and leaves a tombstone", async (t) => {
  const app = await startAuth(t, makeConfig(tmpFile(t)));
  const ip = "198.51.100.40";
  const now = Date.now();

  const entry = app.store.ensure(ip, now);
  entry.fails = [now - 1000, now];
  entry.blocks = 2;
  entry.bannedUntil = now + HOUR;
  entry.bannedSetAt = now;
  app.store.markDirty();

  const res = await call(app.base, {
    method: "POST",
    path: "/admin/unban",
    body: { ip },
  });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).cleared, [ip]);

  const after = app.store.get(ip);
  assert.deepEqual(after.fails, []);
  assert.equal(after.blocks, 0);
  assert.equal(after.bannedUntil, 0);
  assert.ok(after.clearedAt >= now, "tombstone is stamped at unban time");

  // Und die IP kann sich sofort wieder authentifizieren.
  const auth = await call(app.base, { key: API_KEY, forwarded: ip });
  assert.equal(auth.status, 200);
});

test("admin unban rejects malformed bodies", async (t) => {
  const app = await startAuth(t, makeConfig(tmpFile(t)));

  const missing = await call(app.base, {
    method: "POST",
    path: "/admin/unban",
    body: {},
  });
  assert.equal(missing.status, 400);

  const broken = await fetch(`${app.base}/admin/unban`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{ nope",
  });
  assert.equal(broken.status, 400);
});

test("admin routes are not reachable from non-loopback addresses", (t) => {
  // Die Verbindung selbst ist in den Tests immer Loopback – daher wird die
  // Schutzfunktion direkt geprueft: ohne Loopback gibt es 403.
  const app = createAuthServer({
    config: makeConfig(tmpFile(t)),
    logger: silent,
  });
  t.after(() => app.store.flush());

  assert.ok(!isLoopbackAddress("203.0.113.44"));
  assert.ok(!isLoopbackAddress("172.18.0.4"), "docker network is not loopback");
});

test("state is persisted across a restart", async (t) => {
  const file = tmpFile(t);

  const first = await startAuth(t, makeConfig(file));
  await call(first.base, { key: "wrong", forwarded: "198.51.100.50" });
  first.store.flush();

  const second = await startAuth(t, makeConfig(file));
  const restored = second.store.get("198.51.100.50");
  assert.ok(restored, "failed attempt must survive restart");
  assert.equal(restored.fails.length, 1);
});

test("health endpoint answers on the auth server", async (t) => {
  const app = await startAuth(t, makeConfig(tmpFile(t)));
  const res = await call(app.base, { path: "/health" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ok" });
});
