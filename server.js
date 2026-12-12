// Traefik-ForwardAuth: prueft X-API-Key gegen die Env API_KEY.
//
// Wichtig fuer den Betrieb:
//   * Dieser Prozess traegt KEINEN Traefik-Router – er ist nur über die
//     Middleware-Adresse http://apikey-auth:8000/ im internen Netz erreichbar.
//   * Die oeffentliche Flaeche ist der separate Container (api.js, Port 8001).
//   * Admin-Routen (/admin/*) akzeptieren ausschliesslich Loopback-Verbindungen
//     und werden per `docker exec ... node unban.js` bedient.
//
// Ban-Logik (zweistufig):
//   Stufe 1: MAX_FAILED Fehlversuche innerhalb WINDOW_MS   -> Ban (BAN_MS)
//   Stufe 2: HIST_MAX_FAILED Fehlversuche innerhalb HIST_WINDOW_MS
//            (lokal aus der Datei + aus dem Peer-State)    -> Ban (BAN_MS)
//   Ein Zehler-Reset wie frueher gibt es nicht mehr: Fehlversuche werden als
//   Zeitstempel gefuehrt und als Zeitfenster ausgewertet.

import http from "node:http";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { createStore } from "./store.js";
import { createSyncer } from "./sync.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT || 8000),
    apiKey: env.API_KEY || null,
    maxFailed: Number(env.MAX_FAILED || 2),
    windowMs: Number(env.WINDOW_MS || 10 * MINUTE),
    banMs: Number(env.BAN_MS || 24 * HOUR),
    histMaxFailed: Number(env.HIST_MAX_FAILED || 5),
    histWindowMs: Number(env.HIST_WINDOW_MS || 24 * HOUR),
    keepMs: Number(env.KEEP_MS || 7 * DAY),
    storePath: env.BAN_STORE_PATH || "./auth-state.json",
    syncSecret: env.SYNC_SECRET || "",
    authPeers: String(env.AUTH_PEERS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    syncIntervalMs: Number(env.SYNC_INTERVAL_MS || MINUTE),
    syncTimeoutMs: Number(env.SYNC_TIMEOUT_MS || 2000),
    syncHost: env.SYNC_HOST || "",
  };
}

export function normalizeIp(ip = "") {
  const value = String(ip).trim();
  return value.startsWith("::ffff:") ? value.slice(7) : value;
}

export function isLoopbackAddress(addr) {
  const ip = normalizeIp(addr || "");
  return ip === "127.0.0.1" || ip === "::1" || ip === "localhost";
}

// Traefik haengt die beobachtete Client-IP an die vorhandene X-Forwarded-For-
// Kette AN – der letzte Eintrag ist damit die verlaessliche Adresse. Die
// erste Adresse waere vom Client spoofbar (fruehere Version, Bypass-Risiko).
export function getClientIp(req) {
  const forwardedFor = req.headers["x-forwarded-for"];
  if (forwardedFor) {
    const parts = String(forwardedFor)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length) return normalizeIp(parts[parts.length - 1]);
  }
  return normalizeIp(req.socket?.remoteAddress || "unknown");
}

export function isBanned(entry, now) {
  return Boolean(entry && entry.bannedUntil && entry.bannedUntil > now);
}

// Stufe 1 + Stufe 2. Gibt zurueck, ob ein Ban ausgeloest wurde.
export function applyFail(entry, now, cfg) {
  entry.lastSeen = now;
  entry.fails = entry.fails.filter(
    (t) => t > now - cfg.histWindowMs && t > (entry.clearedAt || 0),
  );
  entry.fails.push(now);
  entry.fails.sort((a, b) => a - b);

  const windowCount = entry.fails.filter((t) => t > now - cfg.windowMs).length;
  const histCount = entry.fails.length;

  let banned = false;
  if (windowCount >= cfg.maxFailed || histCount >= cfg.histMaxFailed) {
    entry.bannedUntil = now + cfg.banMs;
    entry.bannedSetAt = now;
    banned = true;
  }
  return { windowCount, histCount, banned };
}

// Erfolgreiche Authentifizierung: Fehlversuche des kurzen Fensters werden
// erklaert (Client hat den gueltigen Key), die aeltere Historie bleibt bis
// HIST_WINDOW_MS erhalten – ein korreter Key ist also kein Reset-Vektor.
export function applySuccess(entry, now, cfg) {
  entry.lastSeen = now;
  entry.fails = entry.fails.filter((t) => t <= now - cfg.windowMs);
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function readJsonBody(req, limitBytes = 64 * 1024) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolve(null);
      }
    });
    req.on("error", () => resolve(null));
  });
}

