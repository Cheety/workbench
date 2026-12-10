# Verifikation

Wie man die Workbench lokal startet und treibt, um zu zeigen, dass eine Änderung wirkt. Jeder Befehl läuft im Wurzelverzeichnis des Repos nach `bun install`. Jedes Rezept steht für sich, weil die Shell-Befehle eines Agenten keine Variablen teilen: Log und PID liegen deshalb in Dateien unter `/tmp`.

Findet die Shell `bun` nicht, liegt es meist in `~/.bun/bin`: `export PATH="$HOME/.bun/bin:$PATH"` vor den Befehl stellen.

## Datenbank starten

```sh
docker compose -f compose.dev.yaml up --detach --wait
```

Postgres 17 lauscht auf `127.0.0.1:54329`, Nutzer und Passwort `workbench`, und hält alles nur im Arbeitsspeicher. Die Tests legen sich darin eigene Datenbanken an. Für einen Server von Hand eine eigene anlegen, damit Migrationen und Daten getrennt bleiben:

```sh
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_test -c 'CREATE DATABASE workbench_verify'
```

Ein zweites `CREATE DATABASE` scheitert mit `already exists`; dann ist sie schon da.

Postgres bietet TLS an, mit einem selbst signierten Zertifikat, das nur `localhost` nennt, nicht `127.0.0.1`. Der Container erzeugt Zertifikat und Schlüssel bei jedem Start neu und behält beide für sich; auf dem Rechner liegt nichts davon. Die Tests in `packages/core/src/transaction-deadline.test.ts` lesen das Zertifikat per `pg_read_file(current_setting('ssl_cert_file'))` vom Server, schreiben es in eine temporäre Datei, übergeben sie als `sslrootcert` und prüfen so jeden `sslmode` gegen einen echten TLS-Server. Bietet der Server kein TLS an, scheitern sie mit `TestDatabaseWithoutTlsError`. Ein Container, der vor dieser Einstellung in `compose.dev.yaml` gestartet wurde, muss einmal neu erzeugt werden:

```sh
docker compose -f compose.dev.yaml up --detach --wait --force-recreate
```

Die übrigen Tests verbinden sich ohne `sslmode` und damit ohne TLS.

## Prüfen

```sh
bun run check
```

Format und Lint, Typen, alle Tests samt Architekturtests; derselbe Befehl läuft in der CI. Während der Arbeit eine Datei oder einen Test gezielt:

```sh
bun test packages/core/src/kernel.test.ts
bun test packages/core/src/kernel.test.ts -t "activates required plugins first"
```

`-t` filtert nach dem Namen aus `describe` und `test`.

Format und Lint einer Datei prüfen und dabei, was Biome sicher beheben kann, gleich beheben:

```sh
bunx biome check --write packages/core/src/kernel.ts
```

Claude Code tut das nach jeder Datei, die es schreibt, selbst: Der Hook in `.claude/settings.json` ruft `.claude/hooks/check-edited-file.ts` auf, und was Biome nicht beheben kann, bekommt der Agent sofort als Fehler zurück. Andere Agenten rufen den Befehl oben selbst auf.

## Server starten

```sh
bun run build
DATABASE_URL=postgres://workbench:workbench@127.0.0.1:54329/workbench_verify SECRETS_KEY=dmVyaWZ5LXNlY3JldHMta2V5LW9mLXdvcmtiZW5jaCE= PORT=3123 bun packages/core/src/main.ts > /tmp/workbench-verify.log 2>&1 & echo $! > /tmp/workbench-verify.pid
```

