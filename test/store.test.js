import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createStore, mergeEntry, readStateFile, normalizeEntry } from "../store.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const silent = { log() {}, warn() {} };

function tmpFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "store-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "auth-state.json");
}

function makeStore(t, file, overrides = {}) {
  const store = createStore({
    filePath: file,
    keepMs: 7 * DAY,
    histWindowMs: DAY,
    logger: silent,
    saveDebounceMs: 1,
    ...overrides,
  });
  store.load();
  t.after(() => store.flush());
  return store;
}

test("state survives a restart (bans are persisted)", async (t) => {
  const file = tmpFile(t);
  const now = Date.now();

  const store = makeStore(t, file);
  const entry = store.ensure("203.0.113.7", now);
  entry.fails.push(now - 1000, now);
  entry.bannedUntil = now + HOUR;
  entry.bannedSetAt = now;
  store.markDirty();
  store.flush();

  const reloaded = readStateFile(file, silent);
  assert.ok(reloaded, "state file must be readable after restart");
  const restored = reloaded.entries["203.0.113.7"];
  assert.equal(restored.fails.length, 2);
  assert.equal(restored.bannedUntil, now + HOUR);
  assert.equal(restored.bannedSetAt, now);
});

test("corrupt state file is backed up instead of crashing", (t) => {
  const file = tmpFile(t);
  fs.writeFileSync(file, "{ this is not json");

  const store = makeStore(t, file);
  assert.deepEqual(store.allIps(), []);
  assert.ok(fs.existsSync(`${file}.bak`), "backup file must exist");
});

test("cleanup drops expired entries but keeps active bans", (t) => {
  const file = tmpFile(t);
  const now = Date.now();
  const store = makeStore(t, file);

  const banned = store.ensure("198.51.100.1", now);
  banned.lastSeen = now - 30 * DAY;
  banned.bannedUntil = now + HOUR;
  banned.bannedSetAt = now;

  const stale = store.ensure("198.51.100.2", now);
  stale.lastSeen = now - 30 * DAY;
  stale.blocks = 4;

  const fresh = store.ensure("198.51.100.3", now);
  fresh.fails.push(now - 60_000);

  store.cleanup(now);

  assert.ok(store.get("198.51.100.1"), "active ban must survive cleanup");
  assert.equal(store.get("198.51.100.2"), null, "stale entry must be dropped");
  assert.ok(store.get("198.51.100.3"), "recent activity must survive cleanup");
});

test("clearIps empties counters and leaves a tombstone", (t) => {
  const file = tmpFile(t);
  const now = Date.now();
  const store = makeStore(t, file);

  const entry = store.ensure("192.0.2.10", now);
  entry.fails = [now - 5000, now];
  entry.blocks = 3;
  entry.bannedUntil = now + HOUR;
  entry.bannedSetAt = now;

  const cleared = store.clearIps(["192.0.2.10"], now);

  assert.deepEqual(cleared, ["192.0.2.10"]);
  const after = store.get("192.0.2.10");
  assert.deepEqual(after.fails, []);
  assert.equal(after.blocks, 0);
  assert.equal(after.bannedUntil, 0);
  assert.equal(after.clearedAt, now, "tombstone must be set");
});

test("clearIps creates a tombstone for unknown IPs (peer knowledge)", (t) => {
  const file = tmpFile(t);
  const now = Date.now();
  const store = makeStore(t, file);

  store.clearIps(["192.0.2.99"], now);

  const entry = store.get("192.0.2.99");
  assert.ok(entry, "tombstone entry must exist even without local knowledge");
  assert.equal(entry.clearedAt, now);
});

test("mergeEntry: clearedAt tombstone discards older fails and bans", () => {
  const now = Date.now();
  const histWindowMs = DAY;

  const merged = mergeEntry(
    { fails: [now - 60_000], blocks: 2, bannedUntil: now + HOUR, bannedSetAt: now - 60_000, clearedAt: now },
    { fails: [now - 120_000, now - 60_000], blocks: 9, bannedUntil: now + HOUR, bannedSetAt: now - 300_000 },
    now,
    histWindowMs,
  );

  assert.deepEqual(merged.fails, [], "fails before clearedAt must be discarded");
  assert.equal(merged.bannedUntil, 0, "ban before clearedAt must be discarded");
  assert.equal(merged.clearedAt, now);
  assert.equal(merged.blocks, 2, "blocks stay local");
});

test("mergeEntry: newer ban wins, expired bans are dropped", () => {
  const now = Date.now();

  const newer = mergeEntry(
    { fails: [], bannedUntil: now + 1000, bannedSetAt: now - 5000, clearedAt: 0 },
    { fails: [], bannedUntil: now + 5000, bannedSetAt: now - 1000, clearedAt: 0 },
    now,
    DAY,
  );
  assert.equal(newer.bannedUntil, now + 5000, "the newer ban wins");

  const expired = mergeEntry(
    { fails: [], bannedUntil: now - 1000, bannedSetAt: now - HOUR, clearedAt: 0 },
    null,
    now,
    DAY,
  );
  assert.equal(expired.bannedUntil, 0, "expired ban must not be resurrected");
});

test("mergeEntry: unions fails, keeps them ordered and window-limited", () => {
  const now = Date.now();

  const merged = mergeEntry(
    { fails: [now - 3 * HOUR], clearedAt: 0 },
    { fails: [now - HOUR, now - 3 * HOUR, now - 40 * HOUR] },
    now,
    DAY,
  );

  assert.deepEqual(merged.fails, [now - 3 * HOUR, now - HOUR]);
});

test("mergeRemote only changes entries that differ", (t) => {
  const file = tmpFile(t);
  const now = Date.now();
  const store = makeStore(t, file);

  const remote = {
    entries: {
      "203.0.113.50": normalizeEntry({ fails: [now - 1000] }),
    },
  };

  assert.equal(store.mergeRemote(remote, now), 1, "first merge changes state");
  assert.equal(store.mergeRemote(remote, now), 0, "second merge is a no-op");
  assert.equal(store.get("203.0.113.50").fails.length, 1);
});

test("mergeRemote ignores malformed payloads", (t) => {
  const file = tmpFile(t);
  const store = makeStore(t, file);

  assert.equal(store.mergeRemote(null, Date.now()), 0);
  assert.equal(store.mergeRemote({}, Date.now()), 0);
  assert.equal(store.mergeRemote("nope", Date.now()), 0);
});
