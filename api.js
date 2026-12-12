// Ausliefernde API fuer Sync und Kennzahlen – der EINZIGE Container mit
// Traefik-Router (Port 8001, Host = SYNC_HOST).
//
//   GET /health   200, fuer Monitoring (uptime-kuma etc.)
//   GET /metrics  200, nur AGGREGATZAHLEN (keine IPs), Prometheus-Format
//   GET /state    200, IP-State fuer Peers, nur mit Bearer SYNC_SECRET
//   alles andere  404 – es gibt bewusst KEINEN schreibenden Endpunkt.
//
// Die State-Datei wird pro Request frisch gelesen (der Auth-Prozess ist der
// einzige Schreiber); es gibt keinen gemeinsamen Speicher und keine Lese-
// Schreib-Konkurrenz.

import http from "node:http";
import { pathToFileURL } from "node:url";
import { readStateFile } from "./store.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const processStartTime = Date.now();

export function loadApiConfig(env = process.env) {
  return {
    port: Number(env.API_PORT || 8001),
    storePath: env.BAN_STORE_PATH || "./auth-state.json",
    syncSecret: env.SYNC_SECRET || "",
    histWindowMs: Number(env.HIST_WINDOW_MS || 24 * HOUR),
  };
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function notFound(res) {
  json(res, 404, { error: "not_found" });
}

// Nur Eintraege, die fuer einen Peer erklaerbar relevant sind.
export function filterStateForPeers(state, now, histWindowMs) {
  const entries = {};
  for (const [ip, entry] of Object.entries(state.entries || {})) {
    const hasRecentFails = entry.fails.some((t) => t > now - histWindowMs);
    const recentBan =
      entry.bannedSetAt > now - histWindowMs || entry.bannedUntil > now;
    const recentClear = entry.clearedAt > now - histWindowMs;
    if (hasRecentFails || recentBan || recentClear) entries[ip] = entry;
  }
  return {
    version: state.version,
    updatedAt: state.updatedAt,
    entries,
  };
}

// Nur Aggregatzahlen – keine IP-Adressen, keine Einzelereignisse.
export function buildMetrics(state, now) {
  const entries = state?.entries || {};
  const counters = state?.meta?.counters || {};
  const syncPeers = state?.sync?.peers || {};

  let activeBans = 0;
  let trackedEntries = 0;
  let failsLastHour = 0;
  let failsLastDay = 0;

  for (const entry of Object.values(entries)) {
    trackedEntries += 1;
    if (entry.bannedUntil > now) activeBans += 1;
    for (const ts of entry.fails) {
      if (ts > now - HOUR) failsLastHour += 1;
      if (ts > now - DAY) failsLastDay += 1;
    }
  }

  const lines = [];
  const add = (name, help, type, value) => {
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} ${type}`);
    lines.push(`${name} ${value}`);
  };

  add(
    "forwardauth_state_available",
    "1 if the state file could be read",
    "gauge",
    state ? 1 : 0,
  );
  add(
    "forwardauth_active_bans",
    "IPs currently banned on this host",
    "gauge",
    activeBans,
  );
  add(
    "forwardauth_tracked_entries",
    "IPs with state kept in the store",
    "gauge",
    trackedEntries,
  );
  add(
    "forwardauth_fails_last_hour",
    "Failed auth attempts in the last hour",
    "gauge",
    failsLastHour,
  );
  add(
    "forwardauth_fails_last_24h",
    "Failed auth attempts in the last 24 hours",
    "gauge",
    failsLastDay,
  );
  add(
    "forwardauth_failed_total",
    "Failed auth attempts since start of the store",
    "counter",
    Number(counters.failed) || 0,
  );
  add(
    "forwardauth_blocked_total",
    "Requests rejected because the IP was banned",
    "counter",
    Number(counters.blocked) || 0,
  );
  add(
    "forwardauth_banned_total",
    "Bans issued since start of the store",
    "counter",
    Number(counters.banned) || 0,
  );
  add(
    "forwardauth_successful_total",
    "Successful auth attempts since start of the store",
    "counter",
    Number(counters.successful) || 0,
  );

  if (state?.updatedAt) {
    add(
      "forwardauth_state_updated_timestamp_seconds",
      "Unix time of the last state write",
      "gauge",
      (state.updatedAt / 1000).toFixed(3),
    );
    add(
      "forwardauth_state_age_seconds",
      "Age of the state file in seconds",
      "gauge",
      ((now - state.updatedAt) / 1000).toFixed(3),
    );
  }

  if (state?.sync?.lastRunAt) {
    add(
      "forwardauth_sync_last_run_timestamp_seconds",
      "Unix time of the last peer sync",
      "gauge",
      (state.sync.lastRunAt / 1000).toFixed(3),
    );
  }

  const peerNames = Object.keys(syncPeers).sort();
  if (peerNames.length) {
    lines.push(
      "# HELP forwardauth_peer_up 1 if the last sync with this peer succeeded",
    );
    lines.push("# TYPE forwardauth_peer_up gauge");
    for (const peer of peerNames) {
      const last = syncPeers[peer] || {};
      const label = String(peer).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      lines.push(`forwardauth_peer_up{peer="${label}"} ${last.ok ? 1 : 0}`);
    }
  }

  lines.push(
    "# HELP forwardauth_process_start_time_seconds Unix time this API process started",
  );
  lines.push("# TYPE forwardauth_process_start_time_seconds gauge");
  lines.push(
    `forwardauth_process_start_time_seconds ${(processStartTime / 1000).toFixed(3)}`,
  );

  return `${lines.join("\n")}\n`;
}

export function createApiServer({ config, logger = console }) {
  const readState = () => readStateFile(config.storePath, logger);

  const server = http.createServer((req, res) => {
    const pathName = (req.url || "/").split("?")[0];

    // Bewusst nur GET – alle schreibenden Methoden fuehren ins 404.
    if (req.method !== "GET") return notFound(res);

    if (pathName === "/health") {
      return json(res, 200, { status: "ok" });
    }

    if (pathName === "/metrics") {
      const state = readState();
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
      return res.end(buildMetrics(state, Date.now()));
    }

    if (pathName === "/state") {
      if (!config.syncSecret) {
        return json(res, 403, { error: "sync_disabled" });
      }
      const auth = req.headers.authorization || "";
      if (auth !== `Bearer ${config.syncSecret}`) {
        return json(res, 401, { error: "unauthorized" });
      }
      const state = readState();
      if (!state) return json(res, 503, { error: "state_unavailable" });
      return json(
        res,
        200,
        filterStateForPeers(state, Date.now(), config.histWindowMs),
      );
    }

    return notFound(res);
  });

  return { server, config };
}

function isMainModule() {
  return (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
  );
}

if (isMainModule()) {
  const config = loadApiConfig();
  const app = createApiServer({ config });
  app.server.listen(config.port, "0.0.0.0", () => {
    console.log(`forwardauth API listening on port ${config.port}`);
  });
}