`bun run build` baut Shell und eingebaute Quelle nach `dist/`. Der erste Start gegen eine leere Datenbank installiert alle eingebauten Plugins in `core.plugins` und markiert nur `workbench/default-layout` als aktiv; ohne den Build startet er mit `built-in sources missing` und ohne Plugins. Jeder spätere Start lädt die aktiven Plugins aus ihren Artefakten in der Datenbank und liest `dist/sources/` nicht mehr; nach einer Änderung an einem Plugin-Paket deshalb `bun dev` nehmen oder die Datenbank neu anlegen. `SECRETS_KEY` ist der Schlüssel, mit dem die Instanz Secrets verschlüsselt; die Rezepte nutzen alle denselben festen, damit gespeicherte Secrets einen Neustart überstehen. Ohne ihn endet der Start mit `invalid configuration, not starting` (siehe [Ungültige Konfiguration](#ungültige-konfiguration)). Der Server läuft im Hintergrund, bis er gestoppt wird. Ist der Start fertig, endet das Log mit diesen Einträgen (eine JSON-Zeile je Eintrag, hier gekürzt):

```json
{"level":"info","message":"server started","port":3123}
{"level":"info","message":"migration applied","schema":"core","migration":"0001_create_workspaces.sql"}
{"level":"info","message":"plugins installed","plugins":["workbench/default-layout","workbench/reference","workbench/tasks"],"active":["workbench/default-layout"]}
{"level":"info","message":"plugins discovered","packages":["workbench-default-layout-0.1.0.tar.gz"]}
{"level":"info","message":"plugins resolved","activationOrder":["workbench/default-layout"]}
{"level":"info","message":"plugin activated","plugin":"workbench/default-layout","version":"0.1.0"}
{"level":"info","message":"plugins started","active":["workbench/default-layout"],"notLoaded":[]}
{"level":"info","message":"instance started"}
```

`migration applied` und `plugins installed` erscheinen nur beim ersten Start gegen eine Datenbank. Fehlt `instance started`, ist der Start noch nicht fertig oder gescheitert: das Log erneut lesen. `SELECT publisher, name, version, source, active, octet_length(artifact) FROM core.plugins` nennt die drei eingebauten Plugins mit `built_in`, nur `default-layout` mit `active` `t`.

### Ein Plugin aktivieren

Der Instanz-Admin aktiviert ein Plugin in der Plugin-Verwaltung der Shell (`/?page=plugins`) oder mit `core.activatePlugin`; für die Rezepte hier reicht ein `UPDATE` auf ein installiertes Plugin. Es wirkt mit dem nächsten Start. Die meisten Rezepte unten brauchen das Referenz-Plugin; es aktivieren und den Server stoppen:

```sh
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c "UPDATE core.plugins SET active = true WHERE publisher = 'workbench' AND name = 'reference'"
kill $(cat /tmp/workbench-verify.pid)
```

Danach den Server wie oben starten. Das Log nennt kein `plugins installed`, migriert das Schema des Referenz-Plugins und endet mit diesen Einträgen:

```json
{"level":"info","message":"plugins discovered","packages":["workbench-default-layout-0.1.0.tar.gz","workbench-reference-0.1.0.tar.gz"]}
{"level":"info","message":"plugins resolved","activationOrder":["workbench/default-layout","workbench/reference"]}
{"level":"info","message":"migration applied","schema":"plugin_workbench__reference","migration":"0001_create_notes.sql"}
{"level":"info","message":"plugin activated","plugin":"workbench/reference","version":"0.1.0"}
{"level":"info","message":"plugins started","active":["workbench/default-layout","workbench/reference"],"notLoaded":[]}
{"level":"info","message":"instance started"}
```

Dass dieser Start die eingebauten Quellen nicht liest, zeigt er auch mit `BUILT_IN_SOURCES_DIRECTORY` auf ein Verzeichnis, das es nicht gibt: Das Log nennt dann kein `built-in sources missing`. Deaktivieren geht ebenso mit `SET active = false`.

## Health prüfen

```sh
curl -si http://127.0.0.1:3123/health/ready
curl -si http://127.0.0.1:3123/health/live -H 'X-Correlation-ID: verify-1'
```

`ready` antwortet `200 {"status":"ready"}` nach `instance started`, sonst `503 {"status":"not_ready"}`; `live` antwortet immer `200 {"status":"alive"}`. Jede Antwort trägt `X-Correlation-ID`, mit `verify-1` übernommen, ohne Header neu erzeugt.

## Migrationen und Schema ansehen

```sh
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c 'TABLE core.migrations' -c '\dt plugin_workbench__reference.*'
```

`core.migrations` hat die Spalten `schema_name`, `migration` und `applied_at`; dort stehen `core | 0001_create_workspaces.sql` und für das Referenz-Plugin `plugin_workbench__reference | 0001_create_notes.sql` bis `plugin_workbench__reference | 0003_add_holder_to_notes.sql`, für den Core zuletzt `0057_name_plugins_with_publisher.sql`, und `\dt` zeigt dessen Tabelle `notes`.

## Ein Event in der Outbox ansehen

Den Server wie oben mit aktivem Referenz-Plugin starten (siehe [Ein Plugin aktivieren](#ein-plugin-aktivieren)). Dann einen Workspace und ein API-Token anlegen und dem Service-Account des Tokens die Rolle `owner` im Workspace geben, das Token liegt danach in `/tmp/workbench-verify.token`:

```sh
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c "INSERT INTO core.workspaces (id, name, created_at) VALUES ('00000000-0000-4000-8000-00000000aaaa', 'Verify', now())"
DATABASE_URL=postgres://workbench:workbench@127.0.0.1:54329/workbench_verify SECRETS_KEY=dmVyaWZ5LXNlY3JldHMta2V5LW9mLXdvcmtiZW5jaCE= bun packages/core/src/create-service-account.ts --name verify --valid-days 1 > /tmp/workbench-verify.json
sed -E 's/.*"token":"([^"]+)".*/\1/' /tmp/workbench-verify.json > /tmp/workbench-verify.token
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c "INSERT INTO core.memberships (workspace_id, actor_kind, actor_id, role, created_at) VALUES ('00000000-0000-4000-8000-00000000aaaa', 'service_account', '$(sed -E 's/.*"serviceAccount":"([^"]+)".*/\1/' /tmp/workbench-verify.json)', 'owner', now())"
```

Dass die Pipeline Rechte über die Mitgliedschaft prüft, zeigt dieselbe Mitgliedschaft mit der Rolle `viewer`: `UPDATE core.memberships SET role = 'viewer'`, danach beantwortet `workbench/reference.createNote` (siehe unten) den Aufruf mit 403 und `code` `missing_right`, `workbench/reference.listNotes` weiterhin mit 200, und `core.listAuditEntries` mit 403, weil nur `owner` das Audit liest. `SELECT operation, result FROM core.audit_entries` nennt den verweigerten Aufruf mit `denied`. Ohne Zeile in `core.memberships` antwortet jede Operation auf dem Workspace mit 404 und `workspace_not_found`, wie für einen Workspace, den es nicht gibt. Zurück mit `UPDATE core.memberships SET role = 'owner'`.

Eine Mutation aufrufen, die ein Event publiziert, und die Outbox ansehen:

```sh
curl -s -X POST http://127.0.0.1:3123/api/workspaces/00000000-0000-4000-8000-00000000aaaa/operations/workbench/reference.createNote -H "Authorization: Bearer $(cat /tmp/workbench-verify.token)" -d '{"title":"Plan"}'
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c 'SELECT name, version, payload FROM core.events' -c 'TABLE core.event_deliveries'
```

Die Migration `0007_index_events_by_occurred_at.sql` legt den Index `events_occurred_at_idx` an, über den der Core Events nach ihrer Aufbewahrungsfrist von 7 Tagen findet und löscht; `SELECT indexname FROM pg_indexes WHERE schemaname = 'core' AND tablename = 'events'` nennt ihn. `core.events` nennt `workbench/reference.NoteCreated` in Version 1 mit der `noteId` der Antwort. `core.event_deliveries` bleibt leer, solange kein aktives Plugin das Event abonniert; mit einem abonnierenden Plugin steht dort je Plugin eine Zeile mit `attempts`, `delivered_at` und, für eine aufgegebene Zustellung im Dead-Letter, `dead_lettered_at` mit `failure_reason`, und mit `LOG_LEVEL=debug` meldet das Log `event delivered`, sonst nur `event not delivered`, nach dem 25. Versuch `event dead-lettered` und nach der Zustellfrist von 30 Tagen `event deliveries expired`, jeweils mit `reason`. Wie ein Handler ein Event erhält und eine gescheiterte Zustellung wiederholt wird, zeigen die Tests in `packages/core/src/events.test.ts`; wie sie im Dead-Letter landet und danach gelöscht wird, mit einer Uhr, die der Test stellt, die in `packages/core/src/event-outbox.test.ts`.

Die Migration `0008_dead_letter_event_deliveries.sql` ergänzt `core.event_deliveries` um die Spalten `dead_lettered_at` und `failure_reason` und ersetzt den partiellen Index `event_deliveries_pending_idx` durch `event_deliveries_open_idx`, der nur Zustellungen umfasst, die weder gelungen noch im Dead-Letter sind:

```sh
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'core' AND tablename = 'event_deliveries'" -c '\d core.event_deliveries'
```

Die Ausgabe nennt neben dem Primärschlüssel `event_deliveries_open_idx` auf `(subscriber, event_sequence)` mit `WHERE delivered_at IS NULL AND dead_lettered_at IS NULL`, aber nicht mehr `event_deliveries_pending_idx`; `\d` zeigt die Check-Constraints `event_deliveries_settled_once_check` und `event_deliveries_dead_letter_reason_check`.

## Die Job-Queue ansehen

Den Server wie oben starten. Die Migration `0006_create_jobs.sql` hat `core.jobs` angelegt:

```sh
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c 'SELECT name, state, attempts, next_attempt_at, due_at, failure_reason FROM core.jobs ORDER BY next_attempt_at'
```

Dieselbe Migration legt zwei Indizes an: `jobs_pending_idx` für die Suche nach fälligen Jobs und `jobs_settled_idx` für das Löschen abgelaufener erledigter und toter Jobs.

```sh
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'core' AND tablename = 'jobs'"
```

Die Ausgabe nennt neben dem Primärschlüssel und `jobs_name_due_at_key` beide Indizes; `jobs_settled_idx` liegt auf `(state, settled_at)` und umfasst nur Zeilen mit `settled_at`.

Dort stehen immer die Cron-Jobs des Cores mit ihrer nächsten Fälligkeit in `due_at`: `core.removeExpiredIdempotencyKeys` alle zehn Minuten, `core.removeExpiredSessions`, `core.removeElapsedLoginThrottles` und `core.removeElapsedLoginFailureAudits` alle fünf, `core.removeRevokedAndExpiredApiTokens` und `core.removeRedeemedRevokedAndExpiredInvitations` stündlich; das Referenz-Plugin reiht keine Jobs ein und deklariert keinen Cron-Job. Mit einem Plugin, das es tut, steht dort je Job eine Zeile (`pending`, `completed` oder `dead`), für einen Cron-Job die nächste Fälligkeit in `due_at`, und mit `LOG_LEVEL=debug` meldet das Log `job completed`, sonst nur `job failed` und `job dead-lettered` mit `reason`. Wie ein Job nach dem Festschreiben läuft, wiederholt wird, seine Frist überschreitet und im Dead-Letter landet, zeigen die Tests in `packages/core/src/jobs.test.ts` und `packages/core/src/job-queue.test.ts`, mit einer Uhr, die der Test stellt.

## Einen Idempotency-Key ansehen

Den Server, den Workspace und das Token wie unter [Ein Event in der Outbox ansehen](#ein-event-in-der-outbox-ansehen) anlegen. Dieselbe Mutation zweimal mit demselben Key aufrufen, dann einmal mit anderer Eingabe:

```sh
for title in Plan Plan Other; do curl -s -X POST http://127.0.0.1:3123/api/workspaces/00000000-0000-4000-8000-00000000aaaa/operations/workbench/reference.createNote -H "Authorization: Bearer $(cat /tmp/workbench-verify.token)" -H 'Idempotency-Key: verify-1' -d "{\"title\":\"$title\"}"; echo; done
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c 'SELECT key, operation, output, created_at FROM core.idempotency_keys' -c 'SELECT count(*) FROM plugin_workbench__reference.notes'
```

Die ersten beiden Antworten sind gleich, mit derselben `id`; die dritte ist Problem Details mit Status 422 und `code` `idempotency_key_reused`. `core.idempotency_keys` hat eine Zeile mit dem Key `verify-1`, `workbench/reference.createNote` und der Antwort als JSON, und `plugin_workbench__reference.notes` hat genau eine Notiz. Dass der Cron-Job den Key nach 24 Stunden löscht und dass zwei gleichzeitige Aufrufe nur einmal ausführen, zeigen die Tests in `packages/core/src/idempotency-keys.test.ts`, mit einer Uhr, die der Test stellt.

## Ein Tool per MCP aufrufen

Den Server, den Workspace und das Token wie unter [Ein Event in der Outbox ansehen](#ein-event-in-der-outbox-ansehen) anlegen. Dann die Tools listen und die Referenz-Mutation als Tool aufrufen, einmal gültig und einmal mit leerem Titel:

```sh
for body in '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"workbench__reference_createNote","arguments":{"workspace":"00000000-0000-4000-8000-00000000aaaa","input":{"title":"Plan"}}}}' '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"workbench__reference_createNote","arguments":{"workspace":"00000000-0000-4000-8000-00000000aaaa","input":{"title":""}}}}'; do curl -s http://127.0.0.1:3123/api/mcp -H "Authorization: Bearer $(cat /tmp/workbench-verify.token)" -H 'Accept: application/json, text/event-stream' -H 'Content-Type: application/json' -H 'MCP-Protocol-Version: 2025-11-25' -d "$body"; echo; done
curl -si http://127.0.0.1:3123/api/mcp -H 'Accept: application/json, text/event-stream' -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":4,"method":"tools/list"}' | head -1
```

`tools/list` nennt die siebenundvierzig Tools des Cores, von `core_adoptWorkspaceLayout` bis `core_unlockSetting`, und `workbench__reference_createNote`, `workbench__reference_listNoteTemplates`, `workbench__reference_listNotes` und `workbench__reference_renameNote`, jedes mit `input` im `inputSchema`. `workspace` nennen nur die Tools der Operationen auf einem Workspace: `core_adoptWorkspaceLayout`, `core_clearWorkspaceSetting`, `core_findLayout`, `core_getWorkspaceLayout`, `core_grantMembership`, `core_linkObjects`, `core_listAuditEntries`, `core_listBacklinks`, `core_listLinks`, `core_listSettings`, `core_listWorkspaceLayouts`, `core_publishLayout`, `core_revokeMembership`, `core_saveLayout`, `core_searchObjects`, `core_setWorkspaceSetting` und die vier des Referenz-Plugins. Der erste Aufruf antwortet mit einem Textblock, der die Notiz als JSON enthält, wie der Body von `POST …/operations/workbench/reference.createNote`; der zweite mit `isError: true` und Problem Details mit `code` `invalid_input`. Ohne Token antwortet der Endpunkt mit `401 Unauthorized`.

## Eine Operation per CLI aufrufen

Den Server, den Workspace und das Token wie unter [Ein Event in der Outbox ansehen](#ein-event-in-der-outbox-ansehen) anlegen. Dann die Operationen listen, die Referenz-Mutation aufrufen, einmal gültig, einmal mit leerem Titel und einmal mit einer Eingabe, die kein JSON ist, und jeweils den Exit-Code ausgeben:

```sh
export WORKBENCH_URL=http://127.0.0.1:3123 WORKBENCH_TOKEN="$(cat /tmp/workbench-verify.token)"
bun run --silent workbench operations; echo "exit $?"
bun run --silent workbench workbench/reference create-note --workspace 00000000-0000-4000-8000-00000000aaaa --input '{"title":"Plan"}'; echo "exit $?"
bun run --silent workbench workbench/reference create-note --workspace 00000000-0000-4000-8000-00000000aaaa --input '{"title":""}'; echo "exit $?"
bun run --silent workbench workbench/reference create-note --workspace 00000000-0000-4000-8000-00000000aaaa --input '{title'; echo "exit $?"
curl -s http://127.0.0.1:3123/api/operations -H "Authorization: Bearer $WORKBENCH_TOKEN"
```

Die Liste nennt die sechsundvierzig Kommandos des Cores von `core adopt-workspace-layout` bis `core unlock-setting`, `workbench/reference create-note`, `workbench/reference list-notes` und `workbench/reference rename-note`, je mit dem Namen der Operation und ihrer Art, wie `GET /api/operations`; `exit 0`. Der erste Aufruf gibt die Notiz als JSON aus, wie der Body von `POST …/operations/workbench/reference.createNote`, mit `exit 0`; der zweite `invalid_input: …`, darunter `title: Too small: …` und die Korrelations-ID, mit `exit 1`; der dritte `--input is not JSON` und die Zeile `usage: workbench …`, mit `exit 2`, und das Log des Servers hat dafür keinen Eintrag `request completed`. Ohne `WORKBENCH_TOKEN` und ohne `~/.config/workbench/cli.json` endet jeder Aufruf mit `invalid configuration:` und `exit 2`; `grep -c "$WORKBENCH_TOKEN" /tmp/workbench-verify.log` zählt `0`.

## Ein Workspace-Layout veröffentlichen und übernehmen

Den Server, den Workspace und das Token wie unter [Ein Event in der Outbox ansehen](#ein-event-in-der-outbox-ansehen) anlegen. Als `owner` ein Layout veröffentlichen, die Workspace-Layouts listen, das veröffentlichte und eines, das es nicht gibt, öffnen, es als Kopie übernehmen und die Kopie ändern; die ID liegt danach in `/tmp/workbench-verify-layout.id`:

```sh
export TOKEN="$(cat /tmp/workbench-verify.token)" WORKSPACE=00000000-0000-4000-8000-00000000aaaa
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/core.publishLayout" -H "Authorization: Bearer $TOKEN" -d '{"name":"Review","layoutPlugin":"workbench/default-layout","regions":{"main":{"grid":"saved"}}}' | sed -E 's/.*"id":"([^"]+)".*/\1/' > /tmp/workbench-verify-layout.id
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/core.listWorkspaceLayouts" -H "Authorization: Bearer $TOKEN" -d '{"limit":10,"cursor":null}'; echo
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/core.getWorkspaceLayout" -H "Authorization: Bearer $TOKEN" -d "{\"workspaceLayout\":\"$(cat /tmp/workbench-verify-layout.id)\"}"; echo
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/core.getWorkspaceLayout" -H "Authorization: Bearer $TOKEN" -d '{"workspaceLayout":"00000000-0000-4000-8000-0000000000ff"}'; echo
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/core.adoptWorkspaceLayout" -H "Authorization: Bearer $TOKEN" -d "{\"workspaceLayout\":\"$(cat /tmp/workbench-verify-layout.id)\"}"; echo
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/core.saveLayout" -H "Authorization: Bearer $TOKEN" -d '{"layoutPlugin":"workbench/default-layout","regions":{}}'; echo
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c 'SELECT name, layout_plugin, regions FROM core.workspace_layouts' -c 'SELECT layout_plugin, regions FROM core.layouts'
```

Die Liste nennt `Review` mit `id`, `layoutPlugin` und `publishedAt`, ohne `regions`; das Öffnen antwortet mit `"regions":{"main":{"grid":"saved"}}`, die erfundene ID mit Problem Details mit Status 404 und `code` `object_not_found`. Die Übernahme antwortet mit `layout` und `savedAt`. Nach dem Speichern zeigt `core.workspace_layouts` weiter `{"main": {"grid": "saved"}}`, `core.layouts` die geänderte Kopie `{}`. Mit der Mitgliedschaft als `viewer` (`UPDATE core.memberships SET role = 'viewer'`) scheitert `core.publishLayout` mit 403 und `code` `missing_right`, Öffnen und Übernehmen gelingen weiter. Ohne Zeile in `core.memberships` antworten das Öffnen der echten und das der erfundenen ID gleich, mit 404 und `workspace_not_found`. Wie die Shell ein Workspace-Layout veröffentlicht, per URL öffnet und übernimmt und einem Nicht-Mitglied dieselbe Antwort und denselben Hinweis zeigt wie für eine erfundene ID, zeigen die Tests im Browser:

```sh
bun test packages/core/src/shell-end-to-end.test.ts -t "workspace layouts in a browser"
```

## Objekte im Objekt-Register finden

Den Server, den Workspace und das Token wie unter [Ein Event in der Outbox ansehen](#ein-event-in-der-outbox-ansehen) anlegen. Drei Notizen anlegen, dann die erste Seite der Suche nach `plan` mit nur einem Treffer holen, Register und Indizes ansehen:

```sh
export TOKEN="$(cat /tmp/workbench-verify.token)" WORKSPACE=00000000-0000-4000-8000-00000000aaaa
for title in Plan Planning Review; do curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/workbench/reference.createNote" -H "Authorization: Bearer $TOKEN" -d "{\"title\":\"$title\"}"; echo; done
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/core.searchObjects" -H "Authorization: Bearer $TOKEN" -d '{"query":"plan","limit":1,"cursor":null}'; echo
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c 'TABLE core.objects' -c "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'core' AND tablename = 'objects'"
```

Die Suche nennt nur `Plan` mit `"plugin":"workbench/reference"`, `"type":"note"` und der `id` der Notiz und einen `nextCursor`, der zu `Planning` weiterführt; `Review` beginnt nicht mit `plan`. `core.objects` hat je Notiz eine Zeile mit genau den Spalten `plugin`, `type`, `id`, `workspace_id` und `title`; die Indizes sind `objects_pkey` auf `(plugin, type, id)`, `objects_key_workspace_key` auf `(plugin, type, id, workspace_id)`, auf den die [Links](#objekte-verlinken) verweisen, und `objects_workspace_title_idx` auf `(workspace_id, lower(title) text_pattern_ops)`. Ohne Zeile in `core.memberships` antwortet die Suche mit 404 und `workspace_not_found`, wie für einen Workspace, den es nicht gibt. Dass die Suche über diesen Index liest und nicht das ganze Register, zeigt der Test mit `EXPLAIN` auf einem Register mit 20 000 Objekten:

```sh
bun test packages/core/src/object-register-storage.test.ts
```

## Objekte verlinken

Den Server wie unter [Server starten](#server-starten) starten, nachdem `workbench/reference` und `workbench/tasks` wie unter [Ein Plugin aktivieren](#ein-plugin-aktivieren) als aktiv markiert sind (für `workbench/tasks` mit `name = 'tasks'`), und den Workspace und das Token wie unter [Ein Event in der Outbox ansehen](#ein-event-in-der-outbox-ansehen) anlegen. Eine Notiz und eine Aufgabe anlegen, die Aufgabe als `workbench/tasks.derived-from` mit der Notiz verlinken, einmal mit einem Link-Typ, den kein Plugin deklariert, die Backlinks der Notiz holen, die Aufgabe entfernen und die Backlinks erneut holen:

```sh
export TOKEN="$(cat /tmp/workbench-verify.token)" WORKSPACE=00000000-0000-4000-8000-00000000aaaa
NOTE=$(curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/workbench/reference.createNote" -H "Authorization: Bearer $TOKEN" -d '{"title":"Minutes"}' | sed -E 's/.*"id":"([^"]+)".*/\1/')
TASK=$(curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/workbench/tasks.createTask" -H "Authorization: Bearer $TOKEN" -d '{"title":"Send the minutes"}' | sed -E 's/.*"id":"([^"]+)".*/\1/')
for type in workbench/tasks.derived-from workbench/tasks.blocks; do curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/core.linkObjects" -H "Authorization: Bearer $TOKEN" -d "{\"from\":{\"plugin\":\"workbench/tasks\",\"type\":\"task\",\"id\":\"$TASK\"},\"to\":{\"plugin\":\"workbench/reference\",\"type\":\"note\",\"id\":\"$NOTE\"},\"type\":\"$type\"}"; echo; done
BACKLINKS="{\"object\":{\"plugin\":\"workbench/reference\",\"type\":\"note\",\"id\":\"$NOTE\"},\"type\":\"workbench/tasks.derived-from\",\"limit\":10,\"cursor\":null}"
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/core.listBacklinks" -H "Authorization: Bearer $TOKEN" -d "$BACKLINKS"; echo
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/workbench/tasks.removeTask" -H "Authorization: Bearer $TOKEN" -d "{\"taskId\":\"$TASK\"}"; echo
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/core.listBacklinks" -H "Authorization: Bearer $TOKEN" -d "$BACKLINKS"; echo
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c 'TABLE core.links' -c "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'core' AND tablename = 'links'"
```

Das erste Verlinken antwortet mit `from`, `to` und `type`, das zweite mit Problem Details mit Status 422 und `code` `core.undeclared_link_type`. Die ersten Backlinks nennen die Aufgabe mit `"type":"workbench/tasks.derived-from"` und ihrem Titel `Send the minutes`; nach dem Entfernen der Aufgabe sind sie leer, und `core.links` hat keine Zeile mehr. Die Indizes sind `links_pkey` auf Ausgangsobjekt, Link-Typ und Zielobjekt und `links_to_type_idx` auf Zielobjekt, Link-Typ und Ausgangsobjekt. Ohne Zeile in `core.memberships` antworten die Backlinks mit 404 und `workspace_not_found`. Dass Links und Backlinks über diese Indizes lesen, nie die ganze Tabelle, zeigen die Tests mit `EXPLAIN` auf 80 000 Links:

```sh
bun test packages/core/src/links-storage.test.ts
```

## Einen Service und einen Extension Point zwischen Plugins nutzen

Den Server wie unter [Objekte verlinken](#objekte-verlinken) mit aktivem `workbench/reference` und `workbench/tasks` starten und Workspace und Token anlegen. Die Vorlagen für Notizen des Referenz-Plugins listen, zu denen `workbench/tasks` beiträgt, und `workbench/tasks` einen Titel für eine Notiz vorschlagen lassen, den es über den Service `NoteTitles` des Referenz-Plugins bildet:

```sh
export TOKEN="$(cat /tmp/workbench-verify.token)" WORKSPACE=00000000-0000-4000-8000-00000000aaaa
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/workbench/reference.listNoteTemplates" -H "Authorization: Bearer $TOKEN" -d '{}'; echo
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/workbench/tasks.suggestNoteTitle" -H "Authorization: Bearer $TOKEN" -d '{"taskTitle":"  Send   the minutes "}'; echo
```

Die Vorlagen sind `{"templates":[{"plugin":"workbench/tasks","key":"task-list","title":"Open tasks"}]}`, der Vorschlag `{"title":"Send the minutes"}`. `workbench/reference` mit `UPDATE core.plugins SET active = false WHERE publisher = 'workbench' AND name = 'reference'` deaktivieren und den Server neu starten: `workbench/tasks` lädt, das Log nennt vor `plugins started` den Eintrag `contribution dropped` mit `"plugin":"workbench/tasks"`, `"extensionPoint":"workbench/reference.noteTemplates"` und `"reason":"plugin_not_active"`, und der Vorschlag ist `{"title":null}`. Dass ein schemawidriger Beitrag als `contribution rejected` abgelehnt wird, ohne das beitragende Plugin zu verwerfen, und dass mehrere Plugins denselben Service-Contract zugleich implementieren, zeigen die Tests mit Fixture-Plugins:

```sh
bun test packages/core/src/extension-points.test.ts packages/core/src/services.test.ts
```

## Workspaces, Mitgliedschaften und Rollen über Operationen verwalten

Einen Service-Account als Instanz-Admin und einen zweiten als Mitglied anlegen, dann den Server wie unter [Server starten](#server-starten) starten, aber mit dem Admin in `INSTANCE_ADMIN_SERVICE_ACCOUNTS`:

```sh
DATABASE_URL=postgres://workbench:workbench@127.0.0.1:54329/workbench_verify SECRETS_KEY=dmVyaWZ5LXNlY3JldHMta2V5LW9mLXdvcmtiZW5jaCE= bun packages/core/src/create-service-account.ts --name admin --valid-days 1 > /tmp/workbench-verify-admin.json
DATABASE_URL=postgres://workbench:workbench@127.0.0.1:54329/workbench_verify SECRETS_KEY=dmVyaWZ5LXNlY3JldHMta2V5LW9mLXdvcmtiZW5jaCE= bun packages/core/src/create-service-account.ts --name member --valid-days 1 > /tmp/workbench-verify-member.json
DATABASE_URL=postgres://workbench:workbench@127.0.0.1:54329/workbench_verify SECRETS_KEY=dmVyaWZ5LXNlY3JldHMta2V5LW9mLXdvcmtiZW5jaCE= PORT=3123 INSTANCE_ADMIN_SERVICE_ACCOUNTS="$(sed -E 's/.*"serviceAccount":"([^"]+)".*/\1/' /tmp/workbench-verify-admin.json)" bun packages/core/src/main.ts > /tmp/workbench-verify.log 2>&1 & echo $! > /tmp/workbench-verify.pid
```

Der Admin legt einen Workspace an, definiert die Rolle `reader` mit nur `workbench/reference.note.read` und gibt sie dem Mitglied; die ID des Workspace liegt danach in `/tmp/workbench-verify.workspace`:

```sh
export ADMIN="$(sed -E 's/.*"token":"([^"]+)".*/\1/' /tmp/workbench-verify-admin.json)" MEMBER="$(sed -E 's/.*"token":"([^"]+)".*/\1/' /tmp/workbench-verify-member.json)" MEMBER_ID="$(sed -E 's/.*"serviceAccount":"([^"]+)".*/\1/' /tmp/workbench-verify-member.json)"
curl -s -X POST http://127.0.0.1:3123/api/operations/core.createWorkspace -H "Authorization: Bearer $ADMIN" -d '{"name":"Verify"}' | sed -E 's/.*"id":"([^"]+)".*/\1/' > /tmp/workbench-verify.workspace
curl -s -X POST http://127.0.0.1:3123/api/operations/core.defineRole -H "Authorization: Bearer $ADMIN" -d '{"name":"reader","rights":["workbench/reference.note.read"]}'; echo
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$(cat /tmp/workbench-verify.workspace)/operations/core.grantMembership" -H "Authorization: Bearer $ADMIN" -d "{\"actor\":{\"kind\":\"service_account\",\"id\":\"$MEMBER_ID\"},\"role\":\"reader\"}"; echo
```

Dann als Mitglied die eigenen Workspaces listen, Notizen listen und eine anlegen, und als Mitglied einen Workspace anlegen:

```sh
curl -s -X POST http://127.0.0.1:3123/api/operations/core.listWorkspaces -H "Authorization: Bearer $MEMBER" -d '{"limit":10,"cursor":null}'; echo
for operation in listNotes createNote; do curl -s -o /dev/null -w "%{http_code}\n" -X POST "http://127.0.0.1:3123/api/workspaces/$(cat /tmp/workbench-verify.workspace)/operations/workbench/reference.$operation" -H "Authorization: Bearer $MEMBER" -d '{"limit":10,"title":"Plan"}'; done
curl -s -X POST http://127.0.0.1:3123/api/operations/core.createWorkspace -H "Authorization: Bearer $MEMBER" -d '{"name":"Mine"}'; echo
curl -s -X POST http://127.0.0.1:3123/api/operations/core.listInstanceAuditEntries -H "Authorization: Bearer $ADMIN" -d '{"limit":10,"cursor":null}'; echo
```

`core.listWorkspaces` nennt genau den Workspace `Verify` mit `"role":"reader"`. `workbench/reference.listNotes` antwortet `200`; `workbench/reference.createNote` mit `403`, weil `reader` nur `workbench/reference.note.read` hat. Das Anlegen durch das Mitglied scheitert mit `403` und `code` `not_instance_admin`. Das Audit der Instanz nennt, die neuesten zuerst, den verweigerten `core.createWorkspace` des Mitglieds (`denied`, `not_instance_admin`), sein verweigertes `workbench/reference.createNote` (`missing_right`), `core.grantMembership` mit dem Workspace und dem Mitglied in `member`, `core.defineRole` mit `"workspace":null` und `core.createWorkspace` mit dem angelegten Workspace. In der Datenbank zeigt sich dasselbe:

```sh
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c 'TABLE core.roles' -c 'TABLE core.role_rights' -c 'SELECT workspace_id, actor_kind, role FROM core.memberships'
```

`core.roles` nennt `owner`, `editor`, `viewer` und `reader`, `core.role_rights` nur `reader | workbench/reference.note.read`. Ohne `INSTANCE_ADMIN_SERVICE_ACCOUNTS` antwortet auch der Admin mit `403 not_instance_admin`.

## Settings setzen und sperren

Server, Admin, Mitglied und Workspace wie im Abschnitt davor anlegen. Der Admin macht das Mitglied zum `owner`, setzt den Wert der Instanz, das Mitglied den des Workspace und seinen eigenen; dann versucht das Mitglied zu sperren, der Admin sperrt, und Mitglied und Admin setzen erneut einen Wert:

```sh
export ADMIN="$(sed -E 's/.*"token":"([^"]+)".*/\1/' /tmp/workbench-verify-admin.json)" MEMBER="$(sed -E 's/.*"token":"([^"]+)".*/\1/' /tmp/workbench-verify-member.json)" MEMBER_ID="$(sed -E 's/.*"serviceAccount":"([^"]+)".*/\1/' /tmp/workbench-verify-member.json)" WORKSPACE="$(cat /tmp/workbench-verify.workspace)"
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/core.grantMembership" -H "Authorization: Bearer $ADMIN" -d "{\"actor\":{\"kind\":\"service_account\",\"id\":\"$MEMBER_ID\"},\"role\":\"owner\"}"; echo
curl -s -X POST http://127.0.0.1:3123/api/operations/core.setInstanceSetting -H "Authorization: Bearer $ADMIN" -d '{"setting":"workbench/reference.noteOrder","value":"oldestFirst"}'; echo
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/core.setWorkspaceSetting" -H "Authorization: Bearer $MEMBER" -d '{"setting":"workbench/reference.noteOrder","value":"newestFirst"}'; echo
curl -s -X POST http://127.0.0.1:3123/api/operations/core.setUserSetting -H "Authorization: Bearer $MEMBER" -d '{"setting":"workbench/reference.noteOrder","value":"oldestFirst"}'; echo
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/core.listSettings" -H "Authorization: Bearer $MEMBER" -d '{}'; echo
curl -s -X POST http://127.0.0.1:3123/api/operations/core.lockSetting -H "Authorization: Bearer $MEMBER" -d '{"setting":"workbench/reference.noteOrder"}'; echo
curl -s -X POST http://127.0.0.1:3123/api/operations/core.lockSetting -H "Authorization: Bearer $ADMIN" -d '{"setting":"workbench/reference.noteOrder"}'; echo
curl -s -X POST http://127.0.0.1:3123/api/operations/core.setUserSetting -H "Authorization: Bearer $MEMBER" -d '{"setting":"workbench/reference.noteOrder","value":"newestFirst"}'; echo
curl -s -X POST http://127.0.0.1:3123/api/operations/core.setInstanceSetting -H "Authorization: Bearer $ADMIN" -d '{"setting":"workbench/reference.noteOrder","value":"sideways"}'; echo
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations/core.listSettings" -H "Authorization: Bearer $MEMBER" -d '{}'; echo
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c 'TABLE core.instance_setting_values' -c 'TABLE core.workspace_setting_values' -c 'TABLE core.user_setting_values' -c 'TABLE core.setting_locks'
```

Die erste Liste nennt `workbench/reference.noteOrder` mit dem JSON Schema (`"enum":["newestFirst","oldestFirst"]`), den Ebenen `instance`, `workspace` und `user`, dem Default `newestFirst`, den drei Werten in `values` und `"effective":{"level":"user","value":"oldestFirst"}`. Das Sperren durch das Mitglied scheitert mit `403` und `code` `not_instance_admin`, das des Admins antwortet mit `"isLocked":true`. Danach scheitert der Wert des Mitglieds mit `409` und `core.setting_locked`, der Wert `sideways` des Admins mit `422` und `core.invalid_setting_value`. Die zweite Liste nennt `"isLocked":true` und `"effective":{"level":"instance","value":"oldestFirst"}`; die Werte von Workspace und Mitglied stehen weiter in `values` und in den Tabellen, je eine Zeile, ebenso die Sperre in `core.setting_locks`.

Wie die Shell `workbench/reference.noteOrder` aus seinem JSON Schema rendert, wie ein Nutzer seinen Wert und der Owner den des Workspace setzt, ein Viewer und ein Nicht-Admin abgelehnt werden und der Instanz-Admin den Wert der Instanz setzt und sperrt, zeigen die Tests im Browser:

```sh
bun test packages/core/src/shell-end-to-end.test.ts -t "settings in a browser"
```

## Commands und persönliche Tastenkürzel

Server, Admin, Mitglied und Workspace wie unter [Workspaces, Mitgliedschaften und Rollen über Operationen verwalten](#workspaces-mitgliedschaften-und-rollen-über-operationen-verwalten) anlegen; dort hat das Mitglied die Rolle `reader` mit nur `workbench/reference.note.read`. Die aufrufbaren Operationen des Mitglieds und des Admins im Workspace listen, dann setzt das Mitglied ein persönliches Tastenkürzel, versucht dasselbe für ein zweites Command und listet seine Kürzel; der Admin listet seine:

```sh
export ADMIN="$(sed -E 's/.*"token":"([^"]+)".*/\1/' /tmp/workbench-verify-admin.json)" MEMBER="$(sed -E 's/.*"token":"([^"]+)".*/\1/' /tmp/workbench-verify-member.json)" WORKSPACE="$(cat /tmp/workbench-verify.workspace)"
curl -s "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations" -H "Authorization: Bearer $MEMBER"; echo
curl -s "http://127.0.0.1:3123/api/workspaces/$WORKSPACE/operations" -H "Authorization: Bearer $ADMIN"; echo
curl -s -X POST http://127.0.0.1:3123/api/operations/core.setShortcut -H "Authorization: Bearer $MEMBER" -d '{"command":"workbench/reference.createNote","shortcut":"Ctrl+Alt+J"}'; echo
curl -s -X POST http://127.0.0.1:3123/api/operations/core.setShortcut -H "Authorization: Bearer $MEMBER" -d '{"command":"workbench/reference.showSummary","shortcut":"Ctrl+Alt+J"}'; echo
curl -s -X POST http://127.0.0.1:3123/api/operations/core.listShortcuts -H "Authorization: Bearer $MEMBER" -d '{}'; echo
curl -s -X POST http://127.0.0.1:3123/api/operations/core.listShortcuts -H "Authorization: Bearer $ADMIN" -d '{}'; echo
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c 'TABLE core.shortcuts'
```

Die erste Liste nennt nur `workbench/reference.listNotes`, weil `reader` kein anderes Recht hat, also weder `workbench/reference.createNote` noch eine Operation auf der Instanz. Die des Admins, der kein Mitglied ist, nennt nur `core.grantMembership` und `core.revokeMembership`. Das erste Kürzel antwortet mit Command und Kürzel, das zweite mit `409` und `core.shortcut_taken`. Die Kürzel des Mitglieds nennen `workbench/reference.createNote` mit `Ctrl+Alt+J`, die des Admins keins; `core.shortcuts` hat genau eine Zeile. Ein Kürzel wie `"J"` oder `"Alt+Ctrl+J"` scheitert mit `400` `invalid_input`.

Wie die Shell die Commands des Referenz-Plugins in der Palette listet und ausführt, einem `viewer` „Notiz anlegen“ weder zeigt noch per Kürzel ausführt, und wie ein aufgezeichnetes Kürzel ein Neuladen übersteht und nur für diesen Nutzer gilt, alles per Tastatur und mit axe-core geprüft, zeigen die Tests im Browser:

```sh
bun test packages/core/src/shell-end-to-end.test.ts -t "command palette in a browser|keyboard shortcuts in a browser"
```

## Ein persönliches Secret hinterlegen

Den Server und das Token wie unter [Ein Event in der Outbox ansehen](#ein-event-in-der-outbox-ansehen) anlegen. Der Service-Account hinterlegt ein Secret und listet seine Secrets, danach ein Blick in die Tabelle und ins Log:

```sh
curl -s -X POST http://127.0.0.1:3123/api/operations/core.setPersonalSecret -H "Authorization: Bearer $(cat /tmp/workbench-verify.token)" -d '{"name":"forge.token","value":"ghp_verify-token"}'
curl -s -X POST http://127.0.0.1:3123/api/operations/core.listPersonalSecrets -H "Authorization: Bearer $(cat /tmp/workbench-verify.token)" -d '{}'
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c "SELECT scope, name, octet_length(nonce) AS nonce_bytes, octet_length(ciphertext) AS ciphertext_bytes, position(convert_to('ghp_', 'UTF8') IN ciphertext) AS plaintext_at FROM core.secrets"
grep -c 'ghp_verify-token' /tmp/workbench-verify.log
```

Die erste Antwort nennt `name`, `scope` `service_account` und `updatedAt`, die zweite `secrets` mit `name`, `scope`, `createdAt` und `updatedAt`; keine nennt den Wert. `core.secrets` hält 12 Bytes Nonce und 32 Bytes Chiffretext (16 Bytes mehr als der Wert), `plaintext_at` ist `0`, und `grep -c` zählt `0`. Ein Neustart mit einem anderen `SECRETS_KEY` lässt die Zeile stehen, aber ein Plugin, das sie mit `ctx.findSecret` liest, scheitert dann mit `internal_error` und `UnopenableSecretError` im Log. Wie ein Plugin ein Secret je Scope liest und ohne die Capability `secrets` abgewiesen wird, zeigen die Tests in `packages/core/src/plugin-secrets.test.ts`; dass keine Zeile des Schemas `core`, keine Antwort und kein Log-Eintrag den Wert enthält, die in `packages/core/src/secrets-at-rest.test.ts`.

## Mit lokalem Passwort anmelden

Einen Nutzer anlegen, das Passwort aus einer Datei, und den Server wie unter [Server starten](#server-starten) starten, aber mit dem Nutzer in `INSTANCE_ADMIN_USERS`:

```sh
printf 'correct horse battery staple\n' > /tmp/workbench-verify.password
DATABASE_URL=postgres://workbench:workbench@127.0.0.1:54329/workbench_verify SECRETS_KEY=dmVyaWZ5LXNlY3JldHMta2V5LW9mLXdvcmtiZW5jaCE= bun run --silent create-user --name admin < /tmp/workbench-verify.password > /tmp/workbench-verify-user.json
DATABASE_URL=postgres://workbench:workbench@127.0.0.1:54329/workbench_verify SECRETS_KEY=dmVyaWZ5LXNlY3JldHMta2V5LW9mLXdvcmtiZW5jaCE= PORT=3123 INSTANCE_ADMIN_USERS="$(sed -E 's/.*"user":"([^"]+)".*/\1/' /tmp/workbench-verify-user.json)" bun packages/core/src/main.ts > /tmp/workbench-verify.log 2>&1 & echo $! > /tmp/workbench-verify.pid
```

Anmelden; Cookie und CSRF-Token liegen danach in Dateien, weil `curl` ein `Secure`-Cookie nicht über `http://127.0.0.1` zurückschickt:

```sh
curl -si -X POST http://127.0.0.1:3123/api/session -H 'Content-Type: application/json' -d "{\"name\":\"admin\",\"password\":\"$(cat /tmp/workbench-verify.password)\"}" > /tmp/workbench-verify-login.txt
grep -i '^set-cookie' /tmp/workbench-verify-login.txt | sed -E 's/.*(__Host-workbench-session=[^;]+).*/\1/' > /tmp/workbench-verify.cookie
tail -1 /tmp/workbench-verify-login.txt | sed -E 's/.*"csrfToken":"([^"]+)".*/\1/' > /tmp/workbench-verify.csrf
grep -i '^set-cookie' /tmp/workbench-verify-login.txt
```

Die Zeile nennt `__Host-workbench-session=wbs_…; Path=/; Max-Age=43200; Secure; HttpOnly; SameSite=Strict`. Als Nutzer einen Workspace anlegen, einmal mit und einmal ohne CSRF-Token, dann fünf falsche Passwörter und das richtige:

```sh
curl -s -X POST http://127.0.0.1:3123/api/operations/core.createWorkspace -H "Cookie: $(cat /tmp/workbench-verify.cookie)" -H "X-CSRF-Token: $(cat /tmp/workbench-verify.csrf)" -d '{"name":"Verify"}'; echo
curl -s -o /dev/null -w "%{http_code}\n" -X POST http://127.0.0.1:3123/api/operations/core.createWorkspace -H "Cookie: $(cat /tmp/workbench-verify.cookie)" -d '{"name":"Other"}'
for i in 1 2 3 4 5; do curl -s -o /dev/null -w "%{http_code} " -X POST http://127.0.0.1:3123/api/session -H 'Content-Type: application/json' -d '{"name":"admin","password":"wrong"}'; done; echo
curl -si -X POST http://127.0.0.1:3123/api/session -H 'Content-Type: application/json' -d "{\"name\":\"admin\",\"password\":\"$(cat /tmp/workbench-verify.password)\"}" | grep -i '^HTTP\|^retry-after'
curl -s -X POST http://127.0.0.1:3123/api/operations/core.listInstanceAuditEntries -H "Cookie: $(cat /tmp/workbench-verify.cookie)" -H "X-CSRF-Token: $(cat /tmp/workbench-verify.csrf)" -d '{"limit":10,"cursor":null}'; echo
```

Der erste Aufruf antwortet mit dem Workspace `Verify`, der zweite mit `403` (`invalid_csrf_token`, im Log `request refused`). Die Anmeldungen antworten `401 401 401 401 401`, dann `429` mit `Retry-After: 900`, obwohl das Passwort stimmt. Das Audit nennt, die neuesten zuerst, `login_failed` mit `throttled`, `login_failed` mit `wrong_password` (einmal je Minute), `core.createWorkspace` mit `"actor":{"kind":"user",…}` und `"apiTokenId":null` und `logged_in`; das Log nennt `login failed` mit `reason` und `user logged in`, aber nie das Passwort: `grep -c "$(cat /tmp/workbench-verify.password)" /tmp/workbench-verify.log` zählt `0`. Abmelden, danach gilt das Cookie nicht mehr:

```sh
curl -si -X DELETE http://127.0.0.1:3123/api/session -H "Cookie: $(cat /tmp/workbench-verify.cookie)" -H "X-CSRF-Token: $(cat /tmp/workbench-verify.csrf)" | grep -i '^HTTP\|^set-cookie'
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3123/api/session -H "Cookie: $(cat /tmp/workbench-verify.cookie)"
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c 'SELECT name, left(password_hash, 10) FROM core.users' -c 'TABLE core.login_throttles'
```

Die Abmeldung antwortet `204` und setzt das Cookie mit `Max-Age=0`, die Session danach `401`. `core.users` zeigt nur einen Hash, der mit `$argon2id$` beginnt; `core.login_throttles` hält eine Zeile mit dem SHA-256-Hash von `admin` in `name_hash` (nicht den Namen) und `attempts` `6`, bis `core.removeElapsedLoginThrottles` die Zeile nach dem Fenster von 15 Minuten löscht.

## Über eine Einladung beitreten

Den Server und den Admin wie unter [Workspaces, Mitgliedschaften und Rollen über Operationen verwalten](#workspaces-mitgliedschaften-und-rollen-über-operationen-verwalten) starten und den Workspace dort anlegen. Der Admin legt eine Einladung als `editor` an; ihr Token und ihre ID liegen danach in Dateien:

```sh
export ADMIN="$(sed -E 's/.*"token":"([^"]+)".*/\1/' /tmp/workbench-verify-admin.json)"
curl -s -X POST http://127.0.0.1:3123/api/operations/core.createInvitation -H "Authorization: Bearer $ADMIN" -d "{\"workspace\":\"$(cat /tmp/workbench-verify.workspace)\",\"role\":\"editor\",\"validDays\":7}" > /tmp/workbench-verify-invitation.json
sed -E 's/.*"token":"([^"]+)".*/\1/' /tmp/workbench-verify-invitation.json > /tmp/workbench-verify-invitation.token
cat /tmp/workbench-verify-invitation.json; echo
```

Die Antwort nennt `id`, `token` (`wbi_…`), den Workspace, `"role":"editor"` und `expiresAt` sieben Tage später. Einlösen, dann ein zweites Mal mit anderem Namen:

```sh
for name in carol dave; do curl -s -o /dev/null -w "%{http_code}\n" -X POST http://127.0.0.1:3123/api/session/invitation -H 'Content-Type: application/json' -d "{\"token\":\"$(cat /tmp/workbench-verify-invitation.token)\",\"name\":\"$name\",\"password\":\"correct horse battery staple\"}"; done
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c 'SELECT left(token_hash, 12), role, redeemed_at IS NOT NULL AS redeemed, user_id FROM core.invitations' -c "SELECT actor_kind, role FROM core.memberships WHERE actor_kind = 'user'" -c "SELECT result, login_failure FROM core.audit_entries WHERE operation IS NULL ORDER BY occurred_at"
grep -c "$(cat /tmp/workbench-verify-invitation.token)" /tmp/workbench-verify.log
```

Die Einlösungen antworten `200` und `401`; das Log nennt für die zweite `login failed` mit `reason` `invitation_redeemed`. `core.invitations` zeigt nur den Hash, die Einladung als eingelöst und die ID von `carol`, `core.memberships` eine Mitgliedschaft `user | editor`, das Audit `user_created`, `logged_in` und `login_failed | invalid_invitation`, und `grep -c` zählt `0`. Widerruf, Ablauf und gleichzeitige Einlösungen zeigen die Tests in `packages/core/src/invitations.test.ts`.

## Einen Service-Account für einen Agent einrichten

Den Server und den Admin wie unter [Workspaces, Mitgliedschaften und Rollen über Operationen verwalten](#workspaces-mitgliedschaften-und-rollen-über-operationen-verwalten) starten und den Workspace dort anlegen. Der Admin legt einen Service-Account an, gibt ihm die Rolle `editor` und ein Token für sieben Tage; ID und Token liegen danach in Dateien:

```sh
export ADMIN="$(sed -E 's/.*"token":"([^"]+)".*/\1/' /tmp/workbench-verify-admin.json)"
curl -s -X POST http://127.0.0.1:3123/api/operations/core.createServiceAccount -H "Authorization: Bearer $ADMIN" -d '{"name":"agent"}' | sed -E 's/.*"id":"([^"]+)".*/\1/' > /tmp/workbench-verify-agent.id
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$(cat /tmp/workbench-verify.workspace)/operations/core.grantMembership" -H "Authorization: Bearer $ADMIN" -d "{\"actor\":{\"kind\":\"service_account\",\"id\":\"$(cat /tmp/workbench-verify-agent.id)\"},\"role\":\"editor\"}"; echo
curl -s -X POST http://127.0.0.1:3123/api/operations/core.createServiceAccountApiToken -H "Authorization: Bearer $ADMIN" -d "{\"serviceAccount\":\"$(cat /tmp/workbench-verify-agent.id)\",\"validDays\":7,\"operations\":null,\"workspaces\":null}" | sed -E 's/.*"token":"([^"]+)".*/\1/' > /tmp/workbench-verify-agent.token
```

Dann als Agent eine Notiz anlegen, sich mit dem Namen und dem Token als Passwort anmelden und als Admin das Audit lesen:

```sh
curl -s -o /dev/null -w "%{http_code}\n" -X POST "http://127.0.0.1:3123/api/workspaces/$(cat /tmp/workbench-verify.workspace)/operations/workbench/reference.createNote" -H "Authorization: Bearer $(cat /tmp/workbench-verify-agent.token)" -d '{"title":"Plan"}'
curl -s -o /dev/null -w "%{http_code}\n" -X POST http://127.0.0.1:3123/api/session -H 'Content-Type: application/json' -d "{\"name\":\"agent\",\"password\":\"$(cat /tmp/workbench-verify-agent.token)\"}"
curl -s -X POST http://127.0.0.1:3123/api/operations/core.listInstanceAuditEntries -H "Authorization: Bearer $ADMIN" -d '{"limit":10,"cursor":null}'; echo
grep -c "$(cat /tmp/workbench-verify-agent.token)" /tmp/workbench-verify.log
```

Die Notiz antwortet `200`, die Anmeldung `401`. Das Audit nennt, die neuesten zuerst, `login_failed` mit `unknown_user`, `workbench/reference.createNote` mit dem Agent als `actor` (`"kind":"service_account"`), `core.createServiceAccountApiToken` mit dem Agent in `member`, dem Token in `subjectApiTokenId` und dessen Ablauf und Scope in `subjectApiTokenLimits` (`"operations":null,"workspaces":null`), `core.grantMembership` und `core.createServiceAccount`, je mit dem Admin als `actor`; `grep -c` zählt `0`. Mit dem Token des Mitglieds statt `$ADMIN` antwortet jede Operation dieses Abschnitts, deren Name `ServiceAccount` enthält, mit `403 not_instance_admin`. Die Liste der Service-Accounts nennt `agent`, `member` und `admin`, die neuesten zuerst und je mit `"deactivatedAt":null`, über den Index `service_accounts_created_at_id_idx` aus der Migration `0037_index_service_accounts_by_creation.sql`:

```sh
curl -s -X POST http://127.0.0.1:3123/api/operations/core.listServiceAccounts -H "Authorization: Bearer $ADMIN" -d '{"limit":10,"cursor":null}'; echo
```

Der Admin sieht die Tokens des Agents, widerruft das Token, benennt den Agent um und deaktiviert ihn; dazwischen ruft der Agent mit seinem Token auf, zuletzt versucht der Admin, ihm ein neues Token und eine Mitgliedschaft zu geben:

```sh
export ADMIN="$(sed -E 's/.*"token":"([^"]+)".*/\1/' /tmp/workbench-verify-admin.json)"
curl -s -X POST http://127.0.0.1:3123/api/operations/core.listServiceAccountApiTokens -H "Authorization: Bearer $ADMIN" -d "{\"serviceAccount\":\"$(cat /tmp/workbench-verify-agent.id)\",\"limit\":10,\"cursor\":null}" | tee /tmp/workbench-verify-agent-tokens.json; echo
curl -s -X POST http://127.0.0.1:3123/api/operations/core.revokeServiceAccountApiToken -H "Authorization: Bearer $ADMIN" -d "{\"serviceAccount\":\"$(cat /tmp/workbench-verify-agent.id)\",\"id\":\"$(sed -E 's/.*"apiTokens":\[\{"id":"([^"]+)".*/\1/' /tmp/workbench-verify-agent-tokens.json)\"}"; echo
curl -s -o /dev/null -w "%{http_code}\n" -X POST http://127.0.0.1:3123/api/operations/core.listWorkspaces -H "Authorization: Bearer $(cat /tmp/workbench-verify-agent.token)" -d '{"limit":10,"cursor":null}'
curl -s -X POST http://127.0.0.1:3123/api/operations/core.renameServiceAccount -H "Authorization: Bearer $ADMIN" -d "{\"serviceAccount\":\"$(cat /tmp/workbench-verify-agent.id)\",\"name\":\"retired agent\"}"; echo
curl -s -X POST http://127.0.0.1:3123/api/operations/core.deactivateServiceAccount -H "Authorization: Bearer $ADMIN" -d "{\"serviceAccount\":\"$(cat /tmp/workbench-verify-agent.id)\"}"; echo
curl -s -o /dev/null -w "%{http_code}\n" -X POST http://127.0.0.1:3123/api/operations/core.createServiceAccountApiToken -H "Authorization: Bearer $ADMIN" -d "{\"serviceAccount\":\"$(cat /tmp/workbench-verify-agent.id)\",\"validDays\":7,\"operations\":null,\"workspaces\":null}"
curl -s -o /dev/null -w "%{http_code}\n" -X POST "http://127.0.0.1:3123/api/workspaces/$(cat /tmp/workbench-verify.workspace)/operations/core.grantMembership" -H "Authorization: Bearer $ADMIN" -d "{\"actor\":{\"kind\":\"service_account\",\"id\":\"$(cat /tmp/workbench-verify-agent.id)\"},\"role\":\"owner\"}"
```

Die Liste nennt das eine Token des Agents mit `"revokedAt":null`, nie den Klartext; der Widerruf antwortet mit `serviceAccount`, `id` und `revokedAt`, und der Aufruf des Agents danach mit `401` (im Log `request not authenticated` mit `reason` `revoked_token`). Das Umbenennen antwortet mit `"name":"retired agent"` und `"deactivatedAt":null`, das Deaktivieren mit dem Zeitpunkt in `deactivatedAt`; die beiden letzten Aufrufe antworten `422` (`core.service_account_deactivated`). Ein Token, das beim Deaktivieren noch gilt, scheitert danach ebenfalls mit `401`, im Log mit `reason` `deactivated_service_account`. `core.listServiceAccounts` nennt den Agent weiter, jetzt mit `deactivatedAt`. Mit der ID des Admins statt der des Agents antworten `core.createServiceAccountApiToken`, `core.revokeServiceAccountApiToken` und `core.deactivateServiceAccount` mit `422` (`core.instance_admin_service_account`), und das Audit nennt den Versuch als `denied` mit `reason` `instance_admin_service_account`; eine Mitgliedschaft für einen Akteur, den es nicht gibt, etwa `{"kind":"user","id":"00000000-0000-4000-8000-000000000000"}`, scheitert mit `404` (`core.user_not_found`).

## Einen Nutzer deaktivieren und löschen

Den Server und den Admin wie unter [Workspaces, Mitgliedschaften und Rollen über Operationen verwalten](#workspaces-mitgliedschaften-und-rollen-über-operationen-verwalten) starten und den Workspace dort anlegen. Einen Nutzer `alice` anlegen, ihm die Rolle `editor` geben und ihn anmelden; ID, Cookie und CSRF-Token liegen danach in Dateien:

```sh
export ADMIN="$(sed -E 's/.*"token":"([^"]+)".*/\1/' /tmp/workbench-verify-admin.json)"
printf 'correct horse battery staple\n' > /tmp/workbench-verify.password
DATABASE_URL=postgres://workbench:workbench@127.0.0.1:54329/workbench_verify SECRETS_KEY=dmVyaWZ5LXNlY3JldHMta2V5LW9mLXdvcmtiZW5jaCE= bun run --silent create-user --name alice < /tmp/workbench-verify.password | sed -E 's/.*"user":"([^"]+)".*/\1/' > /tmp/workbench-verify-alice.id
curl -s -X POST "http://127.0.0.1:3123/api/workspaces/$(cat /tmp/workbench-verify.workspace)/operations/core.grantMembership" -H "Authorization: Bearer $ADMIN" -d "{\"actor\":{\"kind\":\"user\",\"id\":\"$(cat /tmp/workbench-verify-alice.id)\"},\"role\":\"editor\"}"; echo
curl -si -X POST http://127.0.0.1:3123/api/session -H 'Content-Type: application/json' -d "{\"name\":\"alice\",\"password\":\"$(cat /tmp/workbench-verify.password)\"}" > /tmp/workbench-verify-login.txt
grep -i '^set-cookie' /tmp/workbench-verify-login.txt | sed -E 's/.*(__Host-workbench-session=[^;]+).*/\1/' > /tmp/workbench-verify.cookie
```

Deaktivieren, dann mit der Session aufrufen, erneut anmelden, löschen und das Audit lesen:

```sh
curl -s -X POST http://127.0.0.1:3123/api/operations/core.deactivateUser -H "Authorization: Bearer $ADMIN" -d "{\"user\":\"$(cat /tmp/workbench-verify-alice.id)\"}"; echo
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3123/api/session -H "Cookie: $(cat /tmp/workbench-verify.cookie)"
curl -s -o /dev/null -w "%{http_code}\n" -X POST http://127.0.0.1:3123/api/session -H 'Content-Type: application/json' -d "{\"name\":\"alice\",\"password\":\"$(cat /tmp/workbench-verify.password)\"}"
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c 'SELECT name, version, workspace_id, payload FROM core.events'
curl -s -X POST http://127.0.0.1:3123/api/operations/core.deleteUser -H "Authorization: Bearer $ADMIN" -d "{\"user\":\"$(cat /tmp/workbench-verify-alice.id)\"}"; echo
curl -s -X POST http://127.0.0.1:3123/api/operations/core.listInstanceAuditEntries -H "Authorization: Bearer $ADMIN" -d '{"limit":10,"cursor":null}' | grep -c "$(cat /tmp/workbench-verify-alice.id)"
```

Die Deaktivierung antwortet mit `alice` und dem Zeitpunkt in `deactivatedAt`, die Session danach mit `401` (im Log `request not authenticated` mit `reason` `deactivated_user`), die Anmeldung trotz richtigem Passwort mit `401`. `core.events` nennt `core.UserDeactivated` in Version 1 mit dem Workspace und `{"user": …}`. Die Löschung antwortet nur mit `deletedAt`, und `grep -c` zählt `0`: Das Audit nennt `core.deleteUser` ohne `member`, `core.deactivateUser`, `login_failed` mit `deactivated_user`, `logged_in` und `core.grantMembership` mit dem Pseudonym statt der ID. Mit dem Token des Mitglieds statt `$ADMIN` antworten beide Operationen mit `403 not_instance_admin`; die Löschung eines Nutzers, der nicht deaktiviert ist, mit `422` (`core.user_not_deactivated`).

## Über den OIDC-Provider anmelden

Einen echten OIDC-Provider braucht die Verifikation nicht: Den ganzen Ablauf mit State, Nonce, Signatur, Zuordnung und dem Nutzer, den die erste Anmeldung einer OIDC-Identität anlegt (Name aus den Claims, besetzter Name, gleichzeitige erste Anmeldungen, kein lokales Passwort), zeigen die Tests in `packages/core/src/oidc-login.test.ts` gegen den Fake-Provider aus `packages/core/src/testing/fake-oidc-provider.ts`, ohne Netz. Von Hand lässt sich zeigen, wie die Konfiguration den Start bestimmt. Ohne OIDC-Variablen, mit dem Server wie unter [Server starten](#server-starten):

```sh
curl -si http://127.0.0.1:3123/api/session/oidc | head -1
```

Die Antwort ist `404` (`route_not_found`), der lokale Login bleibt. Mit nur einem Teil der Variablen bricht der Start ab:

```sh
DATABASE_URL=postgres://workbench:workbench@127.0.0.1:54329/workbench_verify SECRETS_KEY=dmVyaWZ5LXNlY3JldHMta2V5LW9mLXdvcmtiZW5jaCE= OIDC_ISSUER=https://idp.example bun packages/core/src/main.ts; echo "exit $?"
```

Der Prozess endet mit `exit 1` und `invalid configuration, not starting`, dessen `issues` `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` und `OIDC_REDIRECT_URL` mit `is required when another OIDC variable is set` nennen. Mit allen vier Variablen und einem Provider, den die Instanz nicht erreicht (etwa `OIDC_ISSUER=https://idp.invalid`, `OIDC_CLIENT_ID=workbench`, `OIDC_CLIENT_SECRET=secret`, `OIDC_REDIRECT_URL=https://workbench.example/api/session/oidc/callback`), startet sie und wird bereit; `curl -si http://127.0.0.1:3123/api/session/oidc` antwortet dann `502` (`oidc_provider_failed`), und das Log nennt `oidc provider failed` mit `reason` `provider_unreachable`.

Eine Zuordnung anlegen und ansehen, mit den Variablen von eben und dem Nutzer aus [Mit lokalem Passwort anmelden](#mit-lokalem-passwort-anmelden):

```sh
DATABASE_URL=postgres://workbench:workbench@127.0.0.1:54329/workbench_verify SECRETS_KEY=dmVyaWZ5LXNlY3JldHMta2V5LW9mLXdvcmtiZW5jaCE= OIDC_ISSUER=https://idp.invalid OIDC_CLIENT_ID=workbench OIDC_CLIENT_SECRET=secret OIDC_REDIRECT_URL=https://workbench.example/api/session/oidc/callback bun run --silent link-oidc-identity --user "$(sed -E 's/.*"user":"([^"]+)".*/\1/' /tmp/workbench-verify-user.json)" --subject 248289761001
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c 'TABLE core.oidc_identities'
```

Die Tabelle nennt `https://idp.invalid`, `248289761001` und die ID des Nutzers. Dass ein Nutzer aus einer ersten Anmeldung kein lokales Passwort hat, zeigt die Spalte `password_hash`, die für ihn leer (`NULL`) ist; ohne echten Provider entsteht ein solcher Nutzer nur in den Tests:

```sh
bun test packages/core/src/oidc-login.test.ts
```

## Image und Compose prüfen

```sh
scripts/smoke-test.sh
```

Das Skript baut das Image als `workbench:smoke-test` (anderer Name über `SMOKE_TEST_IMAGE`; existiert ein Image dieses Namens schon, bricht es mit `smoke test failed: image … exists already` ab), startet die Compose-Projekte `workbench-smoke-a` und `workbench-smoke-b` auf `127.0.0.1:38081` und `127.0.0.1:38082` (andere Ports über `SMOKE_TEST_PORT_A` und `SMOKE_TEST_PORT_B`) mit frischen Volumes und eigenen Secrets in einem temporären Verzeichnis, das erste mit Caddy auf `127.0.0.1:38480` und `127.0.0.1:38443` (`SMOKE_TEST_HTTP_PORT_A`, `SMOKE_TEST_HTTPS_PORT_A`), prüft sie, sichert das erste und stellt es als `workbench-smoke-restore` auf `127.0.0.1:38083` mit Caddy auf `127.0.0.1:38481` und `127.0.0.1:38444` wieder her (`SMOKE_TEST_PORT_RESTORE`, `SMOKE_TEST_HTTP_PORT_RESTORE`, `SMOKE_TEST_HTTPS_PORT_RESTORE`), und entfernt alle samt Volumes, das temporäre Verzeichnis und das Image, auch wenn es scheitert. Es braucht `docker`, `curl`, `jq` und `openssl`. Die letzte Zeile ist `smoke test passed`; sonst `smoke test failed: …`, davor die Logs aller Projekte. Die Ports müssen frei sein.

Eine Instanz von Hand, wie unter „Betrieb mit Docker Compose“ in der README, aber als eigenes Projekt mit Secrets unter `/tmp`:

```sh
docker build --tag workbench:local .
mkdir -p -m 700 /tmp/workbench-compose/secrets && openssl rand -hex 24 > /tmp/workbench-compose/secrets/postgres_password && printf 'postgres://workbench:%s@postgres:5432/workbench\n' "$(cat /tmp/workbench-compose/secrets/postgres_password)" > /tmp/workbench-compose/secrets/database_url && openssl rand -base64 32 > /tmp/workbench-compose/secrets/secrets_key && chmod 644 /tmp/workbench-compose/secrets/*
sed -e 's/^COMPOSE_PROJECT_NAME=.*/COMPOSE_PROJECT_NAME=workbench-verify/' -e 's/^WORKBENCH_PORT=.*/WORKBENCH_PORT=38080/' -e 's|^SECRETS_DIRECTORY=.*|SECRETS_DIRECTORY=/tmp/workbench-compose/secrets|' .env.example > /tmp/workbench-compose/.env
docker compose --env-file /tmp/workbench-compose/.env up --detach --wait
curl -si http://127.0.0.1:38080/health/ready
docker compose --env-file /tmp/workbench-compose/.env logs workbench
```

`up --wait` kehrt zurück, wenn beide Container `healthy` sind; `ready` antwortet `200 {"status":"ready"}`, und das Log endet mit `instance started`, wie unter [Server starten](#server-starten). Abräumen samt Volume:

```sh
docker compose --env-file /tmp/workbench-compose/.env down --volumes && rm -rf /tmp/workbench-compose
```

## Das Werkzeug in einem fremden Repository aus GitHub Packages installieren

Prüfbar erst, wenn SDK, Designsystem und Werkzeug veröffentlicht und in den Einstellungen der Pakete auf öffentlich gestellt sind. Die README des Werkzeugs sagt, dass dann in GitHub Actions der `GITHUB_TOKEN` mit `packages: read` zum Installieren genügt. In einem Repository außerhalb von `Cheety/workbench`, das wie unter „Installation“ und „GitHub-Workflow“ in [packages/build/README.md](../packages/build/README.md) eingerichtet ist und `templates/publish-plugins.yml` als `.github/workflows/publish-plugins.yml` enthält, ein Release anlegen. Im Lauf endet der Schritt `Install the build tool from GitHub Packages` grün und `Build the artifacts` baut die Plugins. Scheitert die Installation mit `401` oder `403`, genügt der `GITHUB_TOKEN` nicht, und README und Vorlage brauchen ein Secret mit `read:packages`.

## Ein Plugin-Paket erzeugen und im Entwicklungsmodus ändern

```sh
bun run create-plugin --name acme/time-tracking
DATABASE_URL=postgres://workbench:workbench@127.0.0.1:54329/workbench_verify SECRETS_KEY=dmVyaWZ5LXNlY3JldHMta2V5LW9mLXdvcmtiZW5jaCE= PORT=3123 CLIENT_DIRECTORY=/tmp/workbench-verify-client setsid bun dev > /tmp/workbench-verify-dev.log 2>&1 & echo $! > /tmp/workbench-verify-dev.pid
```

Der Generator meldet `plugin package created` und ruft `bun install`; `bun.lock` ist danach geändert. Das Log von `bun dev` beginnt mit `client built` und `built-in source built`, dann folgt das Log der Instanz bis `instance started`. Im Entwicklungsmodus übernimmt jeder Start die gerade gebauten Artefakte nach `core.plugins`; `acme/time-tracking` ist danach installiert, aber nicht aktiv. Es wie unter [Ein Plugin aktivieren](#ein-plugin-aktivieren) mit `publisher = 'acme' AND name = 'time-tracking'` aktivieren, ohne den Server zu stoppen; nach dem nächsten Neustart, den eine geänderte Datei auslöst, nennt das Log `plugin activated` für `acme/time-tracking`. Eine Datei unter `packages/plugin-acme--time-tracking/src/` ändern, etwa in `plugin.ts` `requires: { "workbench/reference": ">=99.0.0" }` ins Manifest setzen: Das Log nennt `sources changed, restarting` mit der Datei in `files`, `client built`, `built-in source built`, `shutting down` und nach dem Neustart `plugin not loaded` mit `reason` `version_mismatch`. Eine Änderung im Client-Teil, etwa ein Text in `src/client/index.tsx`, steht nach dem nächsten `instance started` im Chunk des Plugins, den die Instanz unter `/plugins/` ausliefert; `GET /api/plugins` nennt seinen Pfad (das Token wie unter [Ein Event in der Outbox ansehen](#ein-event-in-der-outbox-ansehen)):

```sh
curl -s -H "Authorization: Bearer $(cat /tmp/workbench-verify.token)" http://127.0.0.1:3123/api/plugins | jq -r '.plugins[] | select(.name == "acme/time-tracking") | .client.chunk' | xargs -I{} curl -s "http://127.0.0.1:3123{}" | grep -c 'mein neuer Text'
```

Ein Syntaxfehler im Client-Teil ergibt `built-in source build failed` mit `problems`, weil der Build jedes Plugin-Paket des Repositorys prüft, scheitern die Quellen aller Herausgeber; nach dem Neustart lädt die Instanz die zuletzt gebauten Quellen, also alle Plugins im Stand vor dem Fehler. Nach der Korrektur baut der nächste Neustart wieder. Ctrl-C im Terminal entspricht `SIGINT` an die Prozessgruppe, `setsid` gibt `bun dev` eine eigene, deren ID die PID ist:

```sh
kill -INT -- "-$(cat /tmp/workbench-verify-dev.pid)"
```

Das Log endet mit `shutting down` (`"signal":"SIGTERM"`) und `plugin deactivated`; kein Prozess mit `main.ts` läuft weiter. Danach das erzeugte Paket wieder entfernen, falls es nicht bleiben soll: `rm -rf packages/plugin-acme--time-tracking`, `git checkout bun.lock`, `bun install`.

## Einen Ladefehler auslösen

Ein Artefakt, dessen Bytes in der Datenbank nicht mehr zum Digest der Installation passen, ist der schnellste Ladefehler. Den Server stoppen, `workbench/tasks` aktivieren und dabei sein Artefakt um ein Byte verlängern, den Server wie oben starten, dann:

```sh
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify -c "UPDATE core.plugins SET active = true, artifact = artifact || '\x00'::bytea WHERE publisher = 'workbench' AND name = 'tasks'"
grep -E '"plugin not loaded"|"plugins started"' /tmp/workbench-verify.log
```

Das Log nennt `"reason":"invalid_artifact"` mit einem `detail`, das beide Digests nennt und mit `recorded when it was installed` endet, und `plugins started` führt `"notLoaded":["workbench/tasks"]`; `workbench/reference` ist trotzdem aktiv. Die Datenbank danach neu anlegen, denn das Artefakt bleibt beschädigt. Die übrigen Gründe und ihre Bedeutung stehen in der Tabelle der README. Einen Grund, für den es kein solches Rezept gibt, zeigt der Test im Kernel, der ihn auslöst.

## Ohne Datenbank starten

```sh
DATABASE_URL=postgres://workbench:workbench@127.0.0.1:1/none SECRETS_KEY=dmVyaWZ5LXNlY3JldHMta2V5LW9mLXdvcmtiZW5jaCE= PORT=3123 bun packages/core/src/main.ts > /tmp/workbench-verify.log 2>&1 & echo $! > /tmp/workbench-verify.pid
```

Der Server startet, `/health/ready` antwortet `503`, `/health/live` `200`, und das Log wiederholt `database unreachable, retrying` mit `reason` und `retryInMs`, bis Postgres erreichbar ist oder der Prozess gestoppt wird.

## Ungültige Konfiguration

```sh
PORT=abc bun packages/core/src/main.ts; echo "exit $?"
```

Der Prozess endet sofort mit `exit 1` und einem Eintrag `invalid configuration, not starting`, dessen `issues` jede ungültige Variable mit `problem` nennen, hier `DATABASE_URL` und `SECRETS_KEY` (fehlen) und `PORT`; Werte erscheinen nie im Log. Ein Schlüssel, der nicht 32 Bytes in Base64 sind, etwa `SECRETS_KEY=abc`, ergibt dasselbe mit `must be 32 random bytes in base64, …`.

## Stoppen

```sh
kill -TERM "$(cat /tmp/workbench-verify.pid)"
```

Das Log endet mit `shutting down` (`"signal":"SIGTERM"`) und je einem `plugin deactivated`, in umgekehrter Aktivierungsreihenfolge. Den Prozess über seine PID stoppen, nicht per `pkill`: auf dem Rechner laufen oft weitere `bun`-Prozesse.

Die Datenbank des Servers entfernen, oder gleich das ganze Postgres:

```sh
docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_test -c 'DROP DATABASE workbench_verify WITH (FORCE)'
docker compose -f compose.dev.yaml down
```
