# Bedienung des apikey-auth Dienstes am Host.
#
#   make list                     aktive Fails/Blocks/Bans anzeigen
#   make unban IP=195.178.110.15  eine IP komplett entsperren
#   make unban-all CONFIRM=1      ALLE Eintraege entfernen
#   make sync                     sofortigen Peer-Sync anstossen
#   make health                   Auth- und API-Container pruefen
#   make metrics                  Kennzahlen der ausliefernden API
#   make state                    rohe State-Datei (pretty JSON)
#   make logs                     Live-Logs des Auth-Servers
#   make test                     Unit-Tests lokal ausfuehren
#
# Die Ziele sprechen docker exec auf den lokalen Containern an – sie sind auf
# jedem Runner (b01/b02/b03) ausfuehrbar, auf dem der Stack laeuft.

DOCKER      ?= docker
CONTAINER   ?= apikey-auth
API_CONTAINER ?= apikey-auth-api
PORT        ?= 8000
API_PORT    ?= 8001
IP          ?=
CONFIRM     ?=

.PHONY: help list unban unban-all sync health metrics state logs test

help:
	@echo "Usage: make <target>"
	@echo ""
	@echo "  make list                          show active fails/blocks/bans"
	@echo "  make unban IP=<addr>               clear one IP (multiple: node unban.js <a> <b>)"
	@echo "  make unban-all CONFIRM=1           clear EVERY entry"
	@echo "  make sync                          trigger an immediate peer sync"
	@echo "  make health                        probe auth and api /health"
	@echo "  make metrics                       Prometheus metrics of the API container"
	@echo "  make state                         raw state file as JSON"
	@echo "  make logs                          follow auth container logs"
	@echo "  make test                          run unit tests"
	@echo ""
	@echo "Variables: DOCKER=$(DOCKER) CONTAINER=$(CONTAINER) API_CONTAINER=$(API_CONTAINER) PORT=$(PORT) API_PORT=$(API_PORT)"

list:
	$(DOCKER) exec $(CONTAINER) node unban.js --list

unban:
	@test -n "$(IP)" || { echo "Usage: make unban IP=1.2.3.4"; exit 1; }
	$(DOCKER) exec $(CONTAINER) node unban.js $(IP)

unban-all:
	@test "$(CONFIRM)" = "1" || { echo "Refusing without CONFIRM=1 (this clears EVERY entry): make unban-all CONFIRM=1"; exit 1; }
	$(DOCKER) exec $(CONTAINER) node unban.js --all

sync:
	$(DOCKER) exec $(CONTAINER) node unban.js --sync

health:
	$(DOCKER) exec $(CONTAINER) node -e "fetch('http://127.0.0.1:$(PORT)/health').then(r=>r.text()).then(t=>console.log('auth http://127.0.0.1:$(PORT)/health -> HTTP 200 '+t)).catch(e=>{console.error('auth UNREACHABLE: '+e.message);process.exit(1)})"
	$(DOCKER) exec $(API_CONTAINER) node -e "fetch('http://127.0.0.1:$(API_PORT)/health').then(r=>r.text()).then(t=>console.log('api  http://127.0.0.1:$(API_PORT)/health -> HTTP 200 '+t)).catch(e=>{console.error('api UNREACHABLE: '+e.message);process.exit(1)})"

metrics:
	$(DOCKER) exec $(API_CONTAINER) node -e "fetch('http://127.0.0.1:$(API_PORT)/metrics').then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error('metrics: '+e.message);process.exit(1)})"

state:
	$(DOCKER) exec $(CONTAINER) node unban.js --state

logs:
	$(DOCKER) logs --tail 100 -f $(CONTAINER)

test:
	npm test
