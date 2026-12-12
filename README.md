# com.mybister.forwardauthservice

Traefik-ForwardAuth-Service mit IP-Bannung, persistiertem Auth-State und
Peer-Sync zwischen den drei Hosts (b01/b02/b03).

## Architektur

Zwei Container aus **einem** Image:

| Container | Prozess | Port | Traefik-Router | Rolle |
|---|---|---|---|---|
| `apikey-auth` | `node server.js` | 8000 | **keiner** (nur ForwardAuth-Middleware im internen Netz) | Einziger Schreiber des States |
| `apikey-auth-api` | `node api.js` | 8001 | `Host(\`${SYNC_HOST}\`)`, websecure, letsencrypt | Rein lesend: `/state`, `/metrics`, `/health` |

Beide hängen dieselbe Volume `apikey_auth_data` ein – der Auth-Prozess
schreibt atomar nach `/data/auth-state.json`, die API liest sie pro Request
frisch (`:ro`).

```
                    Traefik (websecure, letsencrypt)
                              │  Host(SYNC_HOST) → Port 8001
                              ▼
┌─────────────────────┐   /data/auth-state.json   ┌──────────────────────┐
│ apikey-auth-api     │ ◄── Volume (:ro) ──────── │ apikey-auth          │
│ GET /state (Bearer) │   zieht alle 60 s         │ KEIN Router          │
│ GET /metrics (frei) │ ── /state der Peers ──►   │ einziger Schreiber   │
│ GET /health         │                           │ ForwardAuth auf 8000 │
└─────────────────────┘                           └──────────────────────┘
```

### Ban-Logik (zweistufig)

- **Stufe 1:** `MAX_FAILED` (2) Fehlversuche innerhalb `WINDOW_MS` (10 min)
  → Ban über `BAN_MS` (24 h).
- **Stufe 2:** `HIST_MAX_FAILED` (5) Fehlversuche innerhalb `HIST_WINDOW_MS`
  (24 h), gerechnet aus der lokalen State-Datei **und** dem Peer-State
  → Ban über `BAN_MS`.

Fehlversuche werden als Zeitstempel geführt (kein Zähler-Reset). Eine
erfolgreiche Authentifizierung löscht nur die Fehlversuche des kurzen
Fensters (`WINDOW_MS`); die Historie bleibt – ein korrekter Key ist also
kein Umgehungsweg.

`X-Forwarded-For`: massgeblich ist der **letzte** (rechteste) Eintrag, den
Traefik anhängt – die vorderen Eintraege kann ein Client frei wählen und
wären spoofbar.

### Peer-Sync (nur Pull)

- `AUTH_PEERS` (komma-getrennte HTTPS-URLs der beiden anderen Hosts)
  werden alle `SYNC_INTERVAL_MS` (60 s) über `GET /state` abgeholt.
- `GET /state` verlangt `Authorization: Bearer <SYNC_SECRET>` und liefert
  nur Eintraege innerhalb `HIST_WINDOW_MS` (keine alten Daten, keine
  Metadaten).
- Merge: `clearedAt = max(...)`, Fails als Union (nur `ts > clearedAt`),
  Ban gewinnt nach `bannedSetAt`, abgelaufene Bans werden nicht erweckt.
- Fehler/Timeouts werden nur protokolliert (**fail-open**): lokale Bans
  gelten immer, auch wenn alle Peers weg sind.

### API-Endpunkte (`apikey-auth-api`, Port 8001)

| Endpunkt | Auth | Inhalt |
|---|---|---|
| `GET /health` | keine | `{ "status": "ok" }` (Monitoring) |
| `GET /metrics` | keine | **nur Aggregatzahlen** im Prometheus-Format, keine IPs |
| `GET /state` | `Bearer <SYNC_SECRET>` | IP-State innerhalb `HIST_WINDOW_MS` (Peer-Sync) |
| alles andere | – | 404 – es gibt **bewusst keinen schreibenden Endpunkt** |

### Admin (nur Loopback)

Die Admin-Routen (`/admin/state`, `/admin/unban`, `/admin/sync`) prüfen
`req.socket.remoteAddress === 127.0.0.1` und antworten sonst mit 403.
Bedient werden sie per `docker exec` über die CLI `unban.js` bzw. das
`Makefile` (siehe unten) – ein Aufruf auf **einem** Host reicht: der
Unban setzt ein `clearedAt`-Tombstone, das sich über den Pull-Sync in
≤ `SYNC_INTERVAL_MS` auf alle Peers verteilt.

## Konfiguration (Env)

Siehe `.env.example` im Repo `com.mybister.apiservices`. Die Werte liegen
in `env.apiservices` auf den Hosts (`/home/theuser/__dotenv__/`), **nie**
im Repo:

`API_KEY`, `SYNC_SECRET`, `SYNC_HOST`, `AUTH_PEERS`, `SYNC_INTERVAL_MS`,
`SYNC_TIMEOUT_MS`, `MAX_FAILED`, `WINDOW_MS`, `BAN_MS`, `HIST_MAX_FAILED`,
`HIST_WINDOW_MS`, `KEEP_MS`, `BAN_STORE_PATH`.

## Bedienung am Host

```bash
make list                          # aktive Fails/Blocks/Bans anzeigen
make unban IP=195.178.110.15       # eine IP komplett entsperren
make unban-all CONFIRM=1           # ALLE Eintraege entfernen
make sync                          # sofortigen Peer-Sync anstossen
make health                        # auth- und api-/health pruefen
make metrics                       # Prometheus-Metriken der API
make state                         # rohe State-Datei (pretty JSON)
make logs                          # Live-Logs des Auth-Servers
make test                          # Unit-Tests lokal
```

Variablen: `DOCKER`, `CONTAINER` (Default `apikey-auth`), `API_CONTAINER`
(Default `apikey-auth-api`), `PORT`, `API_PORT`.

## Tests

```bash
npm test        # node --test (test/*.test.js)
```

Abdeckung: Persistenz inkl. defekter State-Datei, Fenster-/Historie-Logik
(incl. Ban-Umgehungsszenario), XFF-Spoofing, Merge + `clearedAt`-Tombstone,
Bearer-/403-Verhalten, `/metrics` ohne IPs, Fehlen jedes Write-Endpunkts.

## Deploy

1. Push nach `main` baut das Image
   (`ghcr.io/chbister/com.mybister.forwardauthservice:latest`, Workflow
   `.github/workflows/docker-build.yml`).
2. In `com.mybister.apiservices`: Compose-Änderungen + Registry-Eintrag
   `apikey-auth-api` (host `*`), Env in `env.apiservices` auf allen drei
   Hosts nachtragen, dann pushen (der Push triggert den Deploy auf alle
   Runner).
3. DNS: `auth-sync-b01/b02/b03.mybister.com` → `b0X.mybister.com` (manuelle
   CNAMEs, siehe `docs/hetzner-dns.md`).

**Reihenfolge:** erst Env (`SYNC_HOST`, `AUTH_PEERS`, `SYNC_SECRET`) und DNS
auf allen Hosts, dann der Push von `com.mybister.apiservices` – sonst
entsteht ein Traefik-Router mit leerem `Host()` bzw. 404-Peers.
