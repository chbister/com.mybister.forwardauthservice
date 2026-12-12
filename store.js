// Persistenz des Auth-States (Bans, Fails, Blocks, Tombstones).
//
// Design:
//   * Eine JSON-Datei, atomar geschrieben (tmp + rename), debounced.
//   * Der laufende Auth-Prozess ist der EINZIGE Schreiber; der API-Container
//     hingt die Datei nur readonly ein und liest sie pro Request frisch.
//   * Jeder Eintrag kann ein "clearedAt"-Tombstone tragen: alles mit
//     Zeitstempel <= clearedAt wird beim Merge verworfen. Dadurch verteilt
//     sich eine manuelle Entspernung ueber den Pull-Sync auf alle Peers.
//
// Keine Secrets in dieser Datei – nur IPs, Zeitstempel und Zaehler.

import fs from "node:fs";
import path from "node:path";

export const STORE_VERSION = 1;

export function emptyState() {
  return {
    version: STORE_VERSION,
    updatedAt: 0,
    meta: {
      startedAt: Date.now(),
      counters: { failed: 0, blocked: 0, banned: 0, successful: 0 },
    },
    sync: { lastRunAt: 0, peers: {} },
    entries: {},
  };
}

export function normalizeEntry(raw) {
  const e = raw && typeof raw === "object" ? raw : {};
  return {
    fails: Array.isArray(e.fails)
      ? e.fails.filter((t) => typeof t === "number" && Number.isFinite(t))
      : [],
    blocks: Number.isFinite(e.blocks) ? e.blocks : 0,
    bannedUntil: Number.isFinite(e.bannedUntil) ? e.bannedUntil : 0,
    bannedSetAt: Number.isFinite(e.bannedSetAt) ? e.bannedSetAt : 0,
    firstSeen: Number.isFinite(e.firstSeen) ? e.firstSeen : 0,
    lastSeen: Number.isFinite(e.lastSeen) ? e.lastSeen : 0,
    clearedAt: Number.isFinite(e.clearedAt) ? e.clearedAt : 0,
  };
}

function normalizeState(raw) {
  const state = emptyState();
  if (!raw || typeof raw !== "object") return state;

  state.version = Number.isFinite(raw.version) ? raw.version : STORE_VERSION;
  state.updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;

  const meta = raw.meta && typeof raw.meta === "object" ? raw.meta : {};
  state.meta.startedAt = Number.isFinite(meta.startedAt) ? meta.startedAt : state.meta.startedAt;
  state.meta.counters = {
    ...state.meta.counters,
    ...(meta.counters && typeof meta.counters === "object" ? meta.counters : {}),
  };

  const sync = raw.sync && typeof raw.sync === "object" ? raw.sync : {};
  state.sync.lastRunAt = Number.isFinite(sync.lastRunAt) ? sync.lastRunAt : 0;
  state.sync.peers =
    sync.peers && typeof sync.peers === "object" ? { ...sync.peers } : {};

  if (raw.entries && typeof raw.entries === "object") {
    for (const [ip, entry] of Object.entries(raw.entries)) {
      state.entries[ip] = normalizeEntry(entry);
    }
  }
  return state;
}

// Liest die State-Datei ohne sie zu veraendern (fuer den API-Container).
//   null = Datei fehlt oder ist unlesbar.
export function readStateFile(filePath, logger = console) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") {
      logger.warn?.(`[store] cannot read ${filePath}: ${err.message}`);
    }
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || typeof parsed.entries !== "object" || parsed.entries === null) {
      throw new Error("unexpected structure");
    }
    return normalizeState(parsed);
  } catch (err) {
    logger.warn?.(`[store] unreadable state file ${filePath}: ${err.message}`);
    return null;
  }
}

// Merge-Regel (die eine Stelle, an der Peer-Wissen zusammengefuegt wird):
//   clearedAt = max(lokal, remote)
//   Fails     : Union, aber nur ts > clearedAt und ts > now - histWindowMs
//   Ban       : der Kandidat mit dem groessten bannedSetAt gewinnt – es sei
//               denn bannedSetAt <= clearedAt (Tombstone) oder Ban abgelaufen
//   blocks    : bleiben lokal (Metrik des eigenen Hosts)
export function mergeEntry(localRaw, remoteRaw, now, histWindowMs) {
  const local = localRaw ? normalizeEntry(localRaw) : null;
  const remote = remoteRaw ? normalizeEntry(remoteRaw) : null;
  const clearedAt = Math.max(local?.clearedAt || 0, remote?.clearedAt || 0);

  const failSet = new Set();
  for (const src of [local, remote]) {
    if (!src) continue;
    for (const ts of src.fails) {
      if (ts > clearedAt && ts > now - histWindowMs) failSet.add(ts);
    }
  }
  const fails = [...failSet].sort((a, b) => a - b);

  let banSource = null;
  for (const src of [local, remote]) {
    if (!src) continue;
    if (!banSource || src.bannedSetAt > banSource.bannedSetAt) banSource = src;
  }
  let bannedUntil = 0;
  let bannedSetAt = 0;
  if (
    banSource &&
    banSource.bannedSetAt > clearedAt &&
    banSource.bannedUntil > now
  ) {
    bannedUntil = banSource.bannedUntil;
    bannedSetAt = banSource.bannedSetAt;
  }

  const firstSeen = [local?.firstSeen, remote?.firstSeen].filter((t) => t > 0);
  const lastSeen = [local?.lastSeen, remote?.lastSeen].filter((t) => t > 0);

  return {
    fails,
    blocks: local?.blocks || 0,
    bannedUntil,
    bannedSetAt,
    firstSeen: firstSeen.length ? Math.min(...firstSeen) : 0,
    lastSeen: lastSeen.length ? Math.max(...lastSeen) : 0,
    clearedAt,
  };
}