export function createAuthServer({ config, logger = console }) {
  const store = createStore({
    filePath: config.storePath,
    keepMs: config.keepMs,
    histWindowMs: config.histWindowMs,
    logger,
  });
  store.load();

  const syncer = createSyncer({
    store,
    peers: config.authPeers,
    secret: config.syncSecret,
    timeoutMs: config.syncTimeoutMs,
    selfUrl: config.syncHost ? `https://${config.syncHost}` : "",
    logger,
  });

  async function handleAdmin(req, res, pathName, now) {
    if (pathName === "/admin/state" && req.method === "GET") {
      return json(res, 200, store.snapshot());
    }

    if (pathName === "/admin/unban" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body) return json(res, 400, { error: "invalid_json" });

      let ips = [];
      if (body.all === true) {
        ips = store.allIps();
      } else if (Array.isArray(body.ips)) {
        ips = body.ips;
      } else if (typeof body.ip === "string") {
        ips = [body.ip];
      } else {
        return json(res, 400, { error: "ips_or_all_required" });
      }

      ips = ips
        .map((value) => normalizeIp(String(value ?? "")))
        .filter(Boolean);
      const cleared = store.clearIps(ips, now);
      logger.log(
        `[${new Date(now).toISOString()}] 🧹 Cleared auth state for ${cleared.length} IP(s): ${
          cleared.join(", ") || "-"
        }`,
      );
      return json(res, 200, { cleared });
    }

    if (pathName === "/admin/sync" && req.method === "POST") {
      const peers = await syncer.pullOnce();
      return json(res, 200, { peers });
    }

    return json(res, 404, { error: "not_found" });
  }

  const server = http.createServer(async (req, res) => {
    const now = Date.now();
    const pathName = (req.url || "/").split("?")[0];
    const timestamp = new Date(now).toISOString();

    if (pathName === "/health") {
      return json(res, 200, { status: "ok" });
    }

    if (pathName.startsWith("/admin/")) {
      if (!isLoopbackAddress(req.socket?.remoteAddress)) {
        return json(res, 403, { error: "forbidden" });
      }
      try {
        return await handleAdmin(req, res, pathName, now);
      } catch (err) {
        logger.warn?.(`[admin] ${pathName} failed: ${err?.message || err}`);
        return json(res, 500, { error: "internal_error" });
      }
    }

    store.cleanup(now);
    const sourceIp = getClientIp(req);

    if (isBanned(store.get(sourceIp), now)) {
      store.ensure(sourceIp, now);
      store.get(sourceIp).blocks += 1;
      store.bump("blocked");
      store.markDirty();
      logger.log(`[${timestamp}] ⛔ Blocked auth from ${sourceIp}`);
      return json(res, 429, {
        error: "too_many_failed_attempts",
        status: 429,
      });
    }

    if (req.headers["x-api-key"] === config.apiKey) {
      const entry = store.ensure(sourceIp, now);
      applySuccess(entry, now, config);
      store.bump("successful");
      store.markDirty();
      logger.log(`[${timestamp}] ✓ Successful auth from ${sourceIp}`);
      res.writeHead(200);
      return res.end();
    }

    const entry = store.ensure(sourceIp, now);
    const result = applyFail(entry, now, config);
    store.bump("failed");
    store.markDirty();

    logger.log(
      `[${timestamp}] ✗ Failed auth from ${sourceIp} (${result.windowCount}/${config.maxFailed})`,
    );

    if (result.banned) {
      store.bump("banned");
      logger.log(`[${timestamp}] ⛔ Banned auth from ${sourceIp}`);
      return json(res, 429, {
        error: "too_many_failed_attempts",
        status: 429,
      });
    }

    return json(res, 401, { error: "unauthorized", status: 401 });
  });

  return { server, store, syncer, config };
}

function isMainModule() {
  return (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
  );
}

if (isMainModule()) {
  const config = loadConfig();

  if (!config.apiKey) {
    config.apiKey = crypto.randomBytes(42).toString("base64url").slice(0, 56);
    console.log("No API_KEY provided. Generated random API key:");
    console.log(config.apiKey);
  }

  if (config.authPeers.length && !config.syncSecret) {
    console.warn(
      "[sync] AUTH_PEERS is set but SYNC_SECRET is empty – peer state will be rejected",
    );
  }

  const app = createAuthServer({ config });

  app.server.listen(config.port, "0.0.0.0", () => {
    console.log(`API key auth service listening on port ${config.port}`);
    app.syncer.start(config.syncIntervalMs);
  });

  const shutdown = () => {
    app.store.flush();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("exit", () => app.store.flush());
}
