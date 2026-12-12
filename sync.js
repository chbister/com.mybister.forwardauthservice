// Peer-Sync (nur Pull): holt sich alle SYNC_INTERVAL_MS den State der in
// AUTH_PEERS konfigurierten auth-services und fuegt ihn lokal ein.
//
//   * Kein Schreibpfad nach aussen – die ausliefernde API (api.js) ist lesend.
//   * Fehler/Timeouts werden nur protokolliert (fail-open): lokale Bans
//     gelten immer, auch wenn alle Peers weg sind.
//   * Eine manuelle Entspernung (clearedAt-Tombstone) wandert ueber diesen
//     Weg automatisch auf alle Peers.

import { mergeEntry } from "./store.js";

export function createSyncer({
  store,
  peers = [],
  secret = "",
  timeoutMs = 2000,
  selfUrl = "",
  logger = console,
}) {
  const targets = peers
    .map((p) => String(p).trim().replace(/\/+$/, ""))
    .filter((p) => p && p !== selfUrl.replace(/\/+$/, ""));

  async function pullOnce() {
    const results = {};
    await Promise.all(
      targets.map(async (peer) => {
        try {
          const res = await fetch(`${peer}/state`, {
            headers: secret ? { authorization: `Bearer ${secret}` } : {},
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          const merged = store.mergeRemote(data, Date.now());
          results[peer] = { ok: true, at: Date.now(), merged };
        } catch (err) {
          const message = String(err?.message || err);
          results[peer] = { ok: false, at: Date.now(), error: message };
          logger.warn?.(`[sync] peer ${peer} failed: ${message}`);
        }
      }),
    );
    store.setSync(results);
    return results;
  }

  function start(intervalMs) {
    if (!targets.length) return () => {};
    const timer = setInterval(() => {
      pullOnce().catch((err) => {
        logger.warn?.(`[sync] pull failed: ${err?.message || err}`);
      });
    }, intervalMs);
    timer.unref?.();
    // Erster Abgleich sofort nach dem Start (nicht blockierend).
    pullOnce().catch((err) => {
      logger.warn?.(`[sync] initial pull failed: ${err?.message || err}`);
    });
    return () => clearInterval(timer);
  }

  return { pullOnce, start, targets };
}

export { mergeEntry };