function sameEntry(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function createStore({
  filePath,
  keepMs,
  histWindowMs,
  logger = console,
  saveDebounceMs = 1000,
}) {
  let state = emptyState();
  let dirty = false;
  let timer = null;
  let lastCleanupAt = 0;

  function load() {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
    } catch (err) {
      logger.warn?.(`[store] cannot create directory for ${filePath}: ${err.message}`);
    }

    const loaded = readStateFile(filePath, logger);
    if (loaded) {
      state = loaded;
    } else if (fs.existsSync(filePath)) {
      // Defekte Datei sichern, damit nichts verloren geht, dann neu starten.
      try {
        fs.copyFileSync(filePath, `${filePath}.bak`);
        logger.warn?.(`[store] backed up unreadable state to ${filePath}.bak`);
      } catch (err) {
        logger.warn?.(`[store] backup of ${filePath} failed: ${err.message}`);
      }
      state = emptyState();
    } else {
      state = emptyState();
    }
    // Prozessstart, nicht Dateizeit.
    state.meta.startedAt = Date.now();
    return state;
  }

  function writeNow() {
    state.updatedAt = Date.now();
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, filePath);
    dirty = false;
  }

  function markDirty() {
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      try {
        writeNow();
      } catch (err) {
        logger.warn?.(`[store] save of ${filePath} failed: ${err.message}`);
      }
    }, saveDebounceMs);
    timer.unref?.();
  }

  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!dirty) return;
    try {
      writeNow();
    } catch (err) {
      logger.warn?.(`[store] final save of ${filePath} failed: ${err.message}`);
    }
  }

  function ensure(ip, now) {
    let entry = state.entries[ip];
    if (!entry) {
      entry = normalizeEntry({});
      entry.firstSeen = now;
      entry.lastSeen = now;
      state.entries[ip] = entry;
    }
    return entry;
  }

  function cleanup(now) {
    if (now - lastCleanupAt < 30_000) return;
    lastCleanupAt = now;
    for (const [ip, entry] of Object.entries(state.entries)) {
      const before = entry.fails.length;
      entry.fails = entry.fails.filter(
        (t) => t > now - histWindowMs && t > (entry.clearedAt || 0),
      );
      const banned = entry.bannedUntil > now;
      const stale =
        now - (entry.lastSeen || 0) > keepMs &&
        now - (entry.clearedAt || 0) > keepMs;
      if (!banned && entry.fails.length === 0 && stale) {
        delete state.entries[ip];
        markDirty();
      } else if (entry.fails.length !== before) {
        markDirty();
      }
    }
  }

  // Entspernung: Zaehler leeren, Tombstone setzen (verhindert Rueckkehr
  // alter Fails/Bans aus dem Peer-State).
  function clearIps(ips, now) {
    const cleared = [];
    for (const ip of ips) {
      if (!ip) continue;
      const entry = ensure(ip, now);
      entry.fails = [];
      entry.blocks = 0;
      entry.bannedUntil = 0;
      entry.bannedSetAt = 0;
      entry.clearedAt = now;
      cleared.push(ip);
    }
    if (cleared.length) markDirty();
    return cleared;
  }

  function clearAll(now) {
    return clearIps(Object.keys(state.entries), now);
  }

  // Fuegt den State eines Peers hinzu. Gibt die Anzahl geaenderter Eintraege.
  function mergeRemote(remoteState, now) {
    if (!remoteState || typeof remoteState !== "object" || !remoteState.entries) {
      return 0;
    }
    let changed = 0;
    for (const [ip, remoteEntry] of Object.entries(remoteState.entries)) {
      const local = state.entries[ip] || null;
      const merged = mergeEntry(local, remoteEntry, now, histWindowMs);
      if (!sameEntry(local, merged)) {
        state.entries[ip] = merged;
        changed += 1;
      }
    }
    if (changed) markDirty();
    return changed;
  }

  function setSync(results) {
    state.sync.lastRunAt = Date.now();
    state.sync.peers = results || {};
    markDirty();
  }

  function bump(kind, n = 1) {
    const counters = state.meta.counters;
    counters[kind] = (Number(counters[kind]) || 0) + n;
    markDirty();
  }

  return {
    get filePath() {
      return filePath;
    },
    load,
    flush,
    markDirty,
    ensure,
    cleanup,
    clearIps,
    clearAll,
    mergeRemote,
    setSync,
    bump,
    get(ip) {
      return state.entries[ip] || null;
    },
    allIps() {
      return Object.keys(state.entries);
    },
    snapshot() {
      return state;
    },
  };
}
