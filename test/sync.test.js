import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createStore } from "../store.js";
import { createSyncer } from "../sync.js";
import { loadConfig, createAuthServer } from "../server.js";
import { loadApiConfig, createApiServer } from "../api.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const silent = { log() {}, warn() {} };
const SECRET = "sync-secret";

function tmpFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "auth-state.json");
}

function makeStore(t, file) {
  const store = createStore({
    filePath: file,
    keepMs: 7 * DAY,
    histWindowMs: DAY,
    logger: silent,
    saveDebounceMs: 1,
  });
  store.load();
  t.after(() => store.flush());
  return store;
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

// Die API-Container der Peers sind der echte Sync-Pfad: readonly Datei + /state.
async function startPeerApi(t, file, secret = SECRET) {
  const app = createApiServer({
    config: loadApiConfig({
      BAN_STORE_PATH: file,
      SYNC_SECRET: secret,
      HIST_WINDOW_MS: String(DAY),
    }),
    logger: silent,
  });
  const base = await listen(app.server);
  t.after(() => new Promise((resolve) => app.server.close(resolve)));
  return base;
}

test("a tombstone stops peer fails from coming back", async (t) => {
  const now = Date.now();
  const ip = "192.0.2.66";

  // Peer (Host A) hat noch Fails fuer die IP.
  const peerStore = makeStore(t, tmpFile(t));
  const peerEntry = peerStore.ensure(ip, now);
  peerEntry.fails = [now - 5_000, now - 60_000];
  peerStore.markDirty();
  peerStore.flush();
  const peerApi = await startPeerApi(t, peerStore.filePath);

  // Lokaler Host (Host B): IP manuell entsperrt -> clearedAt gesetzt.
  const localStore = makeStore(t, tmpFile(t));
  localStore.clearIps([ip], now);

  const syncer = createSyncer({
    store: localStore,
    peers: [peerApi],
    secret: SECRET,
    timeoutMs: 2000,
    logger: silent,
  });

  const results = await syncer.pullOnce();
  assert.equal(results[peerApi].ok, true);
  // Der Tombstone macht den Merge zum No-Op: die Peer-Fails werden verworfen,
  // deshalb aendert sich lokal nichts mehr (0 = "nothing to adopt").
  assert.equal(results[peerApi].merged, 0);

  const entry = localStore.get(ip);
  assert.deepEqual(entry.fails, [], "peer fails before the tombstone are discarded");
  assert.equal(entry.clearedAt, now, "tombstone is preserved");
});

test("bans and fails from a peer are adopted locally", async (t) => {
  const now = Date.now();
  const ip = "192.0.2.77";

  const peerStore = makeStore(t, tmpFile(t));
  const peerEntry = peerStore.ensure(ip, now);
  peerEntry.fails = [now - 1_000, now - 2_000];
  peerEntry.bannedUntil = now + HOUR;
  peerEntry.bannedSetAt = now;
  peerStore.markDirty();
  peerStore.flush();
  const peerApi = await startPeerApi(t, peerStore.filePath);

  const localStore = makeStore(t, tmpFile(t));
  const syncer = createSyncer({
    store: localStore,
    peers: [peerApi],
    secret: SECRET,
    timeoutMs: 2000,
    logger: silent,
  });
  await syncer.pullOnce();

  const entry = localStore.get(ip);
  assert.equal(entry.fails.length, 2);
  assert.equal(entry.bannedUntil, now + HOUR, "peer ban is adopted");
});

test("an unreachable peer fails open – local state stays intact", async (t) => {
  const now = Date.now();
  const localStore = makeStore(t, tmpFile(t));
  const entry = localStore.ensure("192.0.2.88", now);
  entry.fails = [now - 1_000];
  entry.bannedUntil = now + HOUR;
  entry.bannedSetAt = now;

  const syncer = createSyncer({
    store: localStore,
    peers: ["http://127.0.0.1:1"],
    secret: SECRET,
    timeoutMs: 500,
    logger: silent,
  });

  const results = await syncer.pullOnce();
  assert.equal(results["http://127.0.0.1:1"].ok, false);
  assert.ok(results["http://127.0.0.1:1"].error);

  const after = localStore.get("192.0.2.88");
  assert.equal(after.fails.length, 1, "local data is not touched on failure");
  assert.equal(after.bannedUntil, now + HOUR);
});

test("a wrong sync secret is rejected by the peer API", async (t) => {
  const now = Date.now();
  const peerStore = makeStore(t, tmpFile(t));
  peerStore.ensure("192.0.2.99", now).fails = [now - 1_000];
  peerStore.markDirty();
  peerStore.flush();
  const peerApi = await startPeerApi(t, peerStore.filePath, "other-secret");

  const localStore = makeStore(t, tmpFile(t));
  const syncer = createSyncer({
    store: localStore,
    peers: [peerApi],
    secret: SECRET,
    timeoutMs: 2000,
    logger: silent,
  });

  const results = await syncer.pullOnce();
  assert.equal(results[peerApi].ok, false);
  assert.match(results[peerApi].error, /HTTP 401/);
  assert.equal(localStore.allIps().length, 0, "nothing was merged");
});

test("the auth server wires AUTH_PEERS into a working pull loop", async (t) => {
  const now = Date.now();
  const ip = "192.0.2.111";

  // Peer-State ueber die API ausliefern.
  const peerStore = makeStore(t, tmpFile(t));
  peerStore.ensure(ip, now).fails = [now - 1_000];
  peerStore.markDirty();
  peerStore.flush();
  const peerApi = await startPeerApi(t, peerStore.filePath);

  const localFile = tmpFile(t);
  const app = createAuthServer({
    config: loadConfig({
      API_KEY: "k",
      BAN_STORE_PATH: localFile,
      SYNC_SECRET: SECRET,
      AUTH_PEERS: peerApi,
      SYNC_TIMEOUT_MS: "2000",
    }),
    logger: silent,
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    app.store.flush();
    await new Promise((resolve) => app.server.close(resolve));
  });

  const results = await app.syncer.pullOnce();
  assert.equal(results[peerApi].ok, true);
  assert.ok(app.store.get(ip), "peer knowledge is now local");

  // Der Host bannt die IP jetzt auch ohne eigenes Fehlverhalten.
  const res = await fetch(`http://127.0.0.1:${app.server.address().port}/`, {
    method: "POST",
    headers: { "x-api-key": "wrong", "x-forwarded-for": ip },
  });
  assert.equal(res.status, 429, "merged history triggers the ban");
});

test("the own sync host is excluded from the peer list", () => {
  const syncer = createSyncer({
    store: createStore({ filePath: "/tmp/unused-sync.json", keepMs: DAY, histWindowMs: DAY, logger: silent }),
    peers: ["https://auth-sync-b01.mybister.com", "https://auth-sync-b02.mybister.com"],
    selfUrl: "https://auth-sync-b01.mybister.com",
    logger: silent,
  });
  assert.deepEqual(syncer.targets, ["https://auth-sync-b02.mybister.com"]);
});
