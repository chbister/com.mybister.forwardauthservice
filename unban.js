#!/usr/bin/env node
// Bedien-CLI fuer den Host (per `docker exec` im apikey-auth-Container).
//
//   node unban.js --list            aktive Fails/Blocks/Bans anzeigen
//   node unban.js <ip> [<ip>...]    diese IPs komplett entsperren
//   node unban.js --all             ALLE Eintraege entfernen
//   node unban.js --sync            sofortigen Peer-Sync anstossen
//   node unban.js --health          Auth- und API-Container pruefen
//   node unban.js --state           rohe State-Datei (pretty JSON)
//   node unban.js --help
//
// Die Admin-Routen des Auth-Servers akzeptieren nur Loopback – diese CLI
// laeuft im selben Container und spricht http://127.0.0.1:<PORT>.

const args = process.argv.slice(2);

const authBase =
  process.env.ADMIN_BASE || `http://127.0.0.1:${process.env.PORT || 8000}`;
const apiBase =
  process.env.API_BASE || `http://127.0.0.1:${process.env.API_PORT || 8001}`;

const USAGE = `Usage: node unban.js [options] [ip ...]

Options:
  --list      show current fails/blocks/bans (read-only)
  --all       clear EVERY entry (requires explicit intent)
  --sync      trigger an immediate peer sync
  --health    probe auth (PORT) and api (API_PORT) /health
  --state     print the raw state file as JSON
  --help      this text

Examples:
  node unban.js 195.178.110.15
  node unban.js 10.0.0.1 10.0.0.2
  node unban.js --all
`;

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

async function call(url, options = {}) {
  let res;
  try {
    res = await fetch(url, options);
  } catch (err) {
    fail(
      `${url} unreachable (${err?.message || err}) – is the container running?`,
    );
  }
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    fail(`${url} -> HTTP ${res.status} ${text}`);
  }
  return body;
}

function fmtTime(ts) {
  if (!ts) return "-";
  return new Date(ts).toISOString().replace("T", " ").slice(0, 19);
}

function fmtRemaining(until, now) {
  if (!until || until <= now) return "-";
  const ms = until - now;
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return h > 0 ? `${h}h${String(m).padStart(2, "0")}m` : `${m}m`;
}

async function list() {
  const state = await call(`${authBase}/admin/state`);
  const now = Date.now();
  const entries = Object.entries(state.entries || {});
  const active = entries.filter(
    ([, e]) => e.fails.length || e.blocks || e.bannedUntil > now,
  );

  if (!active.length) {
    console.log("no active fails/blocks/bans");
  } else {
    const head = ["IP", "FAILS", "LAST FAIL", "BLOCKS", "BAN", "CLEARED"];
    const rows = active.map(([ip, e]) => [
      ip,
      String(e.fails.length),
      fmtTime(e.fails[e.fails.length - 1]),
      String(e.blocks),
      fmtRemaining(e.bannedUntil, now),
      e.clearedAt ? fmtTime(e.clearedAt) : "-",
    ]);
    const widths = head.map((h, i) =>
      Math.max(h.length, ...rows.map((r) => r[i].length)),
    );
    const line = (cols) =>
      cols.map((c, i) => c.padEnd(widths[i])).join("  ");
    console.log(line(head));
    console.log(widths.map((w) => "-".repeat(w)).join("  "));
    for (const row of rows) console.log(line(row));
  }

  const bans = entries.filter(([, e]) => e.bannedUntil > now).length;
  console.log(
    `\n${active.length} active entr${active.length === 1 ? "y" : "ies"}, ${bans} currently banned, ${entries.length} tracked`,
  );
}

async function clearIps(body, label) {
  const result = await call(`${authBase}/admin/unban`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  console.log(
    `${label}: ${result.cleared.length} IP(s) cleared` +
      (result.cleared.length ? `: ${result.cleared.join(", ")}` : ""),
  );
}

async function sync() {
  const result = await call(`${authBase}/admin/sync`, { method: "POST" });
  const peers = result.peers || {};
  const names = Object.keys(peers);
  if (!names.length) {
    console.log("no peers configured (AUTH_PEERS empty) or only self");
    return;
  }
  for (const name of names) {
    const p = peers[name];
    if (p.ok) {
      console.log(`${name}: ok, ${p.merged} entr${p.merged === 1 ? "y" : "ies"} merged`);
    } else {
      console.log(`${name}: FAILED (${p.error})`);
    }
  }
}

async function health() {
  // Beide Prozesse laufen in getrennten Containern: die Basis-URLs koennen
  // per ADMIN_BASE/API_BASE auf den jeweils anderen Container zeigen
  // (z.B. API_BASE=http://apikey-auth-api:8001). Default bleibt loopback.
  let failed = false;
  for (const [name, url] of [
    ["auth", `${authBase}/health`],
    ["api", `${apiBase}/health`],
  ]) {
    try {
      const res = await fetch(url);
      console.log(`${name.padEnd(5)} ${url} -> HTTP ${res.status}`);
      if (!res.ok) failed = true;
    } catch (err) {
      console.log(`${name.padEnd(5)} ${url} -> UNREACHABLE (${err?.message || err})`);
      failed = true;
    }
  }
  if (failed) process.exit(1);
}

async function state() {
  const result = await call(`${authBase}/admin/state`);
  console.log(JSON.stringify(result, null, 2));
}

async function main() {
  if (!args.length || args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return;
  }

  if (args.includes("--list")) return list();
  if (args.includes("--state")) return state();
  if (args.includes("--sync")) return sync();
  if (args.includes("--health")) return health();
  if (args.includes("--all")) {
    return clearIps({ all: true }, "all");
  }

  const ips = args.filter((a) => !a.startsWith("--"));
  if (!ips.length) fail("no IP given (see --help)");
  return clearIps({ ips }, "cleared");
}

main().catch((err) => fail(err?.message || String(err)));
