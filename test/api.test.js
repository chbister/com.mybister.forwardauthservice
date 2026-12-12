import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadApiConfig, createApiServer, buildMetrics, filterStateForPeers } from "../api.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const silent = { log() {}, warn() {} };
const SECRET = "sync-secret";

function tmpFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "api-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "auth-state.json");
}

function writeState(file, state) {
  fs.writeFileSync(file, JSON.stringify(state));
}

function baseState() {
  return {
    version: 1,
    updatedAt: Date.now(),
    meta: { startedAt: Date.now(), counters: { failed: 12, blocked: 34, banned: 5, successful: 7 } },
    sync: { lastRunAt: Date.now(), peers: { "https://auth-sync-b01.mybister.com": { ok: true, at: Date.now(), merged: 2 } } },
    entries: {},
  };
}

async function startApi(t, config) {
  const app = createApiServer({ config, logger: silent });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => app.server.close(resolve)));
  const { port } = app.server.address();
  return { ...app, base: `http://127.0.0.1:${port}` };
}

function makeConfig(file, overrides = {}) {
  return loadApiConfig({
    BAN_STORE_PATH: file,
    SYNC_SECRET: SECRET,
    HIST_WINDOW_MS: String(DAY),
    ...overrides,
  });
}

test("health endpoint answers without authentication", async (t) => {
  const app = await startApi(t, makeConfig(tmpFile(t)));
  const res = await fetch(`${app.base}/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ok" });
});

test("metrics expose aggregates only – no IP addresses", async (t) => {
  const file = tmpFile(t);
  const now = Date.now();
  const state = baseState();
  state.entries["203.0.113.77"] = {
    fails: [now - 60_000, now - 2 * HOUR],
    blocks: 3,
    bannedUntil: now + HOUR,
    bannedSetAt: now,
    firstSeen: now - DAY,
    lastSeen: now,
    clearedAt: 0,
  };
  writeState(file, state);

  const app = await startApi(t, makeConfig(file));
  const res = await fetch(`${app.base}/metrics`);
  assert.equal(res.status, 200);

  const text = await res.text();
  assert.match(text, /forwardauth_active_bans 1/);
  assert.match(text, /forwardauth_tracked_entries 1/);
  assert.match(text, /forwardauth_fails_last_hour 1/);
  assert.match(text, /forwardauth_fails_last_24h 2/);
  assert.match(text, /forwardauth_failed_total 12/);
  assert.match(text, /forwardauth_blocked_total 34/);
  assert.match(text, /forwardauth_peer_up\{peer="https:\/\/auth-sync-b01\.mybister\.com"\} 1/);
  assert.ok(!text.includes("203.0.113.77"), "metrics must not contain IPs");
});

test("metrics work without a state file", async (t) => {
  const app = await startApi(t, makeConfig(path.join(tmpFile(t), "missing.json")));
  const res = await fetch(`${app.base}/metrics`);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /forwardauth_state_available 0/);
  assert.match(text, /forwardauth_active_bans 0/);
});

test("state requires the sync secret", async (t) => {
  const file = tmpFile(t);
  const now = Date.now();
  const state = baseState();
  state.entries["203.0.113.88"] = {
    fails: [now - 1000],
    blocks: 0,
    bannedUntil: 0,
    bannedSetAt: 0,
    firstSeen: now,
    lastSeen: now,
    clearedAt: 0,
  };
  state.entries["203.0.113.89"] = {
    fails: [now - 40 * HOUR],
    blocks: 0,
    bannedUntil: 0,
    bannedSetAt: 0,
    firstSeen: now - 40 * HOUR,
    lastSeen: now - 40 * HOUR,
    clearedAt: 0,
  };
  writeState(file, state);

  const app = await startApi(t, makeConfig(file));

  const anonymous = await fetch(`${app.base}/state`);
  assert.equal(anonymous.status, 401);

  const wrong = await fetch(`${app.base}/state`, {
    headers: { authorization: "Bearer nope" },
  });
  assert.equal(wrong.status, 401);

  const ok = await fetch(`${app.base}/state`, {
    headers: { authorization: `Bearer ${SECRET}` },
  });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.ok(body.entries["203.0.113.88"], "recent fail must be shared");
  assert.ok(
    !body.entries["203.0.113.89"],
    "stale entry outside the history window is not shared",
  );
});

test("state is refused when no secret is configured", async (t) => {
  const file = tmpFile(t);
  writeState(file, baseState());
  const app = await startApi(t, makeConfig(file, { SYNC_SECRET: "" }));

  const res = await fetch(`${app.base}/state`, {
    headers: { authorization: "Bearer " },
  });
  assert.equal(res.status, 403);
});

test("state answers 503 when the store is unreadable", async (t) => {
  const file = tmpFile(t);
  fs.writeFileSync(file, "{ broken");
  const app = await startApi(t, makeConfig(file));

  const res = await fetch(`${app.base}/state`, {
    headers: { authorization: `Bearer ${SECRET}` },
  });
  assert.equal(res.status, 503);
});

test("there is no write endpoint at all", async (t) => {
  const app = await startApi(t, makeConfig(tmpFile(t)));

  for (const [method, url] of [
    ["POST", "/state"],
    ["DELETE", "/state"],
    ["POST", "/admin/unban"],
    ["PUT", "/admin/unban"],
    ["POST", "/"],
  ]) {
    const res = await fetch(`${app.base}${url}`, {
      method,
      headers: { authorization: `Bearer ${SECRET}` },
    });
    assert.equal(res.status, 404, `${method} ${url} must not exist`);
  }

  const unknown = await fetch(`${app.base}/nope`);
  assert.equal(unknown.status, 404);
});

test("buildMetrics renders counters from a minimal state", () => {
  const text = buildMetrics(null, Date.now());
  assert.match(text, /# TYPE forwardauth_active_bans gauge/);
  assert.match(text, /forwardauth_state_available 0/);
});

test("filterStateForPeers keeps bans, recent fails and tombstones", () => {
  const now = Date.now();
  const state = baseState();
  state.entries = {
    "a": { fails: [], blocks: 5, bannedUntil: now + HOUR, bannedSetAt: now, clearedAt: 0 },
    "b": { fails: [now - HOUR], blocks: 0, bannedUntil: 0, bannedSetAt: 0, clearedAt: 0 },
    "c": { fails: [], blocks: 0, bannedUntil: 0, bannedSetAt: 0, clearedAt: now - 1000 },
    "d": { fails: [], blocks: 9, bannedUntil: 0, bannedSetAt: 0, clearedAt: 0 },
  };

  const filtered = filterStateForPeers(state, now, DAY);
  assert.deepEqual(Object.keys(filtered.entries).sort(), ["a", "b", "c"]);
});
