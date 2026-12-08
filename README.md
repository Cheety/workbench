# Workbench

Selbst gehostete, erweiterbare Arbeitsoberfläche. Begriffe stehen in [`GLOSSARY.md`](GLOSSARY.md), Entscheidungen in [`docs/adr/`](docs/adr/).

Das Repository ist ein Bun-Monorepo. Der Core-Server samt Shell liegt in `packages/core`, das SDK für Plugins in `packages/sdk`, das Designsystem `@workbench/ui` in `packages/ui`, jedes Plugin-Paket in einem eigenen Verzeichnis unter `packages/` (das Referenz-Plugin in `packages/plugin-reference`, das Default-Layout in `packages/plugin-default-layout`). Die Architekturtests liegen in `packages/architecture`.

## Voraussetzungen

- [Bun](https://bun.sh) in der Version aus `.bun-version`
- Docker mit Compose für die Test-Datenbank
- Chromium für Playwright, für den End-to-End-Test der Shell

```sh
bun install
bun run --cwd packages/core playwright install chromium
```

## Test-Datenbank

Die Integrationstests laufen gegen ein echtes Postgres 17. Lokal startet es so:

```sh
docker compose -f compose.dev.yaml up --detach --wait
```

Die Datenbank lauscht auf `127.0.0.1:54329`, hält ihre Daten nur im Arbeitsspeicher und wird mit `docker compose -f compose.dev.yaml down` wieder entfernt. Sie bietet TLS mit einem selbst signierten Zertifikat für `localhost` an, das der Container bei jedem Start neu erzeugt und für sich behält; die Tests der Verbindung, die Anweisungen abbricht, lesen es per `pg_read_file` vom Server und scheitern mit `TestDatabaseWithoutTlsError`, wenn der Server kein TLS anbietet. Ein Container, der vor dieser Einstellung gestartet wurde, muss einmal mit `docker compose -f compose.dev.yaml up --detach --wait --force-recreate` neu erzeugt werden. Eine andere Datenbank lässt sich über `TEST_DATABASE_URL` angeben. `compose.dev.yaml` dient nur der Entwicklung und ist keine Deployment-Datei.

## Prüfbefehl

```sh
bun run check
```

Der Befehl prüft Format und Lint (Biome), Typen (`tsc`, für den Code im Browser, also `packages/ui/src` und jedes `src/client/`, mit `tsconfig.client.json`) und führt die Tests aus, darunter den End-to-End-Test der Shell (`packages/core/src/shell-end-to-end.test.ts`: baut den Client, startet die Instanz gegen eine frische Datenbank, meldet sich in Chromium an und prüft Regionen, Views, Ziehen, Teilen, Schweben, Popout und kompakte Darstellung, Tastaturbedienung und mit axe-core WCAG 2.2 AA) und die Architekturtests (siehe [Contract](#contract) und ADR-0009). Der Workflow `ci` ruft genau diesen Befehl für jede Pull-Request auf, im Job `smoke-test` daneben `scripts/smoke-test.sh` (siehe [Betrieb mit Docker Compose](#betrieb-mit-docker-compose)); für jeden Push auf `main` und jeden Tag `v[0-9]+.[0-9]+.[0-9]+` oder `v[0-9]+.[0-9]+.[0-9]+-*` (etwa `v1.2.3` oder `v1.2.3-rc.1`, nicht `v1.x.y`) ruft ihn der Workflow `release` auf, bevor er das Image veröffentlicht (siehe [Veröffentlichte Images](#veröffentlichte-images)). Architekturtests prüfen auch die Workflows: Jede Action ist auf einen vollständigen Commit-SHA gepinnt, eine Container-Action (`docker://…`) auf einen Digest, kein Workflow gibt allen Jobs Rechte, und `packages: write` oder `id-token: write` haben nur Jobs in `release.yml`, die den Workflow `ci` direkt oder über andere Jobs brauchen; weder sie noch ein Job, den sie brauchen, trägt eine Bedingung, die trotz gescheitertem Vorgänger läuft (`always()`, `!cancelled()`, `failure()`, `cancelled()`). `bun run format` behebt Format- und Lint-Befunde, soweit das automatisch geht.

## Server starten

```sh
bun run build
DATABASE_URL=postgres://workbench:workbench@127.0.0.1:54329/workbench_test SECRETS_KEY=$(openssl rand -base64 32) bun run --filter @workbench/core start
```

`bun run build` baut den Client in das Verzeichnis aus `CLIENT_DIRECTORY`, ohne Angabe nach `dist/client` (siehe [Shell](#shell)), und meldet `client built` mit `directory`, bei einem Fehler `client build failed` mit `problems` und Exit-Code 1. Ist `CLIENT_DIRECTORY` oder `BUILT_IN_SOURCES_DIRECTORY` kein absoluter Pfad, meldet er `invalid configuration, not building` mit `issues` und endet mit Exit-Code 1; `DATABASE_URL` braucht er nicht. Die Instanz liest den Client beim Start aus demselben Verzeichnis. Danach baut er mit `@workbench/build` die eingebaute Quelle: je Herausgeber eine Quelle, also die Artefakte seiner Plugin-Pakete und ihre `workbench-source.json` in `<Herausgeber>/` unter dem Verzeichnis aus `BUILT_IN_SOURCES_DIRECTORY`, ohne Angabe `dist/sources`, etwa `workbench/` für die mitgelieferten Plugins (ADR-0059). Jede Quelle baut er erst daneben und ersetzt die des früheren Builds erst, wenn sie gebaut ist; scheitert der Build eines Herausgebers, bleibt dessen zuletzt gebaute Quelle, und er baut die übrigen trotzdem. Quellen früherer Builds, deren Herausgeber kein Plugin-Paket mehr hat, entfernt er nur, wenn alle Quellen gebaut sind. Er meldet `built-in source built` mit `directory`, bei einem Fehler, etwa einem ungültigen Manifest oder Katalog, `built-in source build failed` mit `problems` und Exit-Code 1. Die Instanz installiert Plugins nur aus den Artefakten der eingebauten Quellen und lädt sie aus der Datenbank (siehe [Plugins](#plugins)), nie aus dem Quelltext unter `packages/`. Der erste Start gegen eine leere Datenbank aktiviert nur `workbench/default-layout`; die übrigen mitgelieferten Plugins aktiviert ein `UPDATE` auf `core.plugins` und ein Neustart (siehe [Installierte und aktive Plugins](#installierte-und-aktive-plugins)). Fehlt der gebaute Client beim Start oder ist er unvollständig, etwa `index.html` ohne das Verzeichnis `assets/`, meldet das Log nach `server started` die Warnung `client bundle missing` mit `directory`, und `GET /` antwortet mit 404 (`route_not_found`); die API läuft trotzdem.

- `GET /health/live` meldet, dass der Prozess läuft, unabhängig von der Datenbank.
- `GET /health/ready` antwortet mit 200, wenn der Start der Instanz abgeschlossen ist und Postgres erreichbar ist, sonst mit 503. Der Server startet auch ohne Datenbank.

Beim Start wartet die Instanz ohne Obergrenze, bis Postgres erreichbar ist (Log-Eintrag `database unreachable, retrying` mit `reason` und `retryInMs`; die Wartezeit wächst exponentiell mit Zufallsanteil bis höchstens 10 s; Begründung in ADR-0008). Danach migriert sie das Schema `core` und die Schemas der Plugins (siehe [Migrationen](#migrationen)), aktiviert die Plugins, legt jedem aktiven Plugin, das noch keinen hat, seinen [Plugin-Service-Account](#plugin-service-accounts) an und meldet `instance started`; erst dann ist sie bereit. Schlägt eine Migration fehl, meldet das Log `instance failed to start` mit `reason` (`core_schema_not_migrated` oder `plugin_schema_not_migrated`), scheitert das Laden oder Aktivieren der Plugins mit einem Fehler, etwa der Datenbank oder beim Schreiben des Plugin-Caches, mit `reason` `plugins_not_started` und dem Fehler in `error`, lassen sich die Plugin-Service-Accounts nicht anlegen, mit `reason` `plugin_service_accounts_not_provided` und dem Fehler in `error`, und die Instanz bleibt bis zum nächsten Start „nicht bereit“; die HTTP-API antwortet dann mit 503 (`instance_not_ready`).

Kann der Server nicht starten, etwa weil der Port belegt ist, endet der Prozess mit Exit-Code 1 und einem Log-Eintrag `server failed to start`, der Port und Fehlercode (z. B. `EADDRINUSE`) nennt.

Eine unbekannte Route beantwortet der Server mit 404 als Problem Details (`route_not_found`, siehe [HTTP-API](#http-api)). Scheitert eine Anfrage außerhalb einer Operation, etwa weil Postgres beim Prüfen des Tokens nicht antwortet, antwortet er mit 500 (`internal_error`) und neutraler Meldung; das Log nennt den Fehler mit Name, Meldung und Stacktrace im Eintrag `request failed`.

Logs sind JSON-Zeilen auf der Standardausgabe. Jede Anfrage trägt eine Korrelations-ID: Ein gültiger Header `X-Correlation-ID` (höchstens 128 Zeichen aus Buchstaben, Ziffern, `.`, `_`, `-`) wird übernommen, sonst erzeugt der Server eine. Die Antwort nennt sie im selben Header.

### Entwicklungsmodus

```sh
DATABASE_URL=postgres://workbench:workbench@127.0.0.1:54329/workbench_test SECRETS_KEY=$(openssl rand -base64 32) bun dev
```

`bun dev` baut den Client und die eingebaute Quelle wie `bun run build` in die Verzeichnisse aus `CLIENT_DIRECTORY` und `BUILT_IN_SOURCES_DIRECTORY` (Log `client built` und `built-in source built`, bei einem Fehler `client build failed` oder `built-in source build failed` mit `problems`) und startet dann die Instanz wie unter [Server starten](#server-starten), mit denselben Umgebungsvariablen und dessen Log auf derselben Ausgabe. Anders als dort übernimmt jeder Start im Entwicklungsmodus Version, Digest und Artefakt jedes gerade gebauten eingebauten Plugins nach `core.plugins`, behält dabei, ob es aktiv ist, und installiert ein neues Plugin-Paket nach seinem Flag `essential`; so lädt jeder Neustart den neuen Code. Danach beobachtet er jede Datei unter `packages/` außer Tests (`*.test.ts` und Verwandte), `node_modules` und den Verzeichnissen aus `CLIENT_DIRECTORY` und `BUILT_IN_SOURCES_DIRECTORY`, falls sie unter `packages/` liegen; so lösen der gebaute Client und die gebauten Artefakte keinen weiteren Neustart aus. Ändert sich eine, wartet er, bis 150 ms lang keine weitere folgt, meldet `sources changed, restarting` mit den geänderten Dateien relativ zu `packages/` in `files`, baut Client und eingebaute Quelle neu und startet die Instanz neu; ein Neustart wendet auch neue Migrationen an. Baut der Client nicht, startet die Instanz trotzdem neu und meldet `client bundle missing`, bis eine weitere Änderung den Fehler behebt. Baut die eingebaute Quelle nicht, startet die Instanz trotzdem neu, mit den zuletzt gebauten Quellen, bis eine weitere Änderung den Fehler behebt. Scheitert ein Neustart anders, etwa weil der Bundler abstürzt oder der Prozess der Instanz nicht startet, meldet `bun dev` `restart failed` mit `error` und versucht es bei der nächsten Änderung erneut. Änderungen am Client zeigt der Browser nach dem Neuladen der Seite; die Seite lädt nicht von selbst neu. `SIGINT` (Ctrl-C), `SIGTERM` oder `SIGHUP` (das Terminal schließt) beenden erst einen laufenden Neustart, dann die Instanz mit `SIGTERM`, dann `bun dev` mit Exit-Code 0. Bei jedem Stopp der Instanz, auch vor einem Neustart, wartet `bun dev` höchstens 30 s auf ihr Ende; danach meldet er `instance not stopped in time, killing` mit `graceMs` und beendet sie mit `SIGKILL`. Endet `bun dev` auf andere Weise, durch einen Fehler oder mit `SIGKILL`, bemerkt die Instanz das am Ende ihrer Standardeingabe, meldet `shutting down` mit `"signal":"SIGTERM"` und beendet sich wie nach `SIGTERM`. Ist `CLIENT_DIRECTORY` oder `BUILT_IN_SOURCES_DIRECTORY` kein absoluter Pfad, meldet `bun dev` `invalid configuration, not starting` mit `issues` und endet mit Exit-Code 1; eine ungültige Konfiguration der Instanz meldet die Instanz selbst und endet, `bun dev` startet sie nach der nächsten Änderung erneut. Begründung in ADR-0041.

## Betrieb mit Docker Compose

Unterstützt ist ein Weg (ADR-0006): das Image aus dem `Dockerfile` und `compose.yaml` mit Workbench, Postgres 17 und optional Caddy für TLS, je Mandant ein eigenes Compose-Projekt. Geprüft ist sie mit Docker Compose (`scripts/smoke-test.sh`); mit Podman ist sie nicht geprüft. Image und Compose-Datei begründet ADR-0020, das Caddy-Profil ADR-0055. Wie ein Mandant mit eigenem Linux-User, eigener Datenbank, eigenen Secrets und eigener Subdomain entsteht, wie man ihn sichert, wiederherstellt und aktualisiert, beschreibt [docs/operations.md](docs/operations.md).

Das Image enthält Core und SDK mit ihren Abhängigkeiten ohne Entwicklungsabhängigkeiten, Tests und Architekturtests, dazu den Client und die eingebaute Quelle unter `dist/sources/`, die eine eigene Stufe des Builds mit den Entwicklungsabhängigkeiten baut. Die eingebauten Plugins liegen darin nur als Artefakte, ihre Quelltexte und `@workbench/build` nicht. Die Artefakte der aktiven Plugins entpackt die Instanz bei jedem Start aus der Datenbank nach `/tmp/workbench-plugin-cache` (`PLUGIN_CACHE_DIRECTORY`), weil das Dateisystem des Containers schreibgeschützt ist. Es läuft als Nutzer `1000:1000`, enthält keine Secrets und liest seine Konfiguration nur aus der Umgebung. Der Betreiber nimmt ein veröffentlichtes Image (siehe [Veröffentlichte Images](#veröffentlichte-images)) oder baut es selbst. Fehlt das Image `WORKBENCH_IMAGE`, baut `docker compose up` es aus dem `Dockerfile` des Repositorys; ein vorhandenes Image nimmt es unverändert, auch wenn die Quellen neuer sind. Nach einem Update baut `docker compose up --build` es neu, ausdrücklich geht das mit:

```sh
docker build --tag workbench:local .
```

Inbetriebnahme eines Mandanten:

```sh
cp .env.example .env
mkdir -m 700 secrets
openssl rand -hex 24 > secrets/postgres_password
printf 'postgres://workbench:%s@postgres:5432/workbench\n' "$(cat secrets/postgres_password)" > secrets/database_url
openssl rand -base64 32 > secrets/secrets_key
chmod 644 secrets/*
docker compose up --detach --wait
```

- `.env` nennt jede Variable mit Pflicht und Bedeutung; Pflicht sind `COMPOSE_PROJECT_NAME`, `WORKBENCH_IMAGE` und `WORKBENCH_PORT`. Fehlt eine davon, bricht Compose mit `COMPOSE_PROJECT_NAME is required`, `WORKBENCH_IMAGE is required` oder `WORKBENCH_PORT is required` ab; `COMPOSE_PROJECT_NAME` ist zugleich der Name des Projekts (`name` in `compose.yaml`), ein `--project-name` geht ihm vor. `LOG_LEVEL`, `INSTANCE_ADMIN_SERVICE_ACCOUNTS`, `INSTANCE_ADMIN_USERS`, `READINESS_TIMEOUT_MS` und `PLUGIN_HOOK_TIMEOUT_MS` gehen unverändert an die Instanz (siehe [Umgebungsvariablen](#umgebungsvariablen)); leer gelten sie als nicht gesetzt.
- Secrets kommen als Docker-Secrets aus `SECRETS_DIRECTORY` (Standard `./secrets`): `database_url` liest die Instanz über `DATABASE_URL_FILE`, `secrets_key` über `SECRETS_KEY_FILE`, `postgres_password` Postgres über `POSTGRES_PASSWORD_FILE`. `database_url` und `postgres_password` müssen dasselbe Passwort tragen. `secrets_key` ist der Schlüssel, mit dem die Instanz die [Secrets](#secrets) verschlüsselt; fehlt er oder ist er ungültig, startet sie nicht. Wer ihn verliert, verliert alle gespeicherten Secrets; der Betreiber sichert ihn getrennt vom Backup der Datenbank auf einem anderen Speicher (siehe [Backup](docs/operations.md#backup)). Compose bindet die Dateien mit den Rechten des Hosts ein, deshalb ist jede für den Nutzer `1000` im Container lesbar (`644`) und das Verzeichnis nur für den Betreiber (`700`).
- Die Instanz lauscht auf `127.0.0.1:WORKBENCH_PORT` des Hosts, für einen Reverse Proxy wie Caddy oder Traefik. Mit dem Profil `caddy` (`COMPOSE_PROFILES=caddy` in der `.env`) startet Compose zusätzlich Caddy, der die Instanz unter `WORKBENCH_DOMAIN` per HTTPS mit automatisch geholtem Zertifikat ausliefert, HTTP auf HTTPS umleitet und dafür `CADDY_HTTP_PUBLISH` (Standard `80`) und `CADDY_HTTPS_PUBLISH` (Standard `443`) des Hosts öffnet; Zertifikate liegen im Volume `caddy-data`. Ohne das Profil startet kein Caddy. Fehlt mit Profil `WORKBENCH_DOMAIN`, meldet Caddy `WORKBENCH_DOMAIN is required` und `docker compose up --wait` scheitert. Einzelheiten in [docs/operations.md](docs/operations.md#tls-mit-dem-caddy-profil). Postgres hängt nur am internen Netz `database` ohne Verbindung nach außen und veröffentlicht keinen Port; seine Daten liegen im Volume `postgres-data`.
- Der Healthcheck der Instanz fragt `GET /health/ready` ab, der von Postgres `pg_isready` über TCP auf `127.0.0.1`, damit der Server, den das Postgres-Image beim ersten Start nur über den Unix-Socket für die Initialisierung startet, nicht als `healthy` gilt. `docker compose up --wait` kehrt zurück, wenn beide `healthy` sind, die Instanz also migriert hat und `instance started` meldete; die Instanz startet erst, wenn Postgres `healthy` ist. `GET /health/live` bleibt für externe Überwachung; endet der Prozess, auch nach `core.restartInstance`, startet Compose ihn neu (`restart: unless-stopped`).
- Der Container der Instanz läuft mit schreibgeschütztem Dateisystem (nur `/tmp` beschreibbar), ohne Capabilities und mit `no-new-privileges`; Postgres läuft ebenfalls mit `no-new-privileges`, sein Image ist per Digest gepinnt. Caddy läuft mit schreibgeschütztem Dateisystem, nur mit `NET_BIND_SERVICE` und `no-new-privileges`, sein Image ist ebenfalls per Digest gepinnt.

`compose.yaml` reicht die OIDC-Variablen nicht durch, weil ein Docker-Secret als Datei vorhanden sein muss. Mit OIDC ergänzt der Betreiber sie in einer `compose.override.yaml` neben `compose.yaml`, die Compose von selbst liest, und legt das Client-Secret als `oidc_client_secret` (Rechte `644`) in `SECRETS_DIRECTORY`:

```yaml
services:
  workbench:
    environment:
      OIDC_ISSUER: https://idp.example/realms/workbench
      OIDC_CLIENT_ID: workbench
      OIDC_CLIENT_SECRET_FILE: /run/secrets/oidc_client_secret
      OIDC_REDIRECT_URL: https://workbench.example/api/session/oidc/callback
    secrets:
      - oidc_client_secret

secrets:
  oidc_client_secret:
    file: ${SECRETS_DIRECTORY:-./secrets}/oidc_client_secret
```

Je Mandant ein Compose-Projekt: eine eigene `.env` mit eigenem `COMPOSE_PROJECT_NAME`, `WORKBENCH_PORT` und `SECRETS_DIRECTORY`, etwa `docker compose --env-file mandant-a.env up --detach --wait`. Volumes und Netze tragen den Projektnamen als Präfix und sind getrennt.

Den ersten Service-Account legt der Betreiber im Container an (siehe [Service-Account und API-Token anlegen](#service-account-und-api-token-anlegen)):

```sh
docker compose exec workbench bun run --silent create-service-account --name "deploy agent" --valid-days 90
```

Seine ID (`serviceAccount`) in `INSTANCE_ADMIN_SERVICE_ACCOUNTS` der `.env` macht ihn nach einem Neustart (`docker compose up --detach --wait`) zum Instanz-Admin, der Workspaces anlegt und Mitgliedschaften vergibt (siehe [Workspaces, Mitgliedschaften und Rollen verwalten](#workspaces-mitgliedschaften-und-rollen-verwalten)).

Einen Menschen als ersten Instanz-Admin legt der Betreiber als Nutzer mit lokalem Passwort an (siehe [Nutzer anlegen](#nutzer-anlegen)); das Passwort kommt aus einer Datei auf der Standardeingabe, deshalb `exec -T`:

```sh
docker compose exec -T workbench bun run --silent create-user --name admin < admin-password
```

Seine ID (`user`) in `INSTANCE_ADMIN_USERS` der `.env` macht ihn nach einem Neustart zum Instanz-Admin, der sich über `POST /api/session` anmeldet (siehe [Anmelden mit lokalem Passwort](#anmelden-mit-lokalem-passwort)).

`scripts/smoke-test.sh` baut das Image, prüft Nutzer, Umgebung und Dateien des Images (keine Tests, keine Quelltexte der Plugin-Pakete, aber die eingebaute Quelle), startet zwei Compose-Projekte nebeneinander auf frischen Volumes, prüft, dass der erste Start jedes Plugin, das die Plugin-Pakete unter `packages/` nennen, in `core.plugins` installiert und genau die aktiviert, die die Artefakte des Images `essential` nennen, aktiviert dann alle per `UPDATE core.plugins SET active = true`, startet `workbench` neu, wartet auf ihre Readiness, prüft, dass jede Migration des Cores und dieser Plugin-Pakete genau einmal angewandt ist, gibt dem Service-Account eines Tokens die Rolle `owner` in einem Workspace, ruft in beiden `workbench/reference.createNote` per HTTP auf, prüft, dass das Token des einen Projekts im anderen mit 401 abgelehnt wird und dass die Container jedes Projekts nur dessen eigene Volumes und eigene Netze `default` und `database` nutzen. Das erste Projekt läuft mit dem Profil `caddy` unter `workbench-smoke-a.localhost`, für das Caddy ein Zertifikat seiner lokalen CA ausstellt; das Skript prüft `GET /health/ready` per HTTPS gegen diese CA und die Umleitung von HTTP auf HTTPS, und dass das zweite Projekt ohne Profil keinen Caddy hat. Danach sichert es das erste Projekt und stellt es in ein frisches drittes Projekt wieder her, beides mit den Befehlen aus [docs/operations.md](docs/operations.md#backup), und prüft dort dieselben aktiven Plugins, dieselbe Zahl Notizen, das gesicherte Token und HTTPS mit der gesicherten CA. Zuletzt räumt es alle Projekte samt Volumes, den Container der Dateiprüfung und das Image ab. Es prüft vorher, dass das `Dockerfile` auf der Bun-Version aus `.bun-version` baut, und bricht ab, wenn das Image schon existiert, statt ein fremdes Image zu überschreiben und zu löschen. Scheitert eine Prüfung, endet es mit `smoke test failed: …` und den Logs aller Projekte. Mit `SMOKE_TEST_PULL_IMAGE=<Referenz>`, etwa `ghcr.io/cheety/workbench@sha256:…`, baut es nicht, sondern lädt dieses Image per `docker pull` und prüft es; abgeräumt wird es danach nur, wenn es vorher nicht lokal vorhanden war.

### Veröffentlichte Images

Der Workflow `release` veröffentlicht das Image als `ghcr.io/cheety/workbench` für `linux/amd64` und `linux/arm64` (ADR-0024), erst nachdem `bun run check` und `scripts/smoke-test.sh` im selben Lauf grün sind; scheitert einer davon, wird nichts veröffentlicht. Er baut das Image einmal für beide Plattformen und pusht es nur unter seinem Digest, ohne Tag. `scripts/smoke-test.sh` prüft genau diesen Digest auf einem amd64- und einem arm64-Runner (`SMOKE_TEST_PULL_IMAGE`); erst danach bekommt derselbe Digest seine Tags, ein neu gebautes Image wird nie veröffentlicht. Ein Digest, dessen Prüfung scheitert, bleibt ohne Tag in der Registry liegen.

Der erste Lauf legt das Paket in GHCR privat an. Damit Betreiber es ohne Anmeldung laden können, stellt der Besitzer des Repositorys es danach einmal von Hand auf öffentlich (GitHub, Paket `workbench`, _Package settings_, _Change visibility_).

| Auslöser          | Tags                     |
| ----------------- | ------------------------ |
| Push auf `main`   | `edge`                   |
| Tag `v1.2.3`      | `1.2.3`, `1.2`, `latest` |
| Tag `v1.2.3-rc.1` | `1.2.3-rc.1`             |

`edge` folgt dem jüngsten Commit auf `main`: Ist ein Commit nicht mehr der Kopf von `main`, wenn seine Prüfung fertig ist, bekommt sein Image keinen Tag, damit ein langsamer älterer Lauf `edge` nicht hinter einen neueren zurücksetzt. `latest` bekommt nur die höchste veröffentlichte Version ohne Vorabkennung und `1.2` nur der höchste Patch der Linie `v1.2.*`, verglichen nach `git tag --sort=-v:refname` mit allen Tags des Repositorys zur Zeit der Veröffentlichung; ein später gepushter Patch einer älteren Linie, etwa `v1.1.9` nach `v1.2.0`, bekommt `1.1.9` und `1.1`, aber nicht `latest`. Ein Tag mit Vorabkennung bekommt nur seinen eigenen Tag. Wer reproduzierbar betreiben will, nennt in `WORKBENCH_IMAGE` die volle Version oder den Digest, etwa `WORKBENCH_IMAGE=ghcr.io/cheety/workbench:1.2.3`. Am Image hängen eine SBOM (SPDX) und eine Build-Provenance (SLSA), je Plattform:

```sh
docker buildx imagetools inspect ghcr.io/cheety/workbench:1.2.3 --format '{{json .SBOM}}'
docker buildx imagetools inspect ghcr.io/cheety/workbench:1.2.3 --format '{{json .Provenance}}'
```

Vor den Tags signiert der Workflow den Digest schlüssellos mit Sigstore cosign; das Zertifikat nennt den Workflow `release.yml` und die Ref, aus der er lief. Prüfen lässt sich die Signatur mit [cosign](https://docs.sigstore.dev/cosign/system_config/installation/):

```sh
cosign verify ghcr.io/cheety/workbench:1.2.3 \
  --certificate-identity-regexp '^https://github\.com/Cheety/workbench/\.github/workflows/release\.yml@refs/(heads/main|tags/v[0-9]+\.[0-9]+\.[0-9]+(-.+)?)$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

`cosign verify` endet mit Exit-Code 0 und gibt die geprüften Signaturen als JSON aus, wenn eine passt; sonst endet es mit einem Fehler. Wer nur Releases annimmt, lässt im Ausdruck `heads/main|` weg.

## Plugins

Ein Plugin-Paket ist ein Paket unter `packages/`, dessen `package.json` unter `workbench.plugin` die Plugin-ID als `name` und den Pfad seines Einstiegs nennt:

```json
{
	"name": "@acme/plugin-board",
	"version": "1.0.0",
	"workbench": {
		"plugin": { "name": "acme/board", "entry": "./src/plugin.ts" }
	}
}
```

Der Einstieg exportiert als Default das Ergebnis von `definePlugin()` aus `@workbench/sdk`:

```ts
import { definePlugin } from "@workbench/sdk";

export default definePlugin({
	manifest: {
		name: "acme/board",
		requires: { "acme/notes": "^1.2.0" },
		capabilities: [],
	},
	activate: async (ctx) => {},
	deactivate: async () => {},
});
```

- `name` ist die Plugin-ID, unter der `core.plugins` und andere Plugins das Plugin ansprechen: `<herausgeber>/<name>`, etwa `workbench/reference` (ADR-0043). Herausgeber und Name bestehen je aus Kleinbuchstaben und Ziffern, Bindestriche nur einzeln dazwischen (nicht am Anfang, nicht am Ende, nicht doppelt), zusammen höchstens 54 Zeichen, damit der Name seines Schemas (`plugin_<herausgeber>__<name>`) in die 63 Bytes passt, die Postgres für Namen vorsieht. Die eingebauten Plugins haben den Herausgeber `workbench`. Fehlt `name` oder ist es keine gültige Plugin-ID, wird das Plugin nicht geladen (`invalid_plugin_id`, nicht `invalid_manifest`). Die ID muss der in der `package.json` gleichen. Der Core heißt `core`, ohne Herausgeber; ein Plugin kann deshalb nicht so heißen. Die Version ist die `version` der `package.json`.
- `essential` (optional, ohne Angabe `false`) markiert ein eingebautes Plugin, das die Instanz beim Installieren auf ihrem ersten Start gleich aktiviert. Der Build übernimmt es in die `artifact.json` des Artefakts; danach entscheidet allein `core.plugins`. Mit der Workbench ist nur `workbench/default-layout` essentiell (ADR-0060).
- `requires` nennt vorausgesetzte Plugins mit SemVer-Range (`^`, `~`, Vergleichsoperatoren, `x`/`*`, mit Leerzeichen oder `||` kombiniert).
- `linkTypes` (neben `manifest`) nennt die Link-Typen des Plugins, je mit `defineLinkType({ name })` aus `@workbench/sdk`; `name` ist die Plugin-ID, ein Punkt und ein Schlüssel aus Kleinbuchstaben und Ziffern mit einzelnen Bindestrichen dazwischen, höchstens 50 Zeichen, etwa `acme/board.blocks` (siehe [Links](#links)). Ein Link-Typ mit anderem Namen oder ein doppelt deklarierter macht das Manifest ungültig (`invalid_manifest`).
- `capabilities` nennt die Capabilities, die das Plugin braucht. `ctx.capability(name)` liefert nur deklarierte und wirft sonst einen `UndeclaredCapabilityError` aus `@workbench/sdk`. Der Core bietet `database` an (`DATABASE_CAPABILITY` aus `@workbench/sdk`), `secrets` (`SECRETS_CAPABILITY`, siehe [Secrets im Plugin](#secrets-im-plugin)), je Event ein Event-Abo, `event:<plugin>.<Event>` (siehe [Events](#events)), und je Binary `exec:<name>` (siehe [Binaries im Plugin](#binaries-im-plugin)); ein Manifest, das eine unbekannte deklariert, ist ungültig.

Welche Plugins installiert und aktiv sind, steht in der Datenbank (siehe [Installierte und aktive Plugins](#installierte-und-aktive-plugins)). Beim Start liest die Instanz die Artefakte der als aktiv markierten Plugins aus `core.plugins`, prüft jedes erneut gegen den SHA-256 seiner Installation, Beschreibung, Herausgeber und Katalog, entpackt es nach `PLUGIN_CACHE_DIRECTORY` unter seinem Digest und entfernt dort, was zu keinem installierten Plugin mehr gehört, außer den Verzeichnissen `.extracting-…`, in die eine Instanz mit demselben Cache gerade entpackt (ADR-0061). Das Log nennt die Artefakte der aktiven Plugins im Eintrag `plugins discovered` unter `packages` mit ihrem Dateinamen, etwa `workbench-reference-0.1.0.tar.gz`. Lässt sich der Cache nicht anlegen oder beschreiben, meldet das Log `plugin cache unusable` mit `cacheDirectory`, dem Code des Systemfehlers in `reason` (etwa `EACCES`, sonst `unknown`) und dem Fehler mit Name, Meldung und Stacktrace in `error`, und die Instanz endet mit Exit-Code 1. Dann lädt der Kernel die Einstiege der als aktiv markierten Plugins, löst ihre `requires` auf und aktiviert sie, vorausgesetzte zuerst. Von einem installierten Plugin, das nicht als aktiv markiert ist, läuft kein Code, und seine Mängel sind kein Ladefehler. Beim Shutdown (`SIGTERM`, `SIGINT` oder `core.restartInstance`) stoppt erst der Server, dann endet die Zustellung der [Events](#events): Ein laufender Handler wird abgewartet, höchstens seine Frist, weitere Zustellungen beginnen nicht und bleiben für den nächsten Start liegen. Ebenso endet danach die Job-Queue (siehe [Jobs](#jobs)): Ein laufender Job wird abgewartet, höchstens seine Frist, weitere beginnen nicht. Dann hört die Instanz auf, auf die Notifications der [Echtzeit-Kanäle](#echtzeit-kanäle) zu lauschen. Danach werden die Plugins in umgekehrter Reihenfolge deaktiviert. Ein Plugin, das als aktiv markiert oder nicht mehr markiert wird, lädt oder entfällt mit dem nächsten Start; den löst der Instanz-Admin mit `core.restartInstance` aus.

Jedes Plugin hat für das Laden seines Einstiegs, für `activate` und für `deactivate` je die Frist `PLUGIN_HOOK_TIMEOUT_MS`. Wird der Einstieg nicht rechtzeitig geladen, gilt das Plugin als nicht geladen (`load_timed_out`). Wird `activate` nicht rechtzeitig fertig, gilt das Plugin als nicht geladen (`activation_timed_out`) und der Start geht mit den übrigen weiter. Für ein Plugin, dessen `activate` fehlschlägt oder die Frist überschreitet, ruft der Kernel `deactivate` nicht auf; es muss selbst freigeben, was es bis dahin belegt hat. Wird `deactivate` nicht rechtzeitig fertig oder schlägt es fehl, nennt das Log das Plugin (`plugin deactivation timed out`, `plugin failed to deactivate`), die übrigen werden trotzdem deaktiviert, und die Instanz endet mit Exit-Code 1. Endet die Zustellung der Events nicht sauber, nennt das Log den Fehler im Eintrag `event delivery failed to stop`, und die Instanz endet mit Exit-Code 1; für die Job-Queue heißt der Eintrag `job queue failed to stop`, für das Lauschen auf die Notifications der [Echtzeit-Kanäle](#echtzeit-kanäle) `realtime notifications failed to stop`. Lassen sich danach die Datenbankverbindungen nicht schließen, nennt das Log den Fehler im Eintrag `database connections failed to close`, und die Instanz endet ebenfalls mit Exit-Code 1. Ein Signal während des Starts beendet den Start der Plugins: Der Kernel aktiviert kein weiteres Plugin (Log-Eintrag `plugin start stopped` mit den nicht aktivierten in `notActivated`), wartet auf ein gerade laufendes `activate` höchstens die Frist und deaktiviert dann die bereits aktiven Plugins. Lädt der Kernel beim Signal noch Einstiege, lädt er die der übrigen aktivierten Plugins zu Ende, je Plugin höchstens die Frist, und aktiviert danach keines.

Ein Artefakt eines aktiven Plugins, das die Instanz beim Start ablehnt, etwa weil seine Bytes in der Datenbank nicht mehr zum Digest der Installation passen, meldet der Kernel als Ladefehler `invalid_artifact` oder `unsafe_artifact` seines Plugins. Die übrigen Plugins sind davon nicht betroffen.

Kann ein Plugin nicht geladen werden, startet die Instanz trotzdem. Das Log nennt jeden Ladefehler als Eintrag `plugin not loaded` mit `plugin`, `reason` und einer ausformulierten Meldung in `detail`; der Eintrag `plugins started` fasst aktive (`active`) und nicht geladene (`notLoaded`) Plugins zusammen. Hat Code des Plugins oder der Core beim Bereitstellen einer Capability einen Fehler geworfen, steht er mit Name, Meldung und Stacktrace in `error`, ebenso im Eintrag `plugin failed to deactivate`. Fehlermeldungen eines Plugins stehen damit im Log und dürfen keine Secrets enthalten.

| `reason`                 | Bedeutung                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_manifest`       | Manifest, Rechte, Operationen, Settings, Events, Event-Abos, Jobs, Services, Extension Points, Beiträge oder Paketversion ungültig, Einstieg nicht ladbar, ID anders als im Paket.                                                                                                                                                                                                                                                                                                                                                                                                            |
| `invalid_plugin_id`      | `manifest.name` fehlt oder ist keine Plugin-ID: ohne Herausgeber, mit anderen Zeichen oder mit einem Schema-Namen über 63 Bytes.                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `invalid_artifact`       | Das Artefakt einer eingebauten Quelle fehlt, seine URL lässt sich nicht dekodieren, es hat einen anderen SHA-256 als die Quelle nennt oder als bei seiner Installation festgehalten, ist kein lesbares Archiv, ist entpackt größer als 128 MiB, enthält eine Datei, unter der eine andere liegt, legt Server-Teil, Migrationen oder Katalog unter `client/`, beschreibt ein anderes Plugin, eine andere Version oder einen fremden Herausgeber, oder sein Katalog ist ungültig, oder die ersten 16 Hex-Ziffern seines Digests gleichen denen eines zuvor gelesenen Artefakts mit Client-Teil. |
| `unsafe_artifact`        | Das Artefakt einer eingebauten Quelle enthält einen Pfad mit `..`, einen absoluten Pfad, einen Link oder einen Pfad doppelt; die Instanz entpackt es nicht.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `load_timed_out`         | Der Einstieg des Plugins wurde nicht innerhalb von `PLUGIN_HOOK_TIMEOUT_MS` geladen.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `unknown_plugin`         | Als aktiv markiert, aber kein Plugin-Paket stellt das Plugin bereit.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `duplicate_plugin`       | Mehrere Plugin-Pakete deklarieren dieselbe Plugin-ID; keines davon wird geladen.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `missing_dependency`     | Ein vorausgesetztes Plugin ist nicht installiert oder nicht als aktiv markiert.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `version_mismatch`       | Die Version eines vorausgesetzten Plugins erfüllt die Range nicht.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `dependency_not_loaded`  | Ein vorausgesetztes Plugin wurde selbst nicht geladen; `detail` nennt dessen Ursache.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `dependency_cycle`       | Plugins setzen einander im Kreis voraus; jedes Plugin des Kreises erhält diesen Grund.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `capability_unavailable` | Der Core konnte eine deklarierte Capability nicht bereitstellen; `activate` wurde nicht aufgerufen.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `migration_failed`       | Das Schema des Plugins konnte nicht migriert werden; `detail` nennt die Migration und den Fehler.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `activation_failed`      | `activate` des Plugins ist fehlgeschlagen.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `activation_timed_out`   | `activate` des Plugins wurde nicht innerhalb von `PLUGIN_HOOK_TIMEOUT_MS` fertig.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

### Installierte und aktive Plugins

Die Tabelle `core.plugins` ist die Wahrheit über die Plugins der Instanz (ADR-0060): je installiertem Plugin Herausgeber (`publisher`), Name (`name`), Version, SHA-256 des Artefakts (`digest`), Quelle (`source`, bisher nur `built_in`), ob es aktiv ist (`active`), das Artefakt selbst (`artifact`) und den Zeitpunkt der Installation (`installed_at`). Mit den Artefakten in der Datenbank startet eine Instanz ohne ihre Quellen, und ein Backup per `pg_dump` enthält die Plugins (ADR-0061).

Ist `core.plugins` beim Start leer, installiert die Instanz alle Artefakte der eingebauten Quellen: Jedes Unterverzeichnis von `BUILT_IN_SOURCES_DIRECTORY` ist eine Quelle mit ihrer `workbench-source.json` und den Artefakten, die sie anbietet; jedes prüft sie gegen den SHA-256 der Quelle, Beschreibung, Herausgeber und Katalog. Als aktiv markiert sie genau die, deren Manifest sie `essential` nennt, und meldet `plugins installed` mit allen installierten in `plugins` und den aktiven in `active`. Starten mehrere Instanzen gegen dieselbe leere Datenbank, installiert genau eine. Fehlt die `workbench-source.json` einer Quelle oder ist sie nicht lesbar, meldet sie `plugin package ignored` mit Verzeichnis (`directory`) und Grund (`problem`); lehnt sie ein Artefakt ab, meldet sie `plugin not installed` mit `plugin`, `reason` (`invalid_artifact` oder `unsafe_artifact`) und `detail`. In beiden Fällen installiert sie kein Plugin, startet ohne Plugins und installiert beim ersten Start, an dem sie jede Quelle liest und kein Artefakt ablehnt. Fehlt das Verzeichnis, meldet sie `built-in sources missing` mit `directory`, startet ohne Plugins und installiert beim ersten Start, der es findet.

Ist schon ein Plugin installiert, liest ein Start die eingebauten Quellen nicht; ein Plugin, das ein neueres Image zusätzlich mitbringt, bleibt in einer bestehenden Instanz uninstalliert.

Der Instanz-Admin listet die installierten Plugins, markiert eines als aktiv oder inaktiv und startet die Instanz neu, über die [Plugin-Verwaltung](#plugin-verwaltung) der Shell, die HTTP-API, MCP (`core_listInstalledPlugins`, `core_activatePlugin`, `core_deactivatePlugin`, `core_restartInstance`) und die Kommandozeile (`workbench core deactivate-plugin --input '{"plugin":"workbench/reference"}'`) (ADR-0062):

| Operation                   | Art        | Wo      | Wer           | Eingabe  | Ausgabe                                                                                                                                      |
| --------------------------- | ---------- | ------- | ------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `core.listInstalledPlugins` | `query`    | Instanz | Instanz-Admin | `{}`     | `isRestartPending`, `plugins` (je `plugin`, `publisher`, `name`, `version`, `isMarkedActive`, `isLoaded`, `isRestartPending`, `loadFailure`) |
| `core.activatePlugin`       | `mutation` | Instanz | Instanz-Admin | `plugin` | `plugin`, `version`, `digest`, `isMarkedActive`, `isRestartPending`                                                                          |
| `core.deactivatePlugin`     | `mutation` | Instanz | Instanz-Admin | `plugin` | `plugin`, `version`, `digest`, `isMarkedActive`, `isRestartPending`                                                                          |
| `core.restartInstance`      | `mutation` | Instanz | Instanz-Admin | `{}`     | `{}`                                                                                                                                         |

- `core.listInstalledPlugins` nennt jedes installierte Plugin, nach Plugin-ID sortiert, ohne Seiten, da eine Instanz wenige Plugins hat. `isLoaded` sagt, ob der Kernel es seit dem letzten Start geladen hat, `loadFailure` den Ladefehler, mit dem er es beim letzten Start abgelehnt hat (`{ reason }`, etwa `missing_dependency`, sonst `null`; die ausformulierte Meldung steht im Log-Eintrag `plugin not loaded`), `isRestartPending` je Plugin, ob seine Markierung davon abweicht, was der Kernel beim letzten Start versucht hat, und für die Liste, ob das für eines gilt.
- Aktivieren und Deaktivieren ändern nur die Markierung in `core.plugins`; der Kernel lädt ein Plugin oder lässt es weg erst mit dem nächsten Start. `isRestartPending` ist `true`, solange die Markierung nicht dem entspricht, was der Kernel beim letzten Start versucht hat, also jedes damals als aktiv markierte Plugin, geladen oder mit Ladefehler abgelehnt: nach dem Deaktivieren eines solchen und nach dem Aktivieren eines anderen Plugins. Wer ein eben deaktiviertes Plugin wieder aktiviert, erhält `false`. Ein als aktiv markiertes Plugin mit Ladefehler wartet auf keinen Neustart, denn der nächste Start lehnte es ebenso ab; aktiviert der Instanz-Admin das vorausgesetzte Plugin, das ihm fehlt, steht für dieses ein Neustart aus.
- Ein Plugin, das nicht installiert ist, scheitert mit `core.plugin_not_installed` (404). Das Deaktivieren eines Plugins, das ein geladenes und noch als aktiv markiertes Plugin per `requires` voraussetzt, scheitert mit `core.plugin_required` (409); `detail` nennt die abhängigen Plugins, die der Instanz-Admin zuerst deaktivieren muss. Die Voraussetzungen eines Plugins, das seit dem letzten Start nicht geladen ist, kennt die Instanz nicht; fehlt ihm nach dem Neustart ein vorausgesetztes, lädt der Kernel es nicht und meldet den Ladefehler.
- `core.restartInstance` antwortet `{}` und beendet die Instanz nach etwa 1 s geordnet wie nach `SIGTERM`, mit `shutting down` und `"reason":"restart"` im Log und Exit-Code 0; den neuen Start übernimmt die Restart-Policy des Containers (`restart: unless-stopped` in `compose.yaml`). Ohne eine solche Policy, etwa unter `bun dev`, bleibt die Instanz beendet.
- Ein Akteur, der kein Instanz-Admin ist, erhält für alle vier `not_instance_admin` (403) und hinterlässt einen Eintrag `denied`. Jedes Aktivieren und Deaktivieren hinterlässt einen Audit-Eintrag, der in `plugin` Plugin-ID (`plugin`), Version und Digest des installierten Plugins nennt; der Eintrag eines Neustarts nennt den Akteur (Migration `0067_name_plugins_in_audit_entries.sql`).

### Plugin-Paket anlegen

```sh
bun run create-plugin --name acme/time-tracking
```

Der Generator legt für die Plugin-ID `<herausgeber>/<name>` das Verzeichnis `packages/plugin-<herausgeber>--<name>` mit dem Paket `@<herausgeber>/plugin-<name>` in Version `0.1.0` an: `package.json` mit `workbench.plugin` (Name, `entry` `./src/plugin.ts`, `migrations` `./migrations`, `client` `./src/client/index.tsx`, `catalog` `./src/client/catalog.ts`) und dem Export `./contract`, den Einstieg mit der Capability `database`, einen Test (`src/plugin.test.ts`), der das Plugin mit dem [Test-Harness](#test-harness) startet, den Contract (`src/contract/index.ts`, er exportiert die Plugin-ID als `PLUGIN_ID`), den Client-Teil mit einer View `overview` im Hauptbereich und ihren Texten in `en` und `de` sowie ein leeres Verzeichnis `migrations/` (ADR-0041). Danach meldet er `plugin package created` mit `package` und `directory` und ruft `bun install`, das das Paket im Workspace verknüpft und `bun.lock` ergänzt; scheitert das, meldet er `dependencies not installed` mit `exitCode` und endet mit Exit-Code 1; das angelegte Paket bleibt dann stehen, ein zweiter Aufruf mit derselben Plugin-ID endet mit `package_exists`, und `bun install` ist von Hand nachzuholen. Das Paket besteht ohne Nacharbeit Biome, `tsc`, die Architekturtests und seinen eigenen Test und lädt, sobald es in `core.plugins` installiert und als aktiv markiert ist; `bun dev` installiert es bei seinem nächsten Start, aktiv wird es nach einem `UPDATE` mit dem Neustart darauf (siehe [Installierte und aktive Plugins](#installierte-und-aktive-plugins)).

Der Generator überschreibt nie etwas. Gibt es `packages/plugin-<herausgeber>--<name>` schon, ist die ID ungültig (wie für `manifest.name`), trägt sie den Herausgeber `workbench`, der den eingebauten Plugins vorbehalten ist, oder deklariert schon ein anderes Plugin-Paket das Plugin, schreibt er nichts und endet mit Exit-Code 1 und dem Log-Eintrag `plugin package not created` mit `reason` (`package_exists`, `invalid_plugin_id`, `reserved_publisher` oder `plugin_id_taken`) und `problem`. Fehlt `--name` oder ist eine Option unbekannt, endet er mit Exit-Code 1 und der Zeile `usage: create-plugin --name <publisher>/<name>` auf der Standardfehlerausgabe. Seine Log-Einträge stehen auf der Standardfehlerausgabe, die Ausgabe von `bun install` auf der Standardausgabe.

### Plugins als Herausgeber bauen

`@workbench/build` (`packages/build`) baut die Plugins eines Monorepos zu Artefakten und schreibt `workbench-source.json` mit Herausgeber, Plugins, Versionen, Artefakt-URLs und SHA-256-Digests (ADR-0057). Ein ungültiges Manifest oder ein ungültiger Katalog lassen den Build scheitern, ohne dass er etwas schreibt. Es erscheint mit SDK und Designsystem in GitHub Packages (`@cheety/workbench-build`, ADR-0058). Installation, Aufruf, Formate, eine Vorlage für einen GitHub-Workflow und das Veröffentlichen beschreibt [packages/build/README.md](packages/build/README.md). Die eingebauten Plugins baut `bun run build` auf diesem Weg zur eingebauten Quelle; Quellen anderer Herausgeber installiert die Instanz noch nicht.

### Shell

Unter `GET /` liefert die Instanz die Shell aus, den React-Client im Browser, unter `GET /assets/<Datei>` dessen Skripte und Stylesheet (ADR-0032), unter `GET /plugins/<Präfix>/<Datei>` die Chunks und das Stylesheet der Client-Teile aus den Artefakten, wobei `<Präfix>` die ersten 16 Hex-Ziffern des SHA-256 des Artefakts sind und `<Datei>` der Pfad unter `client/` im Artefakt (ADR-0059), unter `GET /popout` eine leere Seite, in die die Shell eine View als eigenes Fenster verschiebt (ADR-0033). Beide Seiten tragen `Cache-Control: no-cache` und eine Content-Security-Policy, die nur Skripte, Styles und Verbindungen zur eigenen Origin erlaubt und als einziges Inline-Skript die Import Map der Shell-Seite über ihren SHA-256. Die Import Map ordnet `react`, `react/jsx-runtime`, `react-dom`, `@workbench/ui` und `@workbench/sdk/client` je einer Datei der Shell unter `/assets/` zu, sodass der Code eines Plugins dieselbe React-Instanz nutzt wie die Shell (ADR-0059). Die Dateien unter `/assets/` tragen den Hash ihres Inhalts im Namen, die unter `/plugins/` den ihres Artefakts im Pfad, beide `Cache-Control: public, max-age=31536000, immutable`. Das Stylesheet eines Plugins hängt die Shell erst ein, wenn sie seinen Chunk lädt. Ein anderer Pfad, auch eine Datei, die nicht zum gebauten Client gehört, antwortet mit 404 (`route_not_found`).

Die Shell ist als Progressive Web App installierbar (ADR-0040): `GET /manifest.webmanifest` liefert das Web-App-Manifest (Name „Workbench“, Start unter `/`, eigenes Fenster, Icons mit 192 und 512 Pixeln unter `/assets/`), `GET /service-worker.js` den Service Worker; beide mit `Cache-Control: no-cache`. Der Service Worker legt beim Installieren die Shell eines Releases in einen eigenen Cache `workbench-shell-<hash>`: die Seiten unter `/` und `/popout`, das Web-App-Manifest und die Dateien unter `/assets/`, die die Shell zum Start braucht (ihr Skript und was es statisch importiert, Stylesheet, Theme-Hinweis, Icons). Die Chunks und Stylesheets der Client-Teile unter `/plugins/` (ADR-0056, ADR-0059) legt er erst in denselben Cache, wenn die Shell ihn zum ersten Mal abruft, und nur, wenn das Netz ihn mit Erfolg liefert. Die Seiten fragt er zuerst beim Netz und nimmt die gecachten nur, wenn das Netz fehlt, so öffnet auch ein Popout ohne Netz; die übrigen Dateien eines Releases liefert er aus dem Cache, sobald sie dort liegen. Ohne Netz zeigt die Shell deshalb nur die Views, deren Chunk sie in diesem Release schon einmal geladen hat. Jede andere Anfrage, vor allem an `/api/`, geht unverändert ans Netz und landet in keinem Cache, ebenso wenig personenbezogene Daten. Ein neuer `bun run build` ergibt einen anderen Service Worker; der Browser findet ihn beim nächsten Aufruf, er übernimmt sofort und löscht die Caches früherer Releases samt ihren Chunks. Ohne Netz lädt die gecachte Shell und sagt „Du bist offline. Die Workbench funktioniert wieder, sobald die Verbindung zurück ist.“, statt einer Fehlerseite; eine schon geladene Shell blendet denselben Hinweis ein, wenn die Verbindung abreißt. Scheitert ohne Netz ein Aufruf, den die geladene Shell zum Anzeigen braucht, etwa beim Wechsel des Workspace, zeigt sie statt des Layouts den Offline-Hinweis. Bearbeiten ohne Netz geht nicht. Kommt die Verbindung zurück, lädt die Shell von selbst weiter. Service Worker gibt es nur in einem sicheren Kontext, also über HTTPS oder auf `localhost`; über reines HTTP läuft die Shell ohne.

Die Shell fragt `GET /api/session`; ohne Session zeigt sie die Anmeldung mit Namen und lokalem Passwort. Danach fragt sie über `GET /api/plugins` die Kataloge der Client-Teile der aktiven Plugins und zeigt das Layout des ersten aktiven Plugins, das eines bereitstellt, mit den Views aller aktiven Plugins; ohne ein solches Plugin meldet sie, dass kein Layout aktiv ist. Das Default-Layout ist das Plugin `workbench/default-layout` mit Topbar, Navigation, Hauptbereich, rechter Sidebar und Statusleiste, je als Landmark, einem Link, der zum Hauptbereich springt, und in der Navigation einer Liste, die jede View zeigt oder eine geschlossene wieder öffnet. Jede Region ist eine eigene Docking-Fläche (ADR-0033): Der Nutzer zieht eine View an ihrem Reiter in eine andere Region oder an den Rand einer anderen View, um die Region zu teilen; eine Region, die die View nicht erlaubt, nimmt sie nicht an. Über die Schaltfläche „Layout“ im Kopf jeder View öffnet ein Dialog per Tastatur dieselben Aktionen: in jede erlaubte Region verschieben, rechts oder unten teilen (wenn die Gruppe weitere Views hat), schweben lassen und wieder andocken, in einem eigenen Fenster öffnen (schließt der Nutzer das Fenster, kehrt die View in ihre Region zurück) und schließen. Unter dem Layout zeigt die Shell eine Leiste „Workspace und Layout“: Dort wählt der Nutzer aus seinen Workspaces (`core.listWorkspaces`, die ersten 100), deren ID die Adresse als `?workspace=<id>` trägt, ohne Angabe den ersten. Die Shell speichert das Layout je Workspace nach jeder Änderung über `core.saveLayout` (siehe [Layouts](#layouts)) und stellt es nach dem Neuladen mit `core.findLayout` wieder her, ohne von selbst eine View zu öffnen und ohne es erneut zu speichern; eine geschlossene bleibt geschlossen. Hat der Nutzer im Workspace noch kein Layout, speichert sie die Default-Anordnung aller Regionen einmal, sobald sie angezeigt ist. Ein Popout kehrt beim Wiederherstellen in seine Region zurück. Eine View eines Plugins, das nicht mehr aktiv ist, zeigt sie mit ihrem gespeicherten Titel und „Plugin nicht installiert“; sie lässt sich wie jede andere verschieben oder schließen. Gespeichert ist auch, welches Plugin das Layout stellt: Ist das nicht `workbench/default-layout`, nennt die Leiste das Plugin, das das Default-Layout ersetzt. Das Command „Layout zurücksetzen“ (`core.resetLayout`) in der Leiste und in der Command-Palette zeigt das Layout von `workbench/default-layout` (ist es nicht aktiv, das des ersten Layout-Plugins) in seiner Default-Anordnung und speichert es. Scheitert das Speichern, meldet die Leiste „Das Layout konnte nicht gespeichert werden.“ Ist der Nutzer in keinem Workspace Mitglied, gilt das Layout bis zum Neuladen der Seite, und die Leiste sagt das (ADR-0034). Die Leiste verlinkt die [Workspace-Layouts](#workspace-layouts) des Workspace (`core.listWorkspaceLayouts`, die ersten 100, die neuesten zuerst) unter ihrer URL `?workspace=<id>&layout=<id>` und veröffentlicht die gezeigte Anordnung unter einem Namen (`core.publishLayout`), sobald eine Anordnung angezeigt ist und solange keine andere Veröffentlichung läuft; ohne das Recht dazu meldet sie „Deine Rolle erlaubt dir nicht, in diesem Workspace Layouts zu veröffentlichen.“ Öffnet ein Mitglied die URL, zeigt die Shell das Workspace-Layout (`core.getWorkspaceLayout`), speichert aber keine Änderung daran, bis es „Als Kopie übernehmen“ wählt (`core.adoptWorkspaceLayout`); dann speichert sie, was es inzwischen geändert hat, und entfernt `layout` aus der Adresse. Antwortet die Instanz mit 404, weil es das Workspace-Layout nicht gibt oder der Nutzer kein Mitglied des Workspace ist, zeigt die Shell beides gleich: den Workspace wie ohne `layout` (ohne Mitgliedschaft den ersten eigenen) und „Das Workspace-Layout aus der Adresse gibt es nicht.“ (ADR-0035). Unter der Leiste öffnet „Settings“ einen Dialog mit dem Setting `core.theme` des Cores (siehe [Theme](#theme)), das die Shell selbst beschriftet, und jedem Setting der aktiven Plugins im gezeigten Workspace (`core.listSettings`, siehe [Settings](#settings)); zeigt die Shell keinen Workspace, listet der Dialog unter „Deine Settings in jedem Workspace“ jedes Setting, das die Ebene Workspace nicht erlaubt, etwa `core.theme` (`core.listPersonalSettings`), mit dem Feld für den Wert des Nutzers. Das alles ohne Code eines Plugins: Die Shell rendert das Feld aus dem JSON Schema, eine Auswahl für `enum`, ein Kontrollkästchen für `boolean`, ein Zahlenfeld für `integer` und `number` (mit `minimum` und `maximum`) ein Textfeld für `string` (mit `minLength` und `maxLength`) und für `object` und `array` ein Textfeld mit dem Wert als JSON, das der Server gegen das Schema prüft; ist der Text kein JSON, meldet sie „Das Setting nimmt diesen Wert nicht an.“, ohne ihn zu senden. Für jede andere Form sagt sie, dass sie kein Feld zeigen kann. Beschriftet ist ein Setting mit dem Text, den der Client-Teil seines Plugins ihm gibt, sonst mit `title` des Schemas, sonst mit seinem Namen `<plugin>.<key>`, dazu mit `description` des Schemas; die Werte einer Auswahl zeigt sie mit den Texten des Plugins, sonst wie das Schema sie nennt. Sie nennt den effektiven Wert und die Ebene, von der er kommt, und bietet je erlaubter Ebene Workspace und Nutzer ein Feld zum Speichern und, wenn dort ein Wert steht, zum Löschen; ein gesperrtes Setting zeigt sie als gesperrt, mit Feldern, die sich nicht ändern lassen. Die Shell weiß nicht, welche Ebenen der Nutzer schreiben darf: Antwortet die Instanz mit 403, meldet sie für den Workspace „Deine Rolle erlaubt dir nicht, die Settings dieses Workspace zu ändern.“, mit 409 die Sperre, mit 422 „Das Setting nimmt diesen Wert nicht an.“ Erst „Werte der Instanz und Sperren verwalten“ fragt `core.listInstanceSettings`; dem Instanz-Admin zeigt sie dann je Setting den Wert der Instanz zum Speichern und Löschen und die Sperre zum Setzen und Aufheben, jedem anderen „Werte der Instanz und Sperren verwaltet nur der Instanz-Admin.“, und die Ablehnung hinterlässt wie jede einen Audit-Eintrag `denied`. Neben „Settings“ öffnen „Commands“ und `Ctrl+K` die Command-Palette und „Keyboard shortcuts“ den Dialog der Tastenkürzel (siehe [Commands und Tastenkürzel](#commands-und-tastenkürzel)). Zeigt die Shell einen Workspace, öffnen „Links“ und das Command „Links eines Objekts zeigen“ (`core.showLinks`) einen Dialog, der Objekte des Workspace nach dem Anfang ihres Titels findet (`core.searchObjects`, die ersten 20) und für das gewählte die ersten 100 Links und Backlinks nennt (`core.listLinks`, `core.listBacklinks`), je mit Link-Typ und Titel des anderen Objekts, das sich von dort aus ebenso öffnen lässt (siehe [Links](#links)). Antwortet die Instanz mit 404, weil das Objekt inzwischen abgemeldet ist, zum Workspace nicht gehört oder der Nutzer kein Mitglied ist, zeigt der Dialog „Objekt nicht verfügbar“ statt eines Fehlers. Die Texte stehen je Sprache in einer JSON-Datei; die Shell wählt Deutsch (`de`) oder Englisch (`en`) nach den Sprachen des Browsers, sonst Englisch.

Ein Plugin-Paket nennt den Code seines Client-Teils in `workbench.plugin.client` und dessen Katalog in `workbench.plugin.catalog` (ADR-0056):

```json
{
	"workbench": {
		"plugin": {
			"name": "board",
			"entry": "./src/plugin.ts",
			"client": "./src/client/index.tsx",
			"catalog": "./src/client/catalog.ts"
		}
	}
}
```

Der Katalog exportiert als Default das Ergebnis von `defineClientCatalog()` aus `@workbench/sdk/client`. Er ist nur Daten: Sein Modul darf Texte als JSON und `shortcut` importieren, aber nichts, was rendert, denn der Build liest ihn ohne Browser. Er nennt die Texte je Sprache (`messages`), die Views (`views`, je mit `id`, dem Schlüssel des Titels in den Texten und den Regionen, in denen sie laufen darf, `regions`, aus `topbar`, `navigation`, `main`, `sidebar` und `statusBar`, mindestens eine; in der ersten öffnet sie) die Commands (`commands`, siehe [Commands und Tastenkürzel](#commands-und-tastenkürzel)), die Region-Beiträge (`contributions`, je mit `id` in camelCase, je Plugin einmal, der Region in `region`, der Stelle in `place`, `header` oder `toolbar` über den Views der Region oder `footer` darunter, optional einer ganzen Zahl `order`, ohne sie 0; ein Plugin braucht dafür keine View, und die Shell zeigt die Beiträge einer Stelle nach `order`, bei Gleichstand nach `<plugin>.<id>`, in einer Gruppe wie „Toolbar der Region Hauptbereich“, die es ohne Beitrag nicht gibt; ist das Plugin nicht aktiv, fehlt sein Beitrag; das Referenz-Plugin trägt so einen Text zur Toolbar des Hauptbereichs bei; ADR-0038), die Texte seiner Settings (`settings`, je mit `key` des Settings, `label`, dem Schlüssel seines Texts, und `choices`, je mit `value` aus dem `enum` des Schemas und `label`; siehe [Settings](#settings)) und mit `layout: true`, dass der Client-Teil ein Layout stellt. Der Build gibt von den Texten nur die weiter, die der Katalog als Titel oder Beschriftung nennt. Der Client-Teil exportiert als Default das Ergebnis von `defineClientPlugin(catalog, code)` aus `@workbench/sdk/client`, mit dem Katalog und zu jeder seiner IDs dem Code: je View und Region-Beitrag die Komponente (`views`, `contributions`), je Command `input` oder `run` (`commands`) und, nur für ein Layout-Plugin, das Layout (`layout`); fehlt der Code zu einer ID des Katalogs, scheitert `tsc`. Das Layout füllt den Platz aus, den die Shell ihm gibt (die Höhe des Fensters ohne die Leiste darunter), und erhält die Views, den Nutzer, `logOut` und `layout`, die Schnittstelle der Shell zum Docking (`ctx.layout`): `layout.Region` zeigt eine Region an der Stelle, an der das Layout sie rendert, `layout.openView(id)` zeigt eine View oder öffnet sie wieder. Eine View erfährt über `useLayout()` ihre Region und, ob sie kompakt dargestellt werden soll (`isCompact`, wenn sie schmaler als 320 oder niedriger als 160 CSS-Pixel ist, nicht aber, solange die Shell sie noch nicht vermessen hat). Den gezeigten Workspace erreicht eine View über `useShownWorkspace()` aus `@workbench/ui`: `null`, solange die Shell keinen zeigt, sonst mit `id`, `call(operation, input)`, das die Operation `<plugin>.<name>` auf dem Workspace als Nutzer der Shell aufruft und mit ihrer Ausgabe antwortet oder scheitert, `subscribe(channel, { onSubscribed, onMessage })`, das einen [Kanal](#echtzeit-kanäle) `<plugin>.<name>` des Workspace abonniert, bis die View die zurückgegebene Funktion aufruft, und `enter(object, initial, onPresence)`, das für ein Objekt (`{ plugin, type, id }`) flüchtige Presence mit `cursor` und `selection` anmeldet und `{ update, leave }` zurückgibt (ADR-0052), und `openDocument(object, onStatus)`, das das [Kollaborations-Dokument](#kollaborations-dokumente) eines Objekts öffnet und `{ doc, close }` zurückgibt (ADR-0054). `onSubscribed` kommt, sobald das Abo gilt, auch erneut nach einem neuen Abo; dann lädt die View ihren Stand, `onMessage` bringt jede Nachricht, und `onPresence` liefert die aktuelle Liste aller im Objekt anwesenden Verbindungen (`actor`, `cursor`, `selection`). Die Shell hält dafür einen WebSocket auf `/api/realtime` mit ihrem Session-Cookie, den sie gleich nach der Anmeldung öffnet, um einen [Neustart](#plugin-verwaltung) zu bemerken; einen Kanal oder ein Objekt, das mehrere Views halten, meldet sie einmal an. Schließt sich der WebSocket, öffnet sie ihn erneut und abonniert jeden Kanal und betritt jedes offene Objekt mit seinem letzten Stand neu, nach einer zufälligen Wartezeit bis 1 s, die sich mit jedem gescheiterten Versuch in ihrer Obergrenze verdoppelt, höchstens bis 30 s, und nach einer gelungenen Verbindung wieder bei 1 s beginnt; endet ein Abo oder eine Presence mit `interrupted`, meldet sie sie sofort neu an, nach `access_revoked` oder einer Ablehnung (`refused`, `presence_refused`) nicht; nur nach `presence_refused` mit `state_too_large` hält sie das Objekt und betritt es mit dem nächsten `update` neu. Kommt danach noch ein `presence` für ein so verworfenes Objekt, weil der Hub ein inzwischen erneut gesendetes `enter` zugelassen hat, verlässt die Shell das Objekt mit `leave`, damit sie nicht in einem Objekt anwesend bleibt, das sie nicht mehr hält. Komponenten kommen nur aus `@workbench/ui`, Texte über `useMessages()` und `useLayout()` aus demselben Paket; dockview importiert nur die Shell im Core. Nennt `client` oder `catalog` keinen Pfad zu einer Datei im Paket oder nennt das Paket nur eines von beiden, überspringt der Kernel das Paket wie ein anderes ungültiges (`plugin package ignored`), und `bun run build` scheitert. Die View `overview` des Referenz-Plugins zeigt so die 20 neuesten Notizen des gezeigten Workspace (`workbench/reference.listNotes`) und lädt sie bei jeder Nachricht auf `workbench/reference.notes` neu; ein zweites Mitglied sieht eine neue Notiz ohne Neuladen. Wählt ein Mitglied dort eine Notiz aus, öffnet sie den Arbeitsstand dieser Notiz und zeigt über `enter` die in derselben Notiz anwesenden Mitglieder mit Cursor und Auswahl, bis es „Notiz verlassen“ wählt; darüber bearbeitet es über `openDocument` den Inhalt der Notiz gleichzeitig mit den anderen Mitgliedern. Die Client-Teile kommen aus den Artefakten der eingebauten Quellen, nicht aus dem Client; die Shell kennt nur die der aktiven Plugins, die `GET /api/plugins` nennt, und welche aktiv sind, bestimmt `core.plugins` (ADR-0060). Den Code eines Client-Teils lädt die Shell erst, wenn sie eine seiner Views öffnet, einen seiner Beiträge zeigt, eines seiner Commands ausführt oder sein Layout zeigt (ADR-0056). Scheitert das Laden oder fehlt der Code zu einer ID, zeigt nur die betroffene View oder der betroffene Beitrag „Das Plugin konnte nicht geladen werden.“, beim Layout steht der Hinweis an seiner Stelle, und ein Command meldet den Fehler wie eine gescheiterte Operation; Shell und andere Plugins laufen weiter. Beim nächsten Bedarf, etwa wenn die View wieder geöffnet wird oder das Command erneut läuft, fragt die Shell den Chunk noch einmal an.

#### Plugin-Verwaltung

Dem Instanz-Admin (`isInstanceAdmin` der Session) zeigt die Shell in der Leiste unter dem Layout den Link „Plugins verwalten“, auch wenn kein aktives Plugin ein Layout stellt oder das Layout nicht lädt; jedem anderen Nutzer nicht. Er führt auf `/?page=plugins`, die Plugin-Verwaltung, die ohne Code eines Plugins auskommt (ADR-0063). Sie listet die installierten Plugins (`core.listInstalledPlugins`) als Tabelle mit Herausgeber, Name, Version und Zustand: „Aktiv“, „Inaktiv“, „Aktiv nach dem Neustart“, „Inaktiv nach dem Neustart“ oder, für ein als aktiv markiertes Plugin mit Ladefehler, „Konnte nicht geladen werden“, und sagt, ob ein Neustart aussteht. Je Plugin aktiviert oder deaktiviert eine Schaltfläche es (`core.activatePlugin`, `core.deactivatePlugin`, siehe [Installierte und aktive Plugins](#installierte-und-aktive-plugins)); setzt ein aktives Plugin es voraus, meldet die Seite „Ein aktives Plugin setzt {plugin} voraus; deaktiviere zuerst dieses Plugin.“ „Instanz neu starten“ ruft `core.restartInstance`. Ruft ein anderer Nutzer `/?page=plugins` auf, zeigt die Shell ihm die gewohnte Oberfläche. Kann die Shell sich selbst nicht laden, etwa weil `GET /api/plugins` scheitert, zeigt sie „Die Workbench konnte nicht geladen werden.“ und, wenn sie die Session kennt, dem Instanz-Admin darunter ebenfalls „Plugins verwalten“; nach einem Neustart der Instanz lädt sie die Seite neu.

Nach einem Neustart öffnet jede offene Shell ihren WebSocket neu (siehe oben). Danach fragt sie `GET /api/plugins` und lädt die Seite neu, wenn die aktiven Plugins oder ihre Chunks nicht mehr die sind, mit denen sie gestartet ist; die Plugin-Verwaltung listet die Plugins dann neu.

### Migrationen

Nur ein Plugin mit der Capability `database` erhält ein eigenes Postgres-Schema, `plugin_<herausgeber>__<name>` mit `_` statt `-` (für `workbench/reference`: `plugin_workbench__reference`, für `acme/sticky-notes`: `plugin_acme__sticky_notes`). `ctx.capability("database")` liefert `{ schema }`. Nach ADR-0003 liest und schreibt ein Plugin nur in diesem Schema.

Seine SQL-Migrationen liegen in einem Verzeichnis des Plugin-Pakets, das die `package.json` unter `workbench.plugin.migrations` nennt:

```json
{
	"workbench": {
		"plugin": {
			"name": "board",
			"entry": "./src/plugin.ts",
			"migrations": "./migrations"
		}
	}
}
```

- Jede Datei mit der Endung `.sql` ist eine Migration. Ihr Name besteht aus vier Ziffern, einem Unterstrich und Kleinbuchstaben, Ziffern oder Unterstrichen, z. B. `0001_create_notes.sql`; die Migrationen laufen in der Reihenfolge ihrer Namen. Andere Dateien bleiben unbeachtet.
- Jede Migration läuft in einer eigenen Transaktion mit dem Schema des Plugins als `search_path`; Tabellen werden daher ohne Schema angelegt.
- Angewandte Migrationen hält die Tabelle `core.migrations` fest (Schema, Dateiname, Zeitpunkt); ein erneuter Start wendet nur neue Migrationen an. Eine angewandte Migration wird nie geändert, sondern durch eine neue ergänzt.
- Die Migrationen des Schemas `core` liegen in `packages/core/migrations` und laufen genauso, mit `core` als `search_path`. Sie legen `core.workspaces` an, die Tabelle der Workspaces (ADR-0002), `core.service_accounts` und `core.api_tokens` für die Service-Accounts und ihre API-Tokens (siehe [HTTP-API](#http-api)), `core.memberships` für die Mitgliedschaften, `core.roles` und `core.role_rights` für die Rollen und die Rechte eigener Rollen (siehe [Rechte und Mitgliedschaften](#rechte-und-mitgliedschaften)), `core.audit_entries` für das [Audit](#audit) sowie `core.events` und `core.event_deliveries`, die Outbox der [Events](#events), `core.jobs`, die Job-Queue der [Jobs](#jobs), `core.idempotency_keys` für die [Idempotency-Keys](#idempotency-keys), `core.invitations` für die [Einladungen](#einladungen), `core.layouts` für die [Layouts](#layouts) (Migration `0051_create_layouts.sql`), `core.workspace_layouts` für die [Workspace-Layouts](#workspace-layouts) (Migration `0052_create_workspace_layouts.sql`) sowie `core.instance_setting_values`, `core.workspace_setting_values`, `core.user_setting_values` und `core.setting_locks` für die [Settings](#settings) (Migration `0053_create_settings.sql`), `core.shortcuts` für die [persönlichen Tastenkürzel](#commands-und-tastenkürzel) (Migration `0055_create_shortcuts.sql`), `core.objects` für das [Objekt-Register](#objekt-register) (Migration `0056_create_objects.sql`) `core.links` für die [Links](#links) (Migrationen `0058_create_links.sql` und `0059_reject_self_links.sql`) sowie `core.collab_documents` und `core.collab_updates` für die [Kollaborations-Dokumente](#kollaborations-dokumente) (Migration `0065_create_collab_documents.sql`). Schlägt eine davon fehl, meldet das Log `instance failed to start` mit `reason` `core_schema_not_migrated`, und die Instanz lädt keine Plugins.
- Jeder Migrationslauf (erst `core`, dann die Schemas der Plugins) hält dieselbe Postgres-Advisory-Lock. Starten zwei Prozesse gleichzeitig, wartet der zweite (Log-Eintrag `migration lock held by another run, waiting`) und wendet nichts doppelt an. Ein Signal beendet das Warten; eine laufende Migration läuft zu Ende, weitere beginnen nicht. Jede Anweisung eines Laufs darf höchstens 60 s dauern, das Warten auf Tabellensperren eingeschlossen; dauert sie länger, schlägt die Migration fehl (`migration failed`) und der Lauf gibt die Lock frei (Begründung in ADR-0008). Lässt sich die Lock danach nicht freigeben, etwa weil die Verbindung während einer Migration abbrach, steht der Eintrag `migration lock not released` mit dem Fehler in `error` im Log; Postgres gibt die Lock mit der beendeten Verbindung ohnehin frei.
- Schlägt eine Migration fehl, wird sie zurückgerollt; die folgenden Migrationen desselben Schemas laufen nicht, die anderer Schemas schon. Das Log nennt Schema, Migration und Fehler (`migration failed`), das Plugin wird nicht geladen (`migration_failed`), und die Instanz meldet nicht „bereit“.
- Nennt die `package.json` Migrationen, deklariert das Manifest aber nicht `database`, ist das Manifest ungültig.

### Operationen

Ein Plugin deklariert seine Rechte und Operationen in `definePlugin({ manifest, rights, operations })`, jedes Recht mit `defineRight()`, jede Operation mit `defineOperation()` aus `@workbench/sdk`:

```ts
const labelEdit = defineRight({
	name: "board.label.edit",
	defaultRoles: ["owner", "editor"],
});

const renameLabel = defineOperation({
	name: "renameLabel",
	kind: "mutation",
	target: "workspace",
	right: labelEdit.name,
	input: z.object({ label: z.string().min(1) }),
	output: z.object({ label: z.string() }),
	execute: async (input, ctx) => ({ label: input.label }),
});
```

- `name` ist Verb und Objekt in camelCase (`createLabel`). Die Registry vergibt den Namen `<plugin>.<name>`, hier `acme/board.renameLabel`.
- `kind` ist `query` (nur lesen) oder `mutation`, `target` ist `object` oder `workspace`. Jede Operation eines Plugins läuft auf einem Workspace (nur einige Operationen des Cores laufen auf der Instanz, siehe [Workspaces, Mitgliedschaften und Rollen verwalten](#workspaces-mitgliedschaften-und-rollen-verwalten)); eine Operation mit `target` `object` greift auf ein einzelnes Objekt zu und muss in `execute` mindestens einmal `ctx.auth.requireAccess` aufrufen (siehe [Rechte und Mitgliedschaften](#rechte-und-mitgliedschaften)), sonst scheitert der Aufruf mit `internal_error` und wird zurückgerollt, deny by default.
- `right` nennt genau ein Recht, das das eigene Plugin in `rights` deklariert: `<plugin>.` gefolgt von Abschnitten aus Kleinbuchstaben, Ziffern und Bindestrichen, durch Punkte getrennt (`acme/board.label.edit`).
- Ein Recht nennt in `defaultRoles` die Startrollen `owner`, `editor` und `viewer`, denen es zusteht, jede höchstens einmal. Ein Recht mit leerer Liste steht keiner Startrolle zu (ADR-0021), aber einer eigenen Rolle, die der Instanz-Admin damit definiert (siehe [Workspaces, Mitgliedschaften und Rollen verwalten](#workspaces-mitgliedschaften-und-rollen-verwalten)).
- `input` und `output` sind Schemas nach [Standard Schema](https://standardschema.dev), etwa von zod 4 (ADR-0010).

Eine Operation mit unbekannter Art oder unbekanntem Ziel, ohne Recht oder mit mehreren, mit dem Recht eines anderen Plugins oder einem Recht, das das Plugin nicht deklariert, ohne Schema, ohne `execute`, mit einem Namen, den das Plugin schon deklariert, oder mit einem so langen Namen, dass ihr [MCP-Tool](#mcp) mehr als 64 Zeichen hätte, macht das Plugin ungültig, ebenso ein Recht mit dem Namen eines anderen Plugins, ohne `defaultRoles`, mit einer Rolle, die keine Startrolle ist oder doppelt vorkommt, oder ein doppelt deklariertes Recht: Es wird nicht geladen (`invalid_manifest`), und `detail` nennt jede fehlerhafte Operation und jedes fehlerhafte Recht.

### Aufruf einer Operation

Ein Akteur ruft eine Operation mit ihrem Namen, einem Workspace (für eine Operation auf der Instanz ohne) und einer Eingabe auf. Die Pipeline des Cores

1. sucht die Operation unter den Operationen des Cores (`core.<name>`) und der aktiven Plugins und prüft, dass der Aufruf genau dann einen Workspace nennt, wenn sie auf einem läuft,
2. öffnet eine Transaktion, für eine `query` nur lesend, mit dem Schema des Plugins als `search_path` (für eine Operation des Cores `core`),
3. prüft den Scope des API-Tokens, mit dem der Aufruf kam, vor dem Recht (siehe [API-Tokens verwalten](#api-tokens-verwalten)), sucht die Mitgliedschaft des Akteurs im Workspace in `core.memberships`, für eine `mutation` mit `FOR SHARE` auf Mitgliedschaft und Rolle, sodass ein Entzug der Mitgliedschaft oder eine Neudefinition der Rolle auf das Ende des Aufrufs wartet, und prüft, dass ihre Rolle das Recht der Operation hat; für eine Operation des Instanz-Admins prüft sie stattdessen, dass der Akteur Instanz-Admin ist (siehe [Rechte und Mitgliedschaften](#rechte-und-mitgliedschaften)),
4. prüft die Eingabe gegen das Eingabe-Schema,
5. führt `execute(input, ctx)` aus; `ctx` nennt `actor`, `workspace`, `auth` (siehe [Rechte und Mitgliedschaften](#rechte-und-mitgliedschaften)), `sql` (eine Funktion des Cores, die eine Anweisung als Tagged Template sofort in der Transaktion ausführt; weitere Methoden des Datenbank-Clients hat sie nicht, wie in Event-Handlern und Jobs), `now()`, `newId()`, `random()`, `publish()` (siehe [Events](#events)), `enqueue()` (siehe [Jobs](#jobs)), `readSetting()` (siehe [Settings](#settings)) und `objects` (siehe [Objekt-Register](#objekt-register)),
6. bildet den Rückgabewert über das Ausgabe-Schema ab,
7. schreibt für eine `mutation` einen Audit-Eintrag in dieselbe Transaktion (siehe [Audit](#audit)) und schreibt die Transaktion fest.

Wirft `execute`, passt die Ausgabe nicht zum Schema oder lässt sich der Audit-Eintrag nicht schreiben, wird die Transaktion zurückgerollt, samt der Events, die die Mutation publiziert, der Jobs, die sie eingereiht hat, und der Objekte, die sie an- oder abgemeldet hat. Ein fachlicher Fehler ist ein `OperationError` aus `@workbench/sdk` mit Art (`not_found`, `conflict`, `rejected`), Code (Kleinbuchstaben, Ziffern, Unterstriche) und einer Meldung für den Aufrufer; der Aufrufer erhält den Code als `<plugin>.<code>`, von einer Operation des Cores als `core.<code>`. Jeder andere Fehler erreicht den Aufrufer nur als `internal_error`.

| Code                            | Art             | Bedeutung                                                                                                                                                                                                  |
| ------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_input`                 | `invalid_input` | Die Eingabe passt nicht zum Eingabe-Schema; `issues` nennt je Befund Pfad und Meldung.                                                                                                                     |
| `invalid_idempotency_key`       | `invalid_input` | Der Idempotency-Key hat nicht 1 bis 255 sichtbare ASCII-Zeichen oder Leerzeichen ohne Komma.                                                                                                               |
| `idempotency_key_reused`        | `rejected`      | Der Idempotency-Key wurde schon für eine andere Operation, einen anderen Workspace oder eine andere Eingabe verwendet.                                                                                     |
| `unknown_operation`             | `not_found`     | Weder der Core noch ein aktives Plugin hat eine Operation dieses Namens.                                                                                                                                   |
| `workspace_required`            | `invalid_input` | Die Operation läuft auf einem Workspace, der Aufruf nennt keinen.                                                                                                                                          |
| `workspace_not_expected`        | `invalid_input` | Die Operation läuft auf der Instanz, der Aufruf nennt einen Workspace.                                                                                                                                     |
| `not_instance_admin`            | `forbidden`     | Nur ein Instanz-Admin darf die Operation aufrufen.                                                                                                                                                         |
| `workspace_not_found`           | `not_found`     | Der Workspace existiert nicht, der Akteur hat keine Mitgliedschaft in ihm, oder der Scope des API-Tokens nennt ihn nicht.                                                                                  |
| `operation_outside_token_scope` | `forbidden`     | Der Scope des API-Tokens nennt die Operation nicht.                                                                                                                                                        |
| `instance_outside_token_scope`  | `forbidden`     | Das API-Token ist auf Workspaces beschränkt, die Operation läuft auf der Instanz.                                                                                                                          |
| `missing_right`                 | `forbidden`     | Die Rolle der Mitgliedschaft des Akteurs hat das Recht der Operation nicht.                                                                                                                                |
| `object_not_found`              | `not_found`     | `ctx.auth` fand das Objekt nicht oder in einem anderen Workspace.                                                                                                                                          |
| `not_object_holder`             | `forbidden`     | `ctx.auth` fand das Objekt im Besitz eines anderen Akteurs.                                                                                                                                                |
| `internal_error`                | `internal`      | `execute` warf einen anderen Fehler als `OperationError`, die Ausgabe passt nicht zum Schema, eine Operation auf einem Objekt fragte `ctx.auth` nie, oder die Pipeline scheiterte außerhalb von `execute`. |
| `<plugin>.<code>`               | aus dem Fehler  | `execute` warf einen `OperationError`.                                                                                                                                                                     |

Ein `internal_error` steht mit `correlationId`, `operation` und `reason` im Log als Eintrag `operation failed`: `execute_threw`, wenn `execute` warf, mit dem Fehler in `error`; `invalid_output` mit den Befunden des Ausgabe-Schemas in `issues`; `object_access_unchecked`, wenn `execute` einer Operation mit `target` `object` zurückkehrte, ohne `ctx.auth.requireAccess` aufzurufen; oder `pipeline_failed`, wenn die Pipeline außerhalb von `execute` scheiterte (etwa ein Schema, das wirft oder ein Ergebnis liefert, das nicht Standard Schema entspricht, ein unerreichbares Postgres beim Öffnen der Transaktion oder beim Prüfen des Workspace, ein Audit-Eintrag, der sich nicht schreiben lässt, ein gescheitertes Festschreiben), mit dem Fehler in `error`.

Jedes Scheitern lässt sich als Problem Details nach RFC 9457 abbilden (`toProblemDetails` in `packages/core/src/problem-details.ts`), mit `type` `urn:workbench:problem:<code>`, `title` und `status` nach der Art (`invalid_input` 400, `forbidden` 403, `not_found` 404, `conflict` 409, `rejected` 422, `internal` 500), `detail`, `code`, `correlationId` und `issues`:

```json
{
	"type": "urn:workbench:problem:invalid_input",
	"title": "Bad Request",
	"status": 400,
	"detail": "the input does not match the input schema of the operation",
	"code": "invalid_input",
	"correlationId": "request-7",
	"issues": [{ "path": ["title"], "message": "Too small" }]
}
```

#### Rechte und Mitgliedschaften

Jede Operation eines Plugins verlangt eine Mitgliedschaft des Akteurs im Workspace des Aufrufs, deny by default (ADR-0021). `core.memberships` hält je Workspace und Akteur (Art und ID) genau eine Rolle aus `core.roles`: eine der Startrollen `owner`, `editor` oder `viewer` oder eine eigene Rolle (ADR-0022).

- Ohne Mitgliedschaft antwortet die Pipeline mit `workspace_not_found`, genau wie für einen Workspace, den es nicht gibt, und prüft die Eingabe nicht; der Akteur erfährt so nicht, ob der Workspace existiert.
- Gewährt die Rolle das Recht der Operation nicht, scheitert der Aufruf mit `missing_right` (Art `forbidden`, per HTTP 403). Eine Startrolle hat ein Recht genau dann, wenn das Plugin sie in den `defaultRoles` des Rechts nennt, eine eigene Rolle genau dann, wenn `core.role_rights` es ihr zuordnet.
- Das Referenz-Plugin gibt `workbench/reference.note.read` allen drei Startrollen, `workbench/reference.note.create` und `workbench/reference.note.edit` nur `owner` und `editor`; ein `viewer` kann also `workbench/reference.listNotes` aufrufen, `workbench/reference.createNote` nicht. Das Recht `core.audit.read` des Cores hat nur `owner`, das Recht `core.layout.arrange` alle drei Startrollen, `core.layout.publish` nur `owner` und `editor`, `core.setting.read` alle drei Startrollen, `core.setting.configure` nur `owner`.
- Workspaces, Mitgliedschaften und eigene Rollen verwaltet der Instanz-Admin über Operationen des Cores (siehe unten).

Für Zugriffe auf einzelne Objekte im Use Case gibt es `ctx.auth.requireAccess(object)`. Das Plugin liest sein Objekt nur über dessen ID, ohne Filter auf den Workspace, und reicht dessen Workspace und Besitzer (`holder`, ein Akteur oder `null`, wenn das Objekt keinen Besitzer hat) weiter; `requireAccess` gibt das Objekt unverändert zurück oder wirft:

```ts
const [row] =
	await ctx.sql`SELECT workspace_id, holder_kind, holder_id FROM notes WHERE id = ${noteId} FOR UPDATE`;
ctx.auth.requireAccess(row === undefined ? undefined : accessedNoteOf(row));
```

- `undefined` (kein Objekt) und ein Objekt eines anderen Workspace scheitern gleich, mit `object_not_found`, sodass ein Akteur fremde Objekte nicht von fehlenden unterscheiden kann.
- Ein Objekt mit einem anderen Akteur als Besitzer scheitert mit `not_object_holder`.
- Die Pipeline merkt sich die erste Verweigerung aus `ctx.auth` für den Aufruf. Fängt `execute` den Fehler und kehrt zurück oder wirft einen anderen, scheitert der Aufruf trotzdem mit dieser Verweigerung: Die Transaktion wird zurückgerollt, und das Audit nennt den Zugriff als `denied`.

Ein verweigerter Zugriff hinterlässt einen Audit-Eintrag mit dem Ergebnis `denied` (siehe [Audit](#audit)): eine fehlende Mitgliedschaft in einem existierenden Workspace, ein fehlendes Recht, und ein Objekt eines anderen Workspace oder Besitzers aus `ctx.auth`. Kein Eintrag entsteht für einen Workspace, den es nicht gibt, und für ein Objekt, das es nicht gibt. Die Pipeline rollt die Transaktion des Aufrufs zurück und schreibt den Eintrag in einer eigenen; lässt er sich nicht schreiben, scheitert der Aufruf mit `internal_error` (`reason` `pipeline_failed`). Je Akteur, Workspace, Operation und Grund (`reason`) entsteht höchstens ein Eintrag `denied` pro Minute in UTC (`occurredAt` von `hh:mm:00.000` bis `hh:mm:59.999`); jede weitere Verweigerung derselben Minute wird dem Aufrufer genauso gemeldet, hinterlässt aber keinen Eintrag. So kann ein Akteur ohne Mitgliedschaft das Audit eines Workspace nicht beliebig wachsen lassen.

#### Workspaces, Mitgliedschaften und Rollen verwalten

Instanz-Admin ist jeder Service-Account, dessen ID `INSTANCE_ADMIN_SERVICE_ACCOUNTS` nennt, und jeder Nutzer, dessen ID `INSTANCE_ADMIN_USERS` nennt (siehe [Umgebungsvariablen](#umgebungsvariablen)); ohne Angabe gibt es keinen, und niemand kann Workspaces anlegen oder Rollen definieren. Eine Änderung wirkt nach einem Neustart (ADR-0022). Der Instanz-Admin braucht für die folgenden Operationen keine Mitgliedschaft, sieht aber die Inhalte eines Workspace nur mit einer.

Diese Operationen des Cores laufen auf der Instanz, ohne Workspace: per HTTP als `POST /api/operations/<operation>`, als MCP-Tool ohne Argument `workspace`, im CLI ohne `--workspace`.

| Operation                       | Art        | Wer           | Eingabe                                 | Ausgabe                                                                                   |
| ------------------------------- | ---------- | ------------- | --------------------------------------- | ----------------------------------------------------------------------------------------- |
| `core.createWorkspace`          | `mutation` | Instanz-Admin | `name` (1 bis 200 Zeichen)              | `id`, `name`                                                                              |
| `core.deleteWorkspace`          | `mutation` | Instanz-Admin | `workspace` (UUID)                      | `id`, `name`, `deletedAt`, `restorableUntil`                                              |
| `core.restoreWorkspace`         | `mutation` | Instanz-Admin | `workspace` (UUID)                      | `id`, `name`                                                                              |
| `core.defineRole`               | `mutation` | Instanz-Admin | `name`, `rights` (Liste, höchstens 200) | `name`, `rights` sortiert                                                                 |
| `core.listInstanceAuditEntries` | `query`    | Instanz-Admin | `limit` (1 bis 100), `cursor`           | wie `core.listAuditEntries`, über alle Workspaces und die Instanz (siehe [Audit](#audit)) |
| `core.listWorkspaces`           | `query`    | jeder Akteur  | `limit` (1 bis 100), `cursor`           | `workspaces` (je `id`, `name`, `role`), `nextCursor`                                      |

Diese laufen auf dem Workspace der Mitgliedschaft, per HTTP unter `/api/workspaces/<workspace>/operations/<operation>`:

| Operation               | Art        | Wer           | Eingabe                        | Ausgabe                                                                                      |
| ----------------------- | ---------- | ------------- | ------------------------------ | -------------------------------------------------------------------------------------------- |
| `core.grantMembership`  | `mutation` | Instanz-Admin | `actor` (`kind`, `id`), `role` | `workspace`, `actor`, `role`                                                                 |
| `core.revokeMembership` | `mutation` | Instanz-Admin | `actor` (`kind`, `id`)         | `revoked` (`true` oder `false`, wenn es keine gab), `role` (die entzogene Rolle oder `null`) |

- Ein Akteur, der kein Instanz-Admin ist, erhält `not_instance_admin` (403), auf einem Workspace aber nur, wenn er dort Mitglied ist; ohne Mitgliedschaft erhält er `workspace_not_found` wie bei jeder Operation.
- `core.listWorkspaces` nennt nur Workspaces, in denen der Akteur eine Mitgliedschaft hat, mit deren Rolle, sortiert nach Name und ID; auch ein Instanz-Admin sieht nur seine. `nextCursor` ist `null`, wenn nichts mehr folgt; ein ungültiger Cursor scheitert mit `core.invalid_cursor`.
- `core.grantMembership` vergibt eine Mitgliedschaft oder ändert die Rolle einer bestehenden. Eine Rolle, die es nicht gibt, scheitert mit `core.unknown_role` (404), ein Nutzer, den es nicht gibt, mit `core.user_not_found` (404), ein Service-Account, den es nicht gibt, mit `core.service_account_not_found` (404) ein deaktivierter Service-Account mit `core.service_account_deactivated` (422, siehe [Service-Accounts verwalten](#service-accounts-verwalten)) und ein deaktivierter Nutzer mit `core.user_deactivated` (422, siehe [Nutzer verwalten](#nutzer-verwalten)). `core.revokeMembership` prüft den Akteur nicht und entzieht auch eine Mitgliedschaft, die vor dieser Prüfung an einen unbekannten Akteur vergeben wurde.
- `core.defineRole` legt eine eigene Rolle an oder ersetzt ihre Rechte vollständig; ein Mitglied mit dieser Rolle hat danach genau diese Rechte. Der Name besteht aus Kleinbuchstaben, Ziffern und Bindestrichen, beginnt mit einem Buchstaben und hat höchstens 63 Zeichen. Ein Name einer Startrolle scheitert mit `core.start_role_not_definable`, ein Recht, das keine Operation des Cores oder eines aktiven Plugins über eine Rolle vergibt (auch eines des Instanz-Admins), mit `core.unknown_right` (beide 422). Die Rechte der Startrollen kommen weiter aus den `defaultRoles` der Plugins.
- `core.deleteWorkspace` legt den Workspace in den Papierkorb (ADR-0050, Spalte `core.workspaces.deleted_at` aus Migration `0062_move_deleted_workspaces_into_the_trash.sql`): Von da an ist er für jeden Akteur, auch den Instanz-Admin, unsichtbar wie ein Workspace, den es nicht gibt; `core.listWorkspaces` nennt ihn nicht mehr, jede Operation auf ihm, auch `core.grantMembership`, scheitert mit `workspace_not_found` (404), ebenso ein Job oder Event-Handler eines anderen Workspace, der dort eine Operation aufruft, und `core.createInvitation` mit `core.workspace_not_found`; `core.listInvitations` nennt seine Einladungen nicht, `core.revokeInvitation` scheitert für sie mit `core.invitation_not_found` (404) und ändert nichts. Mitgliedschaften, Objekte, Settings und die Daten der Plugins bleiben bis zur Bereinigung unverändert. Die Jobs des Workspace und die Zustellungen seiner Events ruhen, solange er im Papierkorb liegt: Der Core versucht sie nicht und zählt keinen Versuch, sie bleiben `pending` oder offen in `core.event_deliveries`. Nach einer Wiederherstellung laufen sie beim nächsten Durchgang; nach der Bereinigung sind die Jobs fort, und die Zustellungen der Events laufen weiter. Die Zustellfrist eines Events, 30 Tage ab `occurred_at`, läuft auch im Papierkorb ab. Ein zweiter Aufruf ändert nichts und nennt den ersten Zeitpunkt; ein Workspace, den es nicht gibt, scheitert mit `core.workspace_not_found` (404).
- Die Papierkorb-Frist ist fest 30 Tage ab `deletedAt` und rechnet mit der Uhr der Instanz; `restorableUntil` nennt ihr Ende. Bis dahin macht `core.restoreWorkspace` den Workspace mit allem, was ihm zugeordnet ist, wieder sichtbar; für einen Workspace, der nicht gelöscht ist, antwortet es ohne Änderung. Danach, und für einen Workspace, den es nicht gibt, scheitert es mit `core.workspace_not_found` (404). Eine Operation, die die Workspaces im Papierkorb listet, gibt es nicht; ihre IDs nennt `core.listInstanceAuditEntries`.
- Nach der Frist bereinigt der Cron-Job des Cores `core.purgeElapsedWorkspaces`, der alle fünf Minuten (`*/5 * * * *`) läuft, den Workspace: In einer Transaktion, je Workspace in einem eigenen Savepoint, entfernt er seine Zeile, Mitgliedschaften, Einladungen, Layouts, Workspace-Layouts, Werte der Settings auf der Ebene Workspace, Secrets, Objekte samt Links und Kollaborations-Dokumenten, Idempotency-Keys und Jobs und publiziert genau einmal das Event `core.WorkspaceDeleted` (siehe [Events](#events)), auf das jedes Plugin seine Daten des Workspace entfernt. Seine Audit-Einträge und seine Events bleiben stehen und nennen weiter seine ID (Migration `0063_keep_audit_entries_and_events_of_purged_workspaces.sql`). In derselben Transaktion schreibt er einen Audit-Eintrag `succeeded` mit `operation` `core.purgeElapsedWorkspaces`, dem bereinigten Workspace in `workspace` und dem Core als `actor` (`{"kind":"service_account","id":"core"}`; einen Service-Account mit dieser ID gibt es nicht, ihre IDs sind UUIDs); `core.listInstanceAuditEntries` nennt ihn. Je Lauf entfernt er höchstens 10 000 Zeilen aus diesen Tabellen, jede Anweisung höchstens so viele, wie davon übrig sind, und bereinigt höchstens zehn Workspaces; einen Workspace mit mehr Zeilen bereinigt er über mehrere Läufe und publiziert das Event mit dem Lauf, der seine letzte Zeile entfernt. Seine Zeilen in `core.links`, `core.invitations`, `core.idempotency_keys` und `core.jobs` findet er über die Indizes auf `workspace_id` aus Migration `0064_index_rows_of_a_workspace_for_its_purge.sql`; die Migration baut sie ohne `CONCURRENTLY`, Schreiben in diese Tabellen wartet also, bis sie angelegt sind. Scheitert die Bereinigung eines Workspace, meldet das Log `workspace not purged` (Stufe `error`) mit `job` (`core.purgeElapsedWorkspaces`), `workspace` und dem Fehler in `error`; nur dessen Zeilen rollen zurück, die übrigen Workspaces des Laufs bereinigt der Job, und der nächste Lauf versucht ihn erneut. Der Versuch des Jobs gilt dennoch als gelungen.
- Eine Rolle lässt sich nicht löschen, ein Workspace nicht umbenennen.

Jede dieser Mutationen hinterlässt einen Audit-Eintrag: `core.createWorkspace` mit dem angelegten Workspace, `core.deleteWorkspace` und `core.restoreWorkspace` mit dem gelöschten oder wiederhergestellten, `core.defineRole` mit `workspace` `null`, eine Änderung einer Mitgliedschaft mit ihrem Workspace, sodass auch dessen Owner Anlage und Mitgliedschaften in `core.listAuditEntries` sehen. Der Eintrag von `core.grantMembership` und `core.revokeMembership` nennt in `member` den Akteur der Mitgliedschaft und in `role` die vergebene oder entzogene Rolle (`null`, wenn es keine Mitgliedschaft zu entziehen gab), der von `core.defineRole` in `role` die Rolle und in `rights` die Rechte, die die Definition ihr gab, sortiert und vollständig, auch leer. Ein verweigerter Aufruf hinterlässt einen Eintrag `denied` mit `reason` `not_instance_admin`.

#### Layouts

Das [Layout](#shell) eines Akteurs in einem Workspace speichert der Core in `core.layouts`, je Workspace und Akteur eine Zeile (ADR-0034). Beide Operationen laufen auf dem Workspace der Mitgliedschaft und verweisen auf das Recht `core.layout.arrange`, das alle drei Startrollen haben; ein Akteur ohne Mitgliedschaft erhält `workspace_not_found` (404).

| Operation         | Art        | Eingabe                   | Ausgabe                                              |
| ----------------- | ---------- | ------------------------- | ---------------------------------------------------- |
| `core.findLayout` | `query`    | `{}`                      | `layout`: `layoutPlugin` und `regions`, sonst `null` |
| `core.saveLayout` | `mutation` | `layoutPlugin`, `regions` | `savedAt`                                            |

- Beide lesen und schreiben nur das Layout des aufrufenden Akteurs; das eines anderen Mitglieds erreicht keine Eingabe.
- `layoutPlugin` ist die ID des Plugins, dessen Layout die Shell zeigt, `regions` ein JSON-Objekt mit dem Zustand je Region, den nur die Shell deutet, höchstens 256 KiB (262144 Bytes) als JSON. Eine größere Eingabe oder ein `layoutPlugin`, das keine Plugin-ID ist, scheitert mit `invalid_input`.
- `core.saveLayout` ersetzt das gespeicherte Layout ganz und hinterlässt wie jede Mutation einen Audit-Eintrag mit dem Workspace.

#### Workspace-Layouts

Ein Workspace-Layout ist ein Layout, das ein Mitglied im Workspace veröffentlicht hat und das andere Mitglieder als Kopie übernehmen (ADR-0035). Der Core speichert es in `core.workspace_layouts`, mit Name, `layoutPlugin`, `regions` und Zeitpunkt, aber ohne den Akteur, der es veröffentlicht hat; den nennt nur das Audit. Alle vier Operationen laufen auf dem Workspace; ein Akteur ohne Mitgliedschaft erhält `workspace_not_found` (404).

| Operation                   | Art        | Recht                 | Eingabe                           | Ausgabe                                                     |
| --------------------------- | ---------- | --------------------- | --------------------------------- | ----------------------------------------------------------- |
| `core.publishLayout`        | `mutation` | `core.layout.publish` | `name`, `layoutPlugin`, `regions` | `id`, `name`, `layoutPlugin`, `publishedAt`                 |
| `core.listWorkspaceLayouts` | `query`    | `core.layout.arrange` | `limit` (1–100), `cursor`         | `workspaceLayouts` wie die Ausgabe oben, `nextCursor`       |
| `core.getWorkspaceLayout`   | `query`    | `core.layout.arrange` | `workspaceLayout` (ID)            | `id`, `name`, `layoutPlugin`, `regions`, `publishedAt`      |
| `core.adoptWorkspaceLayout` | `mutation` | `core.layout.arrange` | `workspaceLayout` (ID)            | `layout`: `layoutPlugin` und `regions` der Kopie, `savedAt` |

- `core.publishLayout` legt bei jedem Aufruf ein neues Workspace-Layout an; `name` hat nach dem Trimmen 1 bis 100 Zeichen, `layoutPlugin` und `regions` gelten wie bei `core.saveLayout`. Das Recht `core.layout.publish` haben `owner` und `editor`; ein `viewer` scheitert mit `missing_right` (403).
- `core.listWorkspaceLayouts` nennt die Workspace-Layouts des Workspace, die neuesten zuerst, ohne `regions`, seitenweise mit `nextCursor` wie `core.listUsers`.
- `core.adoptWorkspaceLayout` kopiert `layoutPlugin` und `regions` in das Layout des aufrufenden Akteurs in `core.layouts` und ersetzt es wie `core.saveLayout`. Ändert der Akteur danach sein Layout, bleibt das Workspace-Layout, wie es ist.
- `core.getWorkspaceLayout` und `core.adoptWorkspaceLayout` prüfen das Workspace-Layout mit `ctx.auth`: Eines, das es nicht gibt, und eines eines anderen Workspace scheitern gleich mit `object_not_found` (404). Ein Akteur erfährt so weder über einen fremden Workspace noch über eine geratene ID, ob ein Workspace-Layout existiert.
- Ein Workspace-Layout bleibt stehen, bis es eine Operation zum Zurückziehen gibt; die Löschung eines Nutzers berührt es nicht, weil es ihn nicht nennt.

#### Objekt-Register

Ein Plugin meldet seine Objekte im Objekt-Register an und ab, damit Suche, Backlinks und Graph sie finden, ohne das Plugin zu kennen (ADR-0042). Der Core führt es in `core.objects` (Migration `0056_create_objects.sql`), je Objekt nur Plugin, Typ, ID, Workspace und Titel, keinen Inhalt. Eine Mutation ruft dafür in `execute`

```ts
await ctx.objects.register([
	{ type: "label", id: label.id, title: label.name },
]);
await ctx.objects.unregister([{ type: "label", id: label.id }]);
```

- Beide nehmen eine Liste, also auch viele Objekte auf einmal, höchstens 1000 je Aufruf. Plugin und Workspace setzt der Core aus dem Aufruf: Ein Plugin meldet nur eigene Objekte an und ab, und nur im Workspace der Mutation. Dieselbe ID mit demselben Typ in einem anderen Plugin ist ein anderes Objekt.
- Beide schreiben in die Transaktion der Mutation: Wird sie zurückgerollt, ist auch das An- oder Abmelden fort.
- `type` besteht aus Buchstaben und Ziffern in camelCase, höchstens 50 Zeichen, `id` aus 1 bis 200 beliebigen Zeichen, `title` aus 1 bis 200 Zeichen nach dem Trimmen. Ein angemeldetes Objekt erneut anzumelden ersetzt seinen Titel; ein nicht angemeldetes abzumelden bewirkt nichts.
- `register` und `unregister` werfen, und die Mutation scheitert mit `internal_error` (`execute_threw` im Log, mit dem Fehler in `error`), wenn ein Objekt nicht zu diesen Regeln passt, ein Aufruf dasselbe Objekt zweimal oder mehr als 1000 Objekte nennt (`InvalidObjectRegistrationError`), das Plugin das Objekt schon in einem anderen Workspace angemeldet hat (`ObjectRegisteredInAnotherWorkspaceError`) oder eine Query sie aufruft (`ObjectRegisterChangedByQueryError`).
- Die ID eines Objekts muss je Plugin und Typ in der ganzen Instanz eindeutig sein und darf nicht aus Eingaben eines Nutzers abgeleitet sein (etwa einem Slug oder einem externen Schlüssel); ein Plugin vergibt sie mit `ctx.newId()`. Sonst verriete `ObjectRegisteredInAnotherWorkspaceError` einem Mitglied eines Workspace, dass es ein Objekt mit dieser ID in einem anderen Workspace gibt, in dem es nicht Mitglied ist.

Gesucht wird über eine Operation des Cores auf dem Workspace:

| Operation            | Art     | Recht                | Eingabe                                            | Ausgabe                                                        |
| -------------------- | ------- | -------------------- | -------------------------------------------------- | -------------------------------------------------------------- |
| `core.searchObjects` | `query` | `core.object.search` | `query` (1–200 Zeichen), `limit` (1–100), `cursor` | `objects`: je `plugin`, `type`, `id` und `title`; `nextCursor` |

- `core.searchObjects` nennt die Objekte des Workspace, deren Titel mit `query` beginnt, ohne Rücksicht auf Groß- und Kleinschreibung; `%`, `_` und `\` in `query` gelten wörtlich. Sortiert ist nach Titel, bei gleichem Titel nach ID, Plugin und Typ, seitenweise mit `nextCursor` wie `core.listUsers`; ein Cursor, der keine Stelle nennt, scheitert mit `core.invalid_cursor` (422).
- Das Recht `core.object.search` haben alle drei Startrollen. Ein Akteur ohne Mitgliedschaft erhält `workspace_not_found` (404), wie für einen Workspace, den es nicht gibt; Objekte eines anderen Workspace nennt die Suche nie, auch keine Anzahl.
- Die Suche liest über den Index `objects_workspace_title_idx` auf Workspace und kleingeschriebenem Titel nur die Objekte des Workspace mit passendem Titelanfang, nie das ganze Register. Den eindeutigen Index auf Plugin, Typ und ID, über den An- und Abmelden ein Objekt finden, stellt der Primärschlüssel.
- Das Referenz-Plugin meldet jede Notiz beim Anlegen mit dem Typ `note` an und beim Umbenennen mit dem neuen Titel erneut.
- Abmelden entfernt in derselben Transaktion alle [Links](#links), die von dem Objekt ausgehen oder auf es zeigen.

#### Links

Ein Link ist eine gerichtete, typisierte Beziehung zwischen zwei Objekten im Objekt-Register desselben Workspace, auch verschiedener Plugins (ADR-0044). Seine Bedeutung ist ein Link-Typ, den ein Plugin in `linkTypes` seiner Definition deklariert (siehe [Plugins](#plugins)). Der Core führt die Links in `core.links` (Migration `0058_create_links.sql`), je Link Workspace, Ausgangsobjekt, Link-Typ und Zielobjekt. Verlinkt und gelesen wird über Operationen des Cores auf dem Workspace:

| Operation            | Art        | Recht            | Eingabe                                                                 | Ausgabe                                                                                                  |
| -------------------- | ---------- | ---------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `core.linkObjects`   | `mutation` | `core.link.edit` | `from` und `to`, je `plugin`, `type` und `id`; `type`, der Link-Typ     | `from`, `to`, `type`                                                                                     |
| `core.listLinks`     | `query`    | `core.link.read` | `object` (`plugin`, `type`, `id`), `limit` (1–100), `cursor`            | `links`: je `type` und `object` mit `plugin`, `type`, `id` und `title` des Zielobjekts; `nextCursor`     |
| `core.listBacklinks` | `query`    | `core.link.read` | `object`, `type` (ein Link-Typ oder `null` für alle), `limit`, `cursor` | `links`: je `type` und `object` mit `plugin`, `type`, `id` und `title` des Ausgangsobjekts; `nextCursor` |

- `core.linkObjects` scheitert mit `object_not_found` (404), wenn eines der beiden Objekte nicht angemeldet ist, auch wenn eine andere Mutation es während des Anlegens abmeldet, oder zu einem anderen Workspace gehört; beides sieht gleich aus, und der Fall eines anderen Workspace hinterlässt einen Audit-Eintrag `denied`. Ein Link-Typ, den kein aktives Plugin deklariert, scheitert mit `core.undeclared_link_type` (422), ein Link von einem Objekt auf sich selbst mit `core.self_link` (422); `core.links` lässt einen solchen Link auch selbst nicht zu (Migration `0059_reject_self_links.sql`). Denselben Link erneut anzulegen gelingt und lässt einen einzigen Link stehen.
- `core.listLinks` nennt die Links, die vom Objekt ausgehen, `core.listBacklinks` die, die auf es zeigen, nur eines Link-Typs, wenn `type` ihn nennt. Sortiert ist nach Link-Typ, dann Plugin, Typ und ID des anderen Objekts, seitenweise mit `nextCursor` wie `core.listUsers`; ein Cursor, der keine Stelle nennt, scheitert mit `core.invalid_cursor` (422). Ein Objekt, das nicht (mehr) angemeldet ist oder zu einem anderen Workspace gehört, scheitert mit `object_not_found` (404); die Shell zeigt es als „Objekt nicht verfügbar“ (siehe [Shell](#shell)).
- `core.link.edit` haben `owner` und `editor`, `core.link.read` alle drei Startrollen; ein `viewer` scheitert beim Verlinken mit `missing_right` (403). Ein Akteur ohne Mitgliedschaft erhält `workspace_not_found` (404), wie für einen Workspace, den es nicht gibt, und erfährt so auch keine Backlinks.
- Meldet ein Plugin ein Objekt ab, entfernt der Core in derselben Transaktion seine Links in beide Richtungen; wird die Mutation zurückgerollt, bleiben sie.
- Die Links eines Objekts liest der Core über den Primärschlüssel von `core.links`, der mit dem Ausgangsobjekt beginnt, seine Backlinks über den Index `links_to_type_idx` auf Zielobjekt und Link-Typ, beide schon in der Reihenfolge der Seite; die Tabelle der Links liest keine der drei Operationen ganz.
- Das zweite Referenz-Plugin `workbench/tasks` (Paket `@workbench/plugin-tasks`) führt Aufgaben: `workbench/tasks.createTask` (`title`, 1–200 Zeichen) legt eine an und meldet sie mit dem Typ `task` an, `workbench/tasks.removeTask` (`taskId`) entfernt sie samt ihren Links; beide brauchen das Recht `workbench/tasks.task.edit` (`owner`, `editor`). Es deklariert den Link-Typ `workbench/tasks.derived-from`, mit dem eine Aufgabe etwa auf die Notiz des Referenz-Plugins zeigt, aus der sie entstand. Es leistet dem Extension Point `workbench/reference.noteTemplates` die Vorlage `task-list` mit dem Titel `Open tasks` und bietet die Query `workbench/tasks.suggestNoteTitle` (`taskTitle`, 1–200 Zeichen; Recht `workbench/tasks.task.read`, alle Startrollen), die den Titel einer Notiz zu einer Aufgabe über den Service `NoteTitles` des Referenz-Plugins bildet, ohne aktives Referenz-Plugin `null`. Beides nutzt nur `@workbench/plugin-reference/contract` und setzt kein `requires` voraus (siehe [Services](#services) und [Extension Points](#extension-points)).
- Links eines Link-Typs, dessen Plugin die Instanz nicht mehr aktiviert, bleiben und werden weiter genannt; nur neue Links dieses Typs scheitern mit `core.undeclared_link_type`.

#### Settings

Ein Plugin deklariert Settings in `definePlugin({ settings })`, jedes mit `defineSetting()` aus `@workbench/sdk` (ADR-0036). Das Referenz-Plugin deklariert so die Reihenfolge seiner Notizen:

```ts
export const noteOrder = defineSetting({
	key: "noteOrder",
	schema: z.enum(["newestFirst", "oldestFirst"]),
	levels: ["instance", "workspace", "user"],
	default: "newestFirst",
});
```

- Der Core führt das Setting als `<plugin>.<key>`, hier `workbench/reference.noteOrder`. `key` ist ein Name in camelCase mit höchstens 64 Zeichen, `levels` nennt die erlaubten Ebenen, mindestens eine und jede einmal, aus `instance`, `workspace` und `user`. `schema` ist ein Standard Schema, das sich als JSON Schema beschreibt (zod 4 tut das), `default` ein JSON-Wert, den es annimmt. Sonst ist das Plugin ungültig (`invalid_manifest`), und `detail` nennt das Setting.
- Der effektive Wert ist der des Nutzers vor dem des Workspace vor dem der Instanz vor dem Default. Der Wert der Ebene Nutzer gilt für den Akteur in jedem Workspace. Ein Wert zählt nur auf einer Ebene, die das Setting erlaubt, und nur, solange das Schema ihn annimmt; nach einem Update des Plugins bleibt ein abgelehnter Wert gespeichert, zählt aber nicht.
- Ein gesperrtes Setting hat überall den Wert der Instanz, ohne ihn den Default. Werte von Workspace und Nutzer bleiben gespeichert, zählen aber erst nach dem Entsperren wieder; neue lehnt der Core mit `core.setting_locked` (409) ab.
- Der Core deklariert selbst das Setting `core.theme`, das [Theme](#theme) der Shell; es steht neben denen der Plugins und erreicht dieselben Operationen, auch wenn kein Plugin aktiv ist.
- Eine Operation des Plugins liest den effektiven Wert mit `await ctx.readSetting(noteOrder)` für den aufrufenden Akteur im Workspace des Aufrufs, als Wert, wie das Schema ihn liefert. So listet `workbench/reference.listNotes` die ältesten Notizen zuerst, wenn `workbench/reference.noteOrder` dort `oldestFirst` ist. Ein Plugin liest nur Settings, die es selbst deklariert; ein anderes wirft `UndeclaredSettingError`, und der Aufruf scheitert mit `internal_error`.

Die Operationen auf einem Workspace laufen unter `/api/workspaces/<workspace>/operations/<operation>`, die übrigen auf der Instanz:

| Operation                    | Art        | Wo        | Wer                                      | Eingabe            | Ausgabe                                              |
| ---------------------------- | ---------- | --------- | ---------------------------------------- | ------------------ | ---------------------------------------------------- |
| `core.listSettings`          | `query`    | Workspace | Recht `core.setting.read` (alle drei)    | `limit`, `cursor`  | `settings` (siehe unten), `nextCursor`               |
| `core.setWorkspaceSetting`   | `mutation` | Workspace | Recht `core.setting.configure` (`owner`) | `setting`, `value` | `setting`, `level`, `value`, `setAt`                 |
| `core.clearWorkspaceSetting` | `mutation` | Workspace | Recht `core.setting.configure` (`owner`) | `setting`          | `setting`, `level`                                   |
| `core.listPersonalSettings`  | `query`    | Instanz   | jeder Akteur, für sich                   | `limit`, `cursor`  | `settings`, ohne Werte eines Workspace, `nextCursor` |
| `core.setUserSetting`        | `mutation` | Instanz   | jeder Akteur, für sich                   | `setting`, `value` | `setting`, `level`, `value`, `setAt`                 |
| `core.clearUserSetting`      | `mutation` | Instanz   | jeder Akteur, für sich                   | `setting`          | `setting`, `level`                                   |
| `core.listInstanceSettings`  | `query`    | Instanz   | Instanz-Admin                            | `limit`, `cursor`  | `settings`, nur mit Werten der Instanz, `nextCursor` |
| `core.setInstanceSetting`    | `mutation` | Instanz   | Instanz-Admin                            | `setting`, `value` | `setting`, `level`, `value`, `setAt`                 |
| `core.clearInstanceSetting`  | `mutation` | Instanz   | Instanz-Admin                            | `setting`          | `setting`, `level`                                   |
| `core.lockSetting`           | `mutation` | Instanz   | Instanz-Admin                            | `setting`          | `setting`, `isLocked`                                |
| `core.unlockSetting`         | `mutation` | Instanz   | Instanz-Admin                            | `setting`          | `setting`, `isLocked`                                |

- `core.listSettings`, `core.listPersonalSettings` und `core.listInstanceSettings` liefern die Settings seitenweise, nach Name sortiert: höchstens `limit` (1 bis 100, ohne Angabe 100) ab dem `cursor` (ohne Angabe oder `null` ab dem ersten) und in `nextCursor` den Cursor der nächsten Seite, `null` nach der letzten. Ein Cursor, der keine Stelle unter den Settings nennt, scheitert mit `core.invalid_cursor` (422). Die Shell fragt Seite um Seite, bis `nextCursor` `null` ist.
- `core.listSettings` nennt jedes Setting der aktiven Plugins auf der Seite, mit `setting`, `plugin`, `key`, `schema` (JSON Schema des Werts), `levels`, `default`, `values` (je gezählter Wert `level` und `value`, von der Instanz zum Nutzer), `isLocked` und `effective` (`level` ist `instance`, `workspace`, `user` oder `default`, dazu `value`), für den aufrufenden Akteur im Workspace des Aufrufs.
- `core.listPersonalSettings` nennt ebenso jedes Setting, das die Ebene Workspace nicht erlaubt, mit den Werten der Instanz und des aufrufenden Akteurs: was für ihn in jedem Workspace gilt und auch ohne einen.
- Gesetzt wird der Wert, wie das Schema des Settings ihn liefert (etwa gekürzt), und so nennt ihn auch die Antwort.
- Ein Setting, das weder der Core noch ein aktives Plugin deklariert, scheitert mit `core.setting_not_found` (404), eine Ebene, die das Setting nicht erlaubt, mit `core.setting_level_not_allowed` (422), ein Wert, den das Schema ablehnt oder der als `jsonb`-Text, wie Postgres ihn schreibt (mit Leerzeichen nach `:` und `,`), mehr als 64 KiB (65536 Bytes) hat, mit `core.invalid_setting_value` (422). Löschen und Sperren gelingen auch, wenn es nichts zu löschen oder die Sperre schon gibt.
- Ein Akteur, der kein Instanz-Admin ist, erhält für Werte der Instanz und Sperren `not_instance_admin` (403), ein Mitglied ohne `core.setting.configure` für Werte des Workspace `missing_right` (403), ein Akteur ohne Mitgliedschaft `workspace_not_found` (404). Jede Mutation hinterlässt einen Audit-Eintrag, der in `setting` das Setting nennt, aber nicht den Wert; die Ebene ergibt sich aus der Operation (Migration `0054_name_settings_in_audit_entries.sql`).

#### Theme

Das Theme bestimmt die Farben der Shell und aller Views; mitgeliefert sind `light` (der Default) und `dark`, je ein Satz von Werten der shadcn-Tokens in `packages/ui/src/styles.css`, beide ohne Verstoß gegen die Kontrastregeln von WCAG 2.2 AA (geprüft mit axe-core). Gewählt wird es als Setting `core.theme` auf der Ebene Instanz (durch den Instanz-Admin, auch mit Sperre) oder Nutzer, im Dialog „Settings“ unter „Theme“, auch wenn die Shell keinen Workspace zeigt (ADR-0039). Die Shell fragt das effektive Theme mit `core.listPersonalSettings`, sobald der Nutzer angemeldet ist, auch ohne Workspace, und wieder, sobald der Dialog die Settings nach dem Speichern oder Löschen eines Werts neu listet; sie setzt es als `data-theme` an das Wurzelelement, ohne Neuladen. Views erben es, weil sie im selben Dokument laufen; ein Popout übernimmt es von der Shell, auch wenn es sich ändert, während das Fenster offen ist. Das zuletzt gezeigte Theme merkt sich der Browser im `localStorage` unter `workbench.theme`; ein Skript im Kopf der Seite (`/assets/theme-hint-<hash>.js`) setzt es vor dem ersten Zeichnen, bis die Instanz antwortet, damit nach dem Neuladen kein anderes Theme aufblitzt. Das Setting bleibt die Quelle; seine Antwort ersetzt den Hinweis. Die Anmeldung zeigt `light`: Nach dem Abmelden und wenn ohne Session die Anmeldung erscheint, löscht die Shell den Hinweis.

#### Commands und Tastenkürzel

Ein Command ist ein Eintrag der Command-Palette, den ein Plugin in seinem Client-Teil deklariert: Er ruft eine Operation auf dem gezeigten Workspace auf oder führt eine reine Client-Aktion aus (ADR-0037). Ein Command kann ein Default-Tastenkürzel haben; jeder Akteur überschreibt es für sich, und der Core speichert nur diese persönlichen Tastenkürzel, je Akteur und Command in `core.shortcuts`. Sie gelten für den Akteur in jedem Workspace und für keinen anderen.

| Operation            | Art        | Wo      | Wer                    | Eingabe                         | Ausgabe                                          |
| -------------------- | ---------- | ------- | ---------------------- | ------------------------------- | ------------------------------------------------ |
| `core.listShortcuts` | `query`    | Instanz | jeder Akteur, für sich | `{}`                            | `shortcuts`, je `command` und `shortcut`         |
| `core.setShortcut`   | `mutation` | Instanz | jeder Akteur, für sich | `command`, `shortcut` oder null | `command`, `shortcut`                            |
| `core.clearShortcut` | `mutation` | Instanz | jeder Akteur, für sich | `command`                       | `command`; danach gilt wieder das Default-Kürzel |

- `command` heißt `<plugin>.<id>`, höchstens 200 Zeichen; die Commands der Shell heißen `core.<id>`. Der Core kennt die Commands nicht, er prüft nur die Form des Namens.
- `shortcut` ist ein Tastenkürzel in seiner kanonischen Form: die gedrückten Modifier in der Reihenfolge `Ctrl`, `Alt`, `Shift`, `Meta`, dann die Taste, durch `+` verbunden, etwa `Alt+Shift+N`; ein Buchstabe groß, `+` als `Plus`, die Leertaste als `Space`, andere Tasten mit dem Namen des Browsers (`ArrowUp`, `F2`). Es hält `Ctrl`, `Alt` oder `Meta`, außer die Taste ist eine Funktionstaste. `null` heißt: Das Command hat für den Akteur kein Tastenkürzel, auch nicht das Default-Kürzel. Eine andere Form scheitert mit `invalid_input`.
- Ein Tastenkürzel, das der Akteur schon für ein anderes Command gewählt hat, scheitert mit `core.shortcut_taken` (409); ein anderer Akteur darf dasselbe wählen. `Ctrl+K` öffnet die Command-Palette und scheitert mit `core.shortcut_reserved` (422). Mehr als 500 Commands mit eigenem Tastenkürzel je Akteur scheitern mit `core.too_many_shortcuts` (422); `core.listShortcuts` nennt sie alle, nach Command sortiert.
- Jede Änderung hinterlässt einen Audit-Eintrag mit Operation und Akteur, ohne das Kürzel.

Ein Plugin deklariert Commands im Katalog seines Client-Teils mit `defineClientCatalog({ commands })` aus `@workbench/sdk/client`, jedes mit `id` in camelCase, einem Text seiner `messages` als `title`, optional einem Default-Tastenkürzel in `shortcut`, gemacht mit `shortcut("Alt+Shift+N")` aus `@workbench/sdk/client`, das einen Text ohne kanonische Form mit `InvalidShortcutError` ablehnt, und als `kind` entweder `operation` mit dem Namen einer eigenen Operation auf dem Workspace in `operation` oder `client`. Den Code gibt `defineClientPlugin(catalog, { commands })`: für ein Command `operation` eine Funktion `input`, die aus den Texten der Sprache des Nutzers die Eingabe macht, für ein Command `client` eine Funktion `run`, die über `openView(id)` eine View des Plugins zeigt. Ein Command mit einer `id` oder `operation`, die nicht camelCase ist, oder einem Tastenkürzel, das nicht kanonisch ist, lässt `bun run build` mit `client build failed` scheitern. Das Referenz-Plugin deklariert „Notiz anlegen“ (`workbench/reference.createNote`, ruft `workbench/reference.createNote` mit dem Titel „Notiz ohne Titel“ auf, Default `Alt+Shift+N`) und „Zusammenfassung der Referenz zeigen“ (`workbench/reference.showSummary`, eine Client-Aktion, die die View `workbench/reference.summary` zeigt oder wieder öffnet).

- Die Command-Palette öffnet `Ctrl+K` oder „Commands“ unter dem Layout. Sie zeigt die Commands nach Titel sortiert, je mit Tastenkürzel, und filtert nach jedem getippten Wort im Titel; die Pfeiltasten wählen, Enter oder ein Klick führt aus, Escape schließt. Ein Command, der eine Operation aufruft, erscheint nur, wenn `GET /api/workspaces/{workspace}/operations` sie nennt, und wirkt nur dann per Tastenkürzel; ohne Workspace erscheinen nur Client-Aktionen. Die Shell meldet in einer Statuszeile „<Command>: erledigt.“ oder „<Command> ist gescheitert.“
- Der Dialog „Tastenkürzel“ (auch das Command „Tastenkürzel ändern“) nennt je Command sein Tastenkürzel, ein persönliches mit „dein eigenes“. „Tastenkürzel von … ändern“ nimmt die nächste Tastenkombination auf, solange die Schaltfläche den Fokus hat; Escape bricht ab, Tab beendet die Aufnahme. Eine Kombination ohne `Ctrl`, `Alt` oder `Meta`, eine, die schon ein anderer Command hat, und `Ctrl+K` nimmt er nicht an und sagt warum. „Entfernen“ setzt keins, „Default-Kürzel verwenden“ ruft `core.clearShortcut` auf. Bis die Shell die persönlichen Tastenkürzel des Nutzers mit `core.listShortcuts` geladen hat, löst kein Tastenkürzel einen Command aus, auch kein Default-Kürzel, denn ein persönliches kann es ersetzen; nur `Ctrl+K` öffnet die Palette. So lange sagt der Dialog „Deine Tastenkürzel werden geladen…“ und ist `aria-busy`, statt Kürzel zu nennen. Scheitert das Laden, bleibt es dabei bis zum Neuladen der Seite: Statuszeile und Dialog sagen „Deine Tastenkürzel konnten nicht geladen werden. Bis du die Seite neu lädst, führt kein Tastenkürzel einen Command aus.“ Solange ein Dialog offen ist, löst kein Tastenkürzel einen Command aus; steht der Fokus in einem Textfeld, einem Textbereich oder einem editierbaren Bereich, auch nicht, nur `Ctrl+K` öffnet dort die Palette. Scheitert ein Command, die Liste der aufrufbaren Operationen, das Laden oder Ändern der Kürzel aus einem anderen Grund als einer Antwort außerhalb von 2xx (etwa einer Antwort falscher Form), meldet die Shell den Fehler zusätzlich an `reportError` des Browsers.

#### Overrides

Ein Override ersetzt eine View oder einen Command eines Plugins durch die View oder den Command eines anderen Plugins, erst nachdem der Instanz-Admin es freigegeben hat (ADR-0048). Ein Plugin deklariert es in seiner Plugin-Definition mit `definePlugin({ overrides })`, jedes mit `defineOverride({ kind, target, replacement })` aus `@workbench/sdk`: `kind` ist `view` oder `command`, `target` der Name der ersetzten View oder des ersetzten Commands eines anderen Plugins, `<plugin>.<id>`, und `replacement` die `id` der eigenen View oder des eigenen Commands im Client-Teil, beide `id` in camelCase. Ein Override einer anderen Form, eines Ziels des Plugins selbst oder des Cores, ein zweites Override desselben Ziels und mehr als 50 Overrides je Plugin lassen das Plugin mit `invalid_manifest` nicht laden. Der Core speichert jede Freigabe in `core.override_approvals` (Migration `0061_create_override_approvals.sql`).

| Operation              | Art        | Wo      | Wer           | Eingabe                    | Ausgabe                                                                 |
| ---------------------- | ---------- | ------- | ------------- | -------------------------- | ----------------------------------------------------------------------- |
| `core.listOverrides`   | `query`    | Instanz | jeder Akteur  | `{}`                       | `overrides`, je `plugin`, `kind`, `target`, `replacement`, `isApproved` |
| `core.approveOverride` | `mutation` | Instanz | Instanz-Admin | `plugin`, `kind`, `target` | `plugin`, `kind`, `target`, `isApproved`                                |
| `core.revokeOverride`  | `mutation` | Instanz | Instanz-Admin | `plugin`, `kind`, `target` | `plugin`, `kind`, `target`, `isApproved`                                |

- `core.listOverrides` nennt jedes Override, das ein aktives Plugin deklariert, nach `kind`, `target` und `plugin` sortiert, ohne Seiten; aktiv ist eines mit `isApproved: true`.
- Ein Override, das kein aktives Plugin deklariert, scheitert in `core.approveOverride` mit `core.override_not_found` (404). Je Ziel gibt der Instanz-Admin höchstens ein Override frei; das eines zweiten Plugins scheitert mit `core.override_taken` (409), das das Plugin nennt, dessen Override er erst abschalten muss. `core.revokeOverride` gelingt auch für ein Override, das kein aktives Plugin mehr deklariert, und für eines, das nicht freigegeben ist.
- Ein Akteur, der kein Instanz-Admin ist, erhält für `core.approveOverride` und `core.revokeOverride` `not_instance_admin` (403). Jede Freigabe und Abschaltung hinterlässt einen Audit-Eintrag, der in `override` Plugin, Art und Ziel nennt.
- Die Shell fragt `core.listOverrides` nach der Anmeldung und setzt die freigegebenen um: Eine ersetzte View behält Namen und erlaubte Regionen und zeigt Titel und Komponente der ersetzenden; ein ersetzter Command behält Namen und Default-Tastenkürzel und übernimmt Titel und Aktion des ersetzenden. Gespeicherte Layouts, `openView` und persönliche Tastenkürzel erreichen so die Ersetzung. Fehlt die ersetzende View oder der ersetzende Command im Client-Teil, bleibt alles, wie es ist. Eine Freigabe oder Abschaltung wirkt mit dem nächsten Laden der Shell.

#### Dev-Panel

Das Dev-Panel zeigt die Registrierungen der aktiven Plugins nach Plugin gruppiert, damit Plugin-Autoren prüfen, wie ihr Plugin sich einfügt (ADR-0049). Die Shell öffnet es mit „Dev-Panel“ unter dem Layout und fragt dabei jedes Mal `core.listPluginRegistrations` und `core.listOverrides`; Views und Commands nimmt sie aus den Katalogen der Client-Teile, so wie sie sie zeigt.

| Operation                      | Art     | Wo      | Wer          | Eingabe | Ausgabe                                                                                                                                                                 |
| ------------------------------ | ------- | ------- | ------------ | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core.listPluginRegistrations` | `query` | Instanz | jeder Akteur | `{}`    | `plugins`, je `plugin`, `operations` (`name`, `kind`), `extensionPoints` (`name`, `contributions` je `plugin`), `events` (`name`, `version`), `subscriptions` (`event`) |

- `core.listPluginRegistrations` nennt jedes aktive Plugin, nach Plugin-ID sortiert, ohne Seiten, auch eines ohne Registrierungen. Die Beiträge eines Extension Point stehen nach Plugin-ID des beitragenden Plugins und dann nach ihrer Reihenfolge in `contributions`; nur angenommene, ein abgelehnter oder entfallener steht im Log (`contribution rejected`, `contribution dropped`).
- Die Operation nennt Registrierungen nur beim Namen: keine Schemas, keine Werte von Beiträgen oder Settings, keine Secrets. Den Wert eines Beitrags liest allein das deklarierende Plugin (ADR-0045).
- Das Panel zeigt je Plugin Views und Commands mit Namen und Titel, Operationen mit Art, Extension Points mit den Plugins ihrer Beiträge, Events mit Version, Event-Abos und die Overrides, die das Plugin deklariert, freigegeben oder nicht.

#### Secrets

Ein Secret ist ein vertraulicher Wert unter einem Namen, etwa ein Forge-Token, in genau einem Secret-Scope: Instanz, Workspace, Nutzer oder Service-Account (ADR-0046). Der Core speichert ihn in `core.secrets` (Migration `0060_create_secrets.sql`), mit AES-256-GCM unter dem Schlüssel aus `SECRETS_KEY` verschlüsselt (siehe [Umgebungsvariablen](#umgebungsvariablen)), und gibt den Wert über keine Operation, kein Event und kein Log heraus; nur eine Operation eines Plugins mit der Capability `secrets` liest ihn (siehe [Secrets im Plugin](#secrets-im-plugin)). Persönliche Secrets hinterlegt jeder Akteur für sich: ein Nutzer im Scope `user`, ein Service-Account über sein API-Token im Scope `service_account`.

| Operation                   | Art        | Wo      | Wer                    | Eingabe         | Ausgabe                                                     |
| --------------------------- | ---------- | ------- | ---------------------- | --------------- | ----------------------------------------------------------- |
| `core.listPersonalSecrets`  | `query`    | Instanz | jeder Akteur, für sich | `{}`            | `secrets`, je `name`, `scope`, `createdAt`, `updatedAt`     |
| `core.setPersonalSecret`    | `mutation` | Instanz | jeder Akteur, für sich | `name`, `value` | `name`, `scope`, `updatedAt`                                |
| `core.removePersonalSecret` | `mutation` | Instanz | jeder Akteur, für sich | `name`          | `name`; auch, wenn der Akteur kein Secret dieses Namens hat |

- `name` besteht aus Kleinbuchstaben und Ziffern, durch einzelne `.`, `-` oder `_` getrennt, beginnt mit einem Buchstaben und hat höchstens 100 Zeichen, etwa `forge.token`; `value` ist Unicode-Text ohne einzelne Surrogate mit 1 bis 16384 Zeichen. Eine andere Eingabe scheitert mit `invalid_input`, ohne den Wert zu nennen.
- `core.setPersonalSecret` ersetzt den Wert unter einem Namen, den der Akteur schon hat; `createdAt` bleibt, `updatedAt` ist der Zeitpunkt der Änderung. Mehr als 100 persönliche Secrets je Akteur scheitern mit `core.too_many_secrets` (422); `core.listPersonalSecrets` nennt sie alle, nach Name sortiert. Die Operation nimmt keinen Idempotency-Key an: Ein mitgesandter bleibt ohne Wirkung, damit kein Hash der Eingabe gespeichert wird; ein zweiter Aufruf mit demselben Wert ändert nur `updatedAt`.
- Jede Änderung hinterlässt einen Audit-Eintrag mit Operation und Akteur, ohne Namen und Wert.
- Name, Scope und Zeitpunkte liegen im Klartext in der Datenbank, der Wert nur als Nonce und Chiffretext. Ein Wert entschlüsselt nur an seiner Stelle; wer den Schlüssel wechselt oder verliert, kann keinen gespeicherten Wert mehr lesen.
- Operationen für Secrets der Instanz und der Workspaces gibt es noch nicht.

#### Einladungen

Der Instanz-Admin holt einen neuen Nutzer per Einladung in die Instanz: ein einmaliges, befristetes Token mit festgelegtem Workspace und festgelegter Rolle, das er dem Menschen selbst übergibt, denn der Core verschickt keine Mails (ADR-0027). Diese Operationen des Cores laufen auf der Instanz:

| Operation               | Art        | Wer           | Eingabe                                            | Ausgabe                                                                                                         |
| ----------------------- | ---------- | ------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `core.createInvitation` | `mutation` | Instanz-Admin | `workspace` (UUID), `role`, `validDays` (1 bis 30) | `id`, `token` (der Klartext, nur in dieser Antwort), `workspace`, `role`, `expiresAt`                           |
| `core.listInvitations`  | `query`    | Instanz-Admin | `limit` (1 bis 100), `cursor`                      | `invitations` (je `id`, `workspace`, `role`, `createdAt`, `expiresAt`, `redeemedAt`, `revokedAt`), `nextCursor` |
| `core.revokeInvitation` | `mutation` | Instanz-Admin | `id`                                               | `id`, `workspace`, `role`, `revokedAt`                                                                          |

- `core.createInvitation` scheitert für einen Workspace, den es nicht gibt, mit `core.workspace_not_found`, für eine Rolle, die es nicht gibt, mit `core.unknown_role` (beide 404). Die Einladung gilt `validDays` mal 24 Stunden ab ihrer Anlage, bis `expiresAt` ausschließlich, nach der Uhr der Instanz. `core.invitations` speichert nur den SHA-256-Hash des Tokens (`wbi_…`), nie das Token selbst. Die Operation beachtet keinen [Idempotency-Key](#idempotency-keys), weil die festgehaltene Antwort das Token im Klartext enthielte.
- `core.listInvitations` nennt jede gespeicherte Einladung, auch eingelöste, widerrufene und abgelaufene, außer denen in Workspaces im Papierkorb, die neuesten zuerst, nach `createdAt` und bei gleicher Zeit nach `id`; `redeemedAt` und `revokedAt` sind `null`, solange die Einladung nicht eingelöst oder widerrufen ist, abgelaufen ist sie ab `expiresAt`. Sie nennt nie das Token oder seinen Hash. `nextCursor` ist `null`, wenn nichts mehr folgt; ein ungültiger Cursor scheitert mit `core.invalid_cursor` (422).
- Eine Einladung, deren `redeemedAt`, `revokedAt` oder `expiresAt` mehr als 30 Tage zurückliegt, löscht der Cron-Job des Cores `core.removeRedeemedRevokedAndExpiredInvitations`, der stündlich (`0 * * * *`) läuft und je Lauf höchstens 1000 Einladungen löscht; danach nennt `core.listInvitations` sie nicht mehr. Die Audit-Einträge von Anlegen, Widerruf und Einlösung bleiben stehen. Die Frist ist fest und rechnet mit der Uhr der Instanz.
- `core.revokeInvitation` widerruft eine Einladung, die noch nicht eingelöst ist; danach lehnt die Einlösung sie ab. Eine eingelöste scheitert mit `core.invitation_redeemed` (422), eine, die es nicht gibt oder deren Workspace im Papierkorb liegt, mit `core.invitation_not_found` (404). Ein zweiter Widerruf gelingt und nennt den Zeitpunkt des ersten.
- Ein Akteur, der kein Instanz-Admin ist, erhält von allen dreien `not_instance_admin` (403), auch als Owner des Workspace; ein Token mit `workspaces` erhält `instance_outside_token_scope` (403).
- Anlegen und Widerruf hinterlassen einen Audit-Eintrag mit dem Workspace und der Rolle der Einladung in `workspace` und `role`, sodass auch der Owner des Workspace sie in `core.listAuditEntries` sieht; das Token nennt kein Eintrag.

Wie der Mensch die Einladung einlöst, steht unter [Über eine Einladung beitreten](#über-eine-einladung-beitreten).

#### Service-Accounts verwalten

Ein Service-Account ist ein Akteur ohne Login, etwa ein Agent: Er handelt nur über API-Tokens und hat weder Passwort noch Session. Der Instanz-Admin verwaltet Service-Accounts über diese Operationen des Cores auf der Instanz:

| Operation                           | Art        | Wer           | Eingabe                                                                       | Ausgabe                                                                                                        |
| ----------------------------------- | ---------- | ------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `core.createServiceAccount`         | `mutation` | Instanz-Admin | `name` (1 bis 200 Zeichen)                                                    | `id`, `name`, `plugin`, `createdAt`, `deactivatedAt`                                                           |
| `core.renameServiceAccount`         | `mutation` | Instanz-Admin | `serviceAccount` (UUID), `name` (1 bis 200 Zeichen)                           | `id`, `name`, `plugin`, `createdAt`, `deactivatedAt`                                                           |
| `core.deactivateServiceAccount`     | `mutation` | Instanz-Admin | `serviceAccount` (UUID)                                                       | `id`, `name`, `plugin`, `createdAt`, `deactivatedAt`                                                           |
| `core.listServiceAccounts`          | `query`    | Instanz-Admin | `limit` (1 bis 100), `cursor`                                                 | `serviceAccounts` (je `id`, `name`, `plugin`, `createdAt`, `deactivatedAt`), `nextCursor`                      |
| `core.createServiceAccountApiToken` | `mutation` | Instanz-Admin | `serviceAccount` (UUID), `validDays` (1 bis 3650), `operations`, `workspaces` | `id`, `serviceAccount`, `token` (der Klartext, nur in dieser Antwort), `expiresAt`, `operations`, `workspaces` |
| `core.listServiceAccountApiTokens`  | `query`    | Instanz-Admin | `serviceAccount` (UUID), `limit` (1 bis 100), `cursor`                        | `apiTokens` (je `id`, `createdAt`, `expiresAt`, `revokedAt`, `operations`, `workspaces`), `nextCursor`         |
| `core.revokeServiceAccountApiToken` | `mutation` | Instanz-Admin | `serviceAccount` (UUID), `id` (UUID)                                          | `serviceAccount`, `id`, `revokedAt`                                                                            |

- `core.createServiceAccount` legt einen Service-Account ohne Mitgliedschaft und ohne API-Token an. Leerraum am Anfang und Ende von `name` entfällt; der Name beschreibt den Service-Account nur und muss nicht eindeutig sein, eindeutig ist die `id`. Eine Mitgliedschaft gibt ihm der Instanz-Admin mit `core.grantMembership` und `"actor":{"kind":"service_account","id":"…"}`.
- `core.renameServiceAccount` gibt einem Service-Account einen neuen Namen, auch einem deaktivierten und einem Instanz-Admin; sonst ändert sich nichts, auch nicht seine `id`, seine Tokens und Mitgliedschaften. Einen Service-Account, den es nicht gibt, lehnt sie mit `core.service_account_not_found` (404) ab.
- `core.deactivateServiceAccount` legt einen Service-Account still: Ab dem Festschreiben scheitert jeder Aufruf mit einem seiner Tokens mit 401 (`unauthenticated`, im Log `deactivated_service_account`), `core.createServiceAccountApiToken` und `core.createApiToken` legen ihm kein Token mehr an und `core.grantMembership` gibt ihm keine Mitgliedschaft mehr (`core.service_account_deactivated`, 422). Er bleibt in `core.listServiceAccounts`, mit dem Zeitpunkt in `deactivatedAt`, in derselben Transaktion widerruft sie jedes seiner Tokens, das weder widerrufen noch abgelaufen ist, zum Zeitpunkt der Deaktivierung, sodass `core.listServiceAccountApiTokens` sie mit diesem `revokedAt` nennt, bis der Löschjob sie 30 Tage danach entfernt; ein früherer Widerruf und ein Ablauf bleiben, wie sie sind; seine Mitgliedschaften bleiben stehen, und das Audit nennt weiter, was er getan hat; gelöscht wird nichts. Eine Deaktivierung ist endgültig: Es gibt keine Operation, die sie aufhebt, ein Agent bekommt stattdessen einen neuen Service-Account. Eine zweite Deaktivierung gelingt und nennt den Zeitpunkt der ersten. Einen Service-Account, der Instanz-Admin ist, lehnt die Operation mit `core.instance_admin_service_account` (422) und einem Audit-Eintrag `denied` ab, auch den des Aufrufs: Sonst sperrte ein auf diese Operation beschränktes Token jeden Instanz-Admin aus. Der Betreiber nimmt ihn zuerst aus `INSTANCE_ADMIN_SERVICE_ACCOUNTS`.
- `core.createServiceAccountApiToken` legt ein API-Token an, das dem genannten Service-Account gehört, nicht dem Instanz-Admin: Wer es nutzt, handelt als dieser Service-Account, mit dessen Mitgliedschaften. `validDays`, `operations` und `workspaces` gelten wie bei `core.createApiToken` (siehe [API-Tokens verwalten](#api-tokens-verwalten)), auch `core.unknown_scope_operation` (422). Das Token hängt nicht am Token des Aufrufs und überdauert dessen Ablauf und Widerruf. Hat das Token des Aufrufs aber selbst `operations`, müssen die Operationen des neuen in seinen liegen, und das neue läuft nicht später ab als es; sonst scheitert die Operation mit `core.token_scope_exceeded` (422) und hinterlässt einen Audit-Eintrag `denied` mit `reason` `token_scope_exceeded`. Eine Session und ein Token ohne `operations` begrenzen weder Scope noch Ablauf. Einen Service-Account, den es nicht gibt, lehnt sie mit `core.service_account_not_found` (404) ab, einen deaktivierten mit `core.service_account_deactivated` (422), einen Service-Account, der Instanz-Admin ist, mit `core.instance_admin_service_account` (422), auch den des Aufrufs: Seine eigenen Tokens legt ein Instanz-Admin mit `core.createApiToken` an, wo Scope und Ablauf des aufrufenden Tokens das neue begrenzen, sein erstes mit [`create-service-account`](#service-account-und-api-token-anlegen). Diese Ablehnung hinterlässt wie ein verweigerter Zugriff einen Audit-Eintrag `denied` mit `reason` `instance_admin_service_account`, höchstens einen je Minute.
- `core.listServiceAccounts` nennt jeden Service-Account der Instanz, auch die mit `create-service-account` angelegten, die Instanz-Admins, die deaktivierten (`deactivatedAt` nennt den Zeitpunkt, sonst `null`) und die [Plugin-Service-Accounts](#plugin-service-accounts) (`plugin` nennt das Plugin, sonst `null`), die neuesten zuerst, nach `createdAt` und bei gleicher Zeit nach `id`; ihre Tokens nennt sie nicht. `nextCursor` ist `null`, wenn nichts mehr folgt; ein ungültiger Cursor scheitert mit `core.invalid_cursor` (422).
- `core.api_tokens` speichert nur den SHA-256-Hash. Die Operation beachtet keinen [Idempotency-Key](#idempotency-keys), weil die festgehaltene Antwort das Token im Klartext enthielte; jeder Aufruf legt ein neues Token an.
- `core.listServiceAccountApiTokens` nennt die Tokens des genannten Service-Accounts wie `core.listApiTokens` die eigenen, die neuesten zuerst, auch widerrufene und abgelaufene, bis der Löschjob sie entfernt, nie den Klartext. Sie nennt auch die Tokens eines Service-Accounts, der Instanz-Admin ist. Einen Service-Account, den es nicht gibt, lehnt sie mit `core.service_account_not_found` (404) ab.
- `core.revokeServiceAccountApiToken` widerruft ein Token des genannten Service-Accounts und jedes Token, das mit ihm oder einem davon angelegt wurde, wie `core.revokeApiToken`: Der nächste Aufruf mit einem von ihnen scheitert mit 401. Ein zweiter Widerruf gelingt und nennt den Zeitpunkt des ersten. Ein Token, das es nicht gibt oder das einem anderen Service-Account gehört, scheitert mit `core.api_token_not_found` (404), ein Service-Account, den es nicht gibt, mit `core.service_account_not_found` (404). Ein Token eines Service-Accounts, der Instanz-Admin ist, lehnt sie mit `core.instance_admin_service_account` (422) und einem Audit-Eintrag `denied` ab: Sonst sperrte ein auf diese Operation beschränktes Token einen Instanz-Admin aus. Ein Instanz-Admin widerruft seine Tokens selbst mit `core.revokeApiToken`; kann er das nicht mehr, nimmt der Betreiber ihn aus `INSTANCE_ADMIN_SERVICE_ACCOUNTS`, danach lässt sich sein Token wie jedes andere widerrufen.
- Weitere Tokens legt der Service-Account selbst mit `core.createApiToken` an, und er sieht und widerruft seine Tokens mit `core.listApiTokens` und `core.revokeApiToken`. Löschen lässt sich ein Service-Account nicht.
- Ein Service-Account kann sich nicht anmelden: Die [Anmeldung](#anmelden-mit-lokalem-passwort) sucht nur unter den Nutzern, deshalb scheitert sie mit dem Namen eines Service-Accounts wie mit jedem unbekannten Namen (401, im Audit `login_failed` mit `unknown_user`), und ein API-Token ist kein Session-Cookie. Eine Session, eine OIDC-Identität und eine Einladung gehören immer einem Nutzer.
- Ein Akteur, der kein Instanz-Admin ist, erhält `not_instance_admin` (403), und der Aufruf hinterlässt einen Audit-Eintrag `denied`.
- Einen Plugin-Service-Account lehnen `core.createServiceAccountApiToken` und `core.deactivateServiceAccount` mit `core.plugin_service_account` (422) ab: Er handelt nur in den Jobs und Event-Handlern seines Plugins, nie über ein Token, und bleibt aktiv, solange es sein Plugin gibt. Der Instanz-Admin vergibt und entzieht seine Mitgliedschaften mit `core.grantMembership` und `core.revokeMembership` und kann ihn umbenennen.

#### Nutzer verwalten

Ein Nutzer ist ein Mensch mit Login. Der Instanz-Admin findet ihn, legt ihn still und löscht ihn endgültig über diese Operationen des Cores auf der Instanz:

| Operation             | Art        | Wer           | Eingabe                       | Ausgabe                                                               |
| --------------------- | ---------- | ------------- | ----------------------------- | --------------------------------------------------------------------- |
| `core.listUsers`      | `query`    | Instanz-Admin | `limit` (1 bis 100), `cursor` | `users` (je `id`, `name`, `createdAt`, `deactivatedAt`), `nextCursor` |
| `core.deactivateUser` | `mutation` | Instanz-Admin | `user` (UUID)                 | `id`, `name`, `createdAt`, `deactivatedAt`                            |
| `core.deleteUser`     | `mutation` | Instanz-Admin | `user` (UUID)                 | `deletedAt`                                                           |

- `core.listUsers` nennt jeden Nutzer der Instanz mit der `id`, die `core.deactivateUser` und `core.deleteUser` erwarten, auch die Instanz-Admins und die deaktivierten (`deactivatedAt` nennt den Zeitpunkt, sonst `null`), die neuesten zuerst, nach `createdAt` und bei gleicher Zeit nach `id`; einen gelöschten Nutzer nennt sie nicht mehr. Sie blättert über einen Index auf `created_at` und `id` (Migration `0050_index_users_by_creation.sql`). `nextCursor` ist `null`, wenn nichts mehr folgt; ein ungültiger Cursor scheitert mit `core.invalid_cursor` (422).

- `core.deactivateUser` legt einen Nutzer still (Migration `0046_deactivate_users.sql`): Ab dem Festschreiben scheitert jeder Aufruf mit einer seiner Sessions mit 401 (`unauthenticated`, im Log `deactivated_user`), auch mit einer, die eine gleichzeitige Anmeldung eben noch geöffnet hat; die Anmeldung mit lokalem Passwort scheitert auch mit dem richtigen Passwort wie mit einem falschen (401 `invalid_credentials`, im Log und Audit `login_failed` mit `deactivated_user`), die über den OIDC-Provider mit 403 `user_deactivated`. Ein Job, den er ausgelöst hat, landet vor seinem nächsten Versuch mit `access_denied` und `code` `deactivated_user` im Dead-Letter (siehe [Ausführen](#ausführen)). API-Tokens hat ein Nutzer nicht (siehe [API-Tokens verwalten](#api-tokens-verwalten)). `core.grantMembership` gibt ihm keine Mitgliedschaft mehr (`core.user_deactivated`, 422). Seine Mitgliedschaften und seine Audit-Einträge bleiben stehen. In derselben Transaktion publiziert sie [`core.UserDeactivated`](#events) in jedem Workspace, in dem er Mitglied ist. Eine zweite Deaktivierung gelingt und nennt den Zeitpunkt der ersten; es gibt keine Operation, die sie aufhebt.
- Einen Nutzer, den es nicht gibt, lehnt sie mit `core.user_not_found` (404) ab, einen Nutzer, der Instanz-Admin ist, mit `core.instance_admin_user` (422) und einem Audit-Eintrag `denied` mit `reason` `instance_admin_user` und dem Nutzer in `member` (Migration `0048_audit_refusals_of_users.sql`, die auch `deactivated_user` als Grund zulässt), auch den Nutzer des Aufrufs: Der Betreiber nimmt ihn zuerst aus `INSTANCE_ADMIN_USERS`.
- `core.deleteUser` löscht einen deaktivierten Nutzer endgültig, etwa auf Verlangen nach DSGVO, in einer Transaktion: Jeder Audit-Eintrag, der ihn als `actor` oder `member` nennt, nennt danach statt seiner ID ein Pseudonym, eine neue UUID; die Einträge bleiben, und alle Einträge des Nutzers nennen dasselbe Pseudonym, aber nichts führt vom Pseudonym zum Nutzer zurück. Die Antwort nennt das Pseudonym deshalb nicht: Unter einem Idempotency-Key stünde sie 24 Stunden neben dem Hash der Eingabe, und dieser Hash führt von jeder bekannten ID zurück. Seine Einträge findet sie über zwei Indizes auf `core.audit_entries` (Migration `0049_index_audit_entries_by_user.sql`); die Migration sperrt Schreibzugriffe auf das Audit, solange sie die Indizes baut. Ist das Audit so groß, dass das länger als 60 s dauert, legt der Betreiber sie vor dem Update selbst an, ohne Sperre, mit `CREATE INDEX CONCURRENTLY audit_entries_user_actor_id_idx ON core.audit_entries (actor_id) WHERE actor_kind = 'user'` und `CREATE INDEX CONCURRENTLY audit_entries_user_member_id_idx ON core.audit_entries (member_id) WHERE member_kind = 'user'`; die Migration lässt vorhandene stehen. Seine Zeile in `core.users` mit Name und Passwort-Hash, seine Sessions, Mitgliedschaften, Layouts, Werte von Settings auf der Ebene Nutzer, persönliche Tastenkürzel, persönliche Secrets, OIDC-Identitäten, Idempotency-Keys und die Zähler gescheiterter Anmeldungen in `core.login_failure_audits` sind gelöscht; eine Einladung, die er eingelöst hat, nennt keinen Nutzer mehr. Seine Inhalte bleiben: Was er in Plugins angelegt hat, gehört weiter seiner bisherigen ID, die der Core nicht kennt und die kein Login mehr erreicht. Der Name ist danach frei, und eine Anmeldung mit ihm scheitert wie mit jedem unbekannten (`unknown_user`). Ein Job, den er ausgelöst hat, landet wie nach der Deaktivierung mit `access_denied` und `code` `deactivated_user` im Dead-Letter. Einen Nutzer, der nicht deaktiviert ist, lehnt sie mit `core.user_not_deactivated` (422) ab, damit `core.UserDeactivated` jedes Plugin vor der Löschung erreicht hat, einen, den es nicht gibt, mit `core.user_not_found` (404); ein zweiter Aufruf findet ihn nicht mehr. Einen Nutzer, den `INSTANCE_ADMIN_USERS` nennt, lehnt sie wie die Deaktivierung mit `core.instance_admin_user` (422) und einem Audit-Eintrag `denied` ab, auch wenn er deaktiviert ist.
- Nicht pseudonymisiert werden Kopien mit eigener Frist: die Payload von `core.UserDeactivated` in `core.events` (bis zu ihrer Löschung, siehe [Events](#events)), ein Job, den er ausgelöst hat, in `core.jobs` (bis der Löschjob ihn entfernt) sowie unter einem Idempotency-Key des Instanz-Admins die Eingabe von `core.deleteUser` und `core.deactivateUser` als Hash und die Antwort von `core.deactivateUser` mit ID und Name (24 Stunden).
- Ein Akteur, der kein Instanz-Admin ist, erhält `not_instance_admin` (403), und der Aufruf hinterlässt einen Audit-Eintrag `denied`. Der Eintrag einer gelungenen Deaktivierung nennt den Nutzer in `member`, der einer Löschung keinen `member`: Er stünde mit Akteur und Zeitpunkt des Idempotency-Keys der Löschung im Audit und verbände so das Pseudonym mit dem Hash der Eingabe.

#### Plugin-Service-Accounts

Jedes Plugin hat einen eigenen Service-Account, den Plugin-Service-Account (ADR-0030). Der Start legt ihn für jedes aktive Plugin an, das noch keinen hat, mit der Plugin-ID als `name` und in `plugin`; einen bestehenden lässt er stehen, auch umbenannt, und ein Plugin, das nicht mehr aktiv ist, behält seinen. Unter ihm laufen die Cron-Jobs und Event-Handler des Plugins, die keinen auslösenden Akteur haben (siehe [Operationen aus Jobs und Event-Handlern](#operationen-aus-jobs-und-event-handlern)). Er hat keine Mitgliedschaft, bis der Instanz-Admin ihm eine gibt: Ohne Mitgliedschaft in einem Workspace ändert sein Plugin dort über Operationen nichts, mit ihr darf es, was seine Rolle erlaubt. Seine ID nennt `core.listServiceAccounts` mit `plugin`:

```sh
curl -s -X POST "http://127.0.0.1:3000/api/workspaces/$WORKSPACE/operations/core.grantMembership" -H "Authorization: Bearer $ADMIN" -d '{"actor":{"kind":"service_account","id":"<ID aus core.listServiceAccounts>"},"role":"editor"}'
```

Die Audit-Einträge der Mutationen haben `workspace` `null` und nennen in `member` den Service-Account (`"kind":"service_account"`), mit `role` `null`; die von `core.createServiceAccountApiToken` und `core.revokeServiceAccountApiToken` nennen dazu in `subjectApiTokenId` das angelegte oder widerrufene Token, der des Anlegens auch dessen Ablauf und Scope in `subjectApiTokenLimits`. Was der Service-Account danach selbst tut, steht im Audit mit `actor` `"kind":"service_account"`, was ein Nutzer tut, mit `"kind":"user"` (siehe [Audit](#audit)).

#### API-Tokens verwalten

Ein API-Token gehört genau einem Akteur und handelt nur in dessen Namen; sein Scope schränkt die Rechte des Akteurs ein, erweitert sie nie (ADR-0023). Jeder Akteur verwaltet seine eigenen Tokens über diese Operationen des Cores auf der Instanz:

| Operation             | Art        | Wer          | Eingabe                                              | Ausgabe                                                                                                |
| --------------------- | ---------- | ------------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `core.createApiToken` | `mutation` | jeder Akteur | `validDays` (1 bis 3650), `operations`, `workspaces` | `id`, `token` (der Klartext, nur in dieser Antwort), `expiresAt`, `operations`, `workspaces`           |
| `core.listApiTokens`  | `query`    | jeder Akteur | `limit` (1 bis 100), `cursor`                        | `apiTokens` (je `id`, `createdAt`, `expiresAt`, `revokedAt`, `operations`, `workspaces`), `nextCursor` |
| `core.revokeApiToken` | `mutation` | jeder Akteur | `id`                                                 | `id`, `revokedAt`                                                                                      |

- `operations` nennt die Namen der Operationen, die das Token aufrufen darf, `workspaces` die UUIDs der Workspaces, auf denen es handeln darf, je 1 bis 100 ohne Wiederholung, sortiert ausgegeben; `null` schränkt nicht ein. Eine Operation, die weder der Core noch ein aktives Plugin hat, scheitert mit `core.unknown_scope_operation` (422). Ob der Akteur in einem genannten Workspace Mitglied ist, prüft die Operation nicht; ohne Mitgliedschaft nützt der Scope nichts.
- Die Pipeline prüft den Scope bei jedem Aufruf vor dem Recht. Nennt er die Operation nicht, scheitert der Aufruf mit `operation_outside_token_scope` (403). Nennt er den Workspace nicht, antwortet sie mit `workspace_not_found` (404), auch wenn der Akteur dort Mitglied ist, damit das Token über fremde Workspaces nichts erfährt. Ein Token mit `workspaces` ruft keine Operation auf der Instanz auf (`instance_outside_token_scope`, 403), auch nicht `core.listWorkspaces` oder die Operationen dieses Abschnitts.
- Ein Token kann nie mehr als sein Akteur: Hinter dem Scope prüft die Pipeline Mitgliedschaft und Recht wie ohne Token. Legt ein Token mit `operations` ein Token an, muss dessen Scope in seinem liegen, und kein angelegtes Token läuft später ab als das, mit dem es angelegt wurde; sonst scheitert `core.createApiToken` mit `core.token_scope_exceeded` (422). Diese Ablehnung hinterlässt wie ein verweigerter Zugriff einen Audit-Eintrag `denied` mit `reason` `token_scope_exceeded`, höchstens einen je Minute.
- `core.listApiTokens` nennt nur die Tokens des aufrufenden Akteurs, auch abgelaufene und widerrufene, die neuesten zuerst; nie ein Token oder seinen Hash.
- Ein Token, dessen `expiresAt` oder `revokedAt` mehr als 30 Tage zurückliegt, löscht der Cron-Job des Cores `core.removeRevokedAndExpiredApiTokens`, der stündlich (`0 * * * *`) läuft und je Lauf höchstens 1000 Tokens löscht; danach nennt `core.listApiTokens` es nicht mehr, und ein Audit-Eintrag nennt seine ID weiter. Ein Token, mit dem ein noch gespeichertes Token angelegt wurde, bleibt stehen, bis dieses gelöscht ist, damit ein Token mit widerrufenem Vorgänger abgelehnt bleibt (ADR-0023). Die Frist ist fest und rechnet mit der Uhr der Instanz.
- `core.revokeApiToken` widerruft ein eigenes Token und jedes Token, das mit ihm oder einem davon angelegt wurde; der nächste Aufruf mit einem von ihnen scheitert mit 401 (`unauthenticated`, im Log `revoked_token`), und `core.listApiTokens` nennt sie mit `revokedAt`. Ein Aufruf, der schon vor dem Widerruf angenommen war, läuft zu Ende, legt aber kein Token mehr an: `core.createApiToken` sperrt das Token des Aufrufs mit `FOR SHARE` und scheitert mit `core.calling_token_invalid` (422), wenn es inzwischen abgelaufen ist oder es oder eines, mit dem es angelegt wurde, widerrufen ist. Ein Token eines anderen Akteurs und eines, das es nicht gibt, scheitern gleich mit `core.api_token_not_found` (404). Ein zweiter Widerruf gelingt und nennt den Zeitpunkt des ersten.
- Bis es Nutzer mit Login gibt, hält nur ein Service-Account Tokens; ein Nutzer erhält von allen drei Operationen `core.not_a_service_account` (422).
- `core.createApiToken` beachtet keinen [Idempotency-Key](#idempotency-keys), weil die festgehaltene Antwort das Token im Klartext enthielte; jeder Aufruf legt ein neues Token an.

Anlegen und Widerrufen hinterlassen einen Audit-Eintrag mit `workspace` `null`, der in `apiTokenId` das Token nennt, mit dem der Aufruf kam, und in `subjectApiTokenId` das angelegte oder widerrufene; der des Anlegens nennt dazu in `subjectApiTokenLimits` Ablauf und Scope des neuen Tokens. Ein vom Scope verweigerter Aufruf hinterlässt einen Eintrag `denied` mit `reason` `operation_outside_token_scope`, `workspace_outside_token_scope` oder `instance_outside_token_scope`.

#### Idempotency-Keys

Ein Akteur kann einer Mutation einen Idempotency-Key mitgeben, damit eine Wiederholung, etwa nach einer Zeitüberschreitung, keinen zweiten Effekt hat (ADR-0017). Der Key ist 1 bis 255 sichtbare ASCII-Zeichen oder Leerzeichen ohne Komma lang, sonst scheitert die Mutation mit `invalid_idempotency_key`, bevor irgendetwas läuft.

- Der erste Aufruf mit einem Key führt die Mutation aus und hält ihre Antwort in `core.idempotency_keys` fest, in ihrer Transaktion. Jeder weitere Aufruf desselben Akteurs mit demselben Key, derselben Operation, demselben Workspace und derselben Eingabe erhält dieselbe Antwort, ohne dass `execute` läuft, und hinterlässt keinen Audit-Eintrag, kein Event und keinen Job. Die Eingabe gilt als dieselbe, wenn ihr JSON dieselben Felder mit denselben Werten hat, in beliebiger Reihenfolge.
- Nennt ein weiterer Aufruf mit demselben Key eine andere Operation, einen anderen Workspace oder eine andere Eingabe, scheitert er mit `idempotency_key_reused`, und die Mutation läuft nicht.
- Kommt ein zweiter Aufruf mit demselben Key, während der erste noch läuft, wartet er auf ihn und antwortet wie er; scheitert der erste, führt der zweite die Mutation aus.
- Keys sind je Akteur getrennt: Derselbe Key zweier Akteure, auch eines Nutzers und eines Service-Accounts mit derselben ID, sind zwei Keys.
- Scheitert die Mutation, bleibt der Key frei: Ein weiterer Aufruf mit ihm führt sie erneut aus.
- Eine Query beachtet den Key nicht, auch nicht seine Form, und läuft bei jedem Aufruf; ebenso `core.createApiToken`, deren Antwort ein Token enthält.
- Ein Key gilt mindestens 24 Stunden ab seinem ersten Aufruf. Danach löscht ihn der Cron-Job des Cores `core.removeExpiredIdempotencyKeys`, der alle zehn Minuten (`*/10 * * * *`) läuft und je Lauf höchstens 10 000 abgelaufene Keys löscht; mit ihm verschwindet die festgehaltene Antwort. Bis er gelöscht ist, gilt ein abgelaufener Key weiter, danach führt ein Aufruf mit ihm die Mutation wieder aus.

### Audit

Jede Mutation, die gelingt, hinterlässt genau einen Audit-Eintrag in `core.audit_entries`, ohne Zutun des Plugins (ADR-0014). Die Pipeline schreibt ihn in der Transaktion der Mutation: Wird sie zurückgerollt, gibt es keinen Eintrag, und lässt sich der Eintrag nicht schreiben, gibt es keine Mutation. Eine Query hinterlässt keinen Eintrag, eine gescheiterte Mutation steht nur im Log (`operation failed`). Ein verweigerter Zugriff auf eine Query oder Mutation hinterlässt einen Eintrag mit `result` `denied` (siehe [Rechte und Mitgliedschaften](#rechte-und-mitgliedschaften)).

Die Query `core.listAuditEntries` liefert die Einträge des Workspaces im Pfad, die neuesten zuerst, seitenweise. Die Eingabe nennt `limit` (1 bis 100) und `cursor`: `null` für die erste Seite, danach `nextCursor` der Seite davor.

```json
{
	"entries": [
		{
			"id": "0b9f…",
			"occurredAt": "2026-11-27T08:30:00.000Z",
			"actor": { "kind": "service_account", "id": "7d4b…" },
			"apiTokenId": "51c2…",
			"operation": "workbench/reference.createNote",
			"workspace": "3fa8…",
			"result": "succeeded",
			"member": null,
			"role": null
		}
	],
	"nextCursor": "WyIyMDI2…"
}
```

- `actor` nennt Art (`user`, `service_account`) und ID des Akteurs, `apiTokenId` die ID des API-Tokens, mit dem der Aufruf kam, oder `null` für einen Aufruf ohne Token (etwa über das Test-Harness). So lässt sich unterscheiden, ob ein Mensch oder ein Agent gehandelt hat. Ein Eintrag enthält nie ein Token oder seinen Hash und von der Eingabe einer Mutation höchstens `member`, `role`, `rights`, `subjectApiTokenLimits`, `setting` und `plugin`.
- `occurredAt` ist der Zeitpunkt in UTC, auf Millisekunden genau, `workspace` das Ziel des Aufrufs, `result` `succeeded` für eine gelungene Mutation oder `denied` für einen verweigerten Zugriff.
- Ein Eintrag mit `result` `succeeded` hat `member` und `role`: das Mitglied und die Rolle, die eine Mutation des Cores geändert hat (siehe [Workspaces, Mitgliedschaften und Rollen verwalten](#workspaces-mitgliedschaften-und-rollen-verwalten)), oder in `member` den Service-Account, den sie angelegt, umbenannt oder deaktiviert oder dem sie ein API-Token gegeben oder widerrufen hat (siehe [Service-Accounts verwalten](#service-accounts-verwalten)), oder den Nutzer, den sie deaktiviert hat (siehe [Nutzer verwalten](#nutzer-verwalten)), sonst `null`. Nur der Eintrag von `core.defineRole` hat zusätzlich `rights`, die Rechte, die die Definition der Rolle gab; jedem anderen Eintrag fehlt das Feld. Ein Eintrag `denied` hat `member` nur, wenn die Ablehnung einen Akteur traf, den der Aufruf nannte: bei `instance_admin_service_account` und `instance_admin_user` den Instanz-Admin, bei `token_scope_exceeded` aus `core.createServiceAccountApiToken` den Service-Account, dem das Token gelten sollte; sonst fehlt das Feld, und `role` hat ein Eintrag `denied` nie. Ebenso haben nur die Einträge von `core.createApiToken`, `core.createServiceAccountApiToken`, `core.revokeApiToken` und `core.revokeServiceAccountApiToken` `subjectApiTokenId`, die ID des angelegten oder widerrufenen Tokens (siehe [API-Tokens verwalten](#api-tokens-verwalten)), und nur die Einträge von `core.createApiToken` und `core.createServiceAccountApiToken` `subjectApiTokenLimits` mit `expiresAt`, `operations` und `workspaces` des angelegten Tokens (`null` für „keine Einschränkung“), sodass das Audit Scope und Ablauf auch dann noch nennt, wenn der Löschjob das Token entfernt hat (ADR-0029). Nur die Einträge der Mutationen auf [Settings](#settings) haben `setting`, den Namen `<plugin>.<key>` des Settings, dessen Wert oder Sperre sie geändert haben, aber nie den Wert. Nur die Einträge von `core.activatePlugin` und `core.deactivatePlugin` haben `plugin` mit `plugin`, `version` und `digest` des Plugins, das sie als aktiv oder inaktiv markiert haben (siehe [Installierte und aktive Plugins](#installierte-und-aktive-plugins)).
- Nur ein Eintrag mit `result` `denied` hat `reason`, den Code, mit dem der Aufruf scheiterte: `workspace_not_found` (der Akteur hat keine Mitgliedschaft), `missing_right`, `object_not_found` (ein Objekt eines anderen Workspace), `not_object_holder`, `not_instance_admin`, `operation_outside_token_scope`, `instance_outside_token_scope`, `deactivated_service_account` oder `deactivated_user` (der Service-Account oder Nutzer, der einen Job auslöste, ist inzwischen deaktiviert oder gelöscht; siehe [Ausführen](#ausführen)). Vier Gründe sind nicht der Code: Bei `workspace_outside_token_scope` erhielt der Aufrufer `workspace_not_found`, der Eintrag nennt, dass der Scope des Tokens den Workspace ausschloss (siehe [API-Tokens verwalten](#api-tokens-verwalten)); bei `instance_admin_service_account` erhielt er `core.instance_admin_service_account`, weil eine Operation, die Service-Accounts verwaltet, einen Instanz-Admin ablehnte (siehe [Service-Accounts verwalten](#service-accounts-verwalten)); bei `instance_admin_user` erhielt er `core.instance_admin_user`, weil `core.deactivateUser` oder `core.deleteUser` einen Nutzer ablehnte, der Instanz-Admin ist (siehe [Nutzer verwalten](#nutzer-verwalten)); bei `token_scope_exceeded` erhielt er `core.token_scope_exceeded`, weil `core.createApiToken` oder `core.createServiceAccountApiToken` ein Token über Scope oder Ablauf des aufrufenden hinaus verweigerte.
- `nextCursor` ist `null`, wenn keine älteren Einträge folgen. Ein Cursor ist undurchsichtig und gilt nur als Ganzes, Zeichen für Zeichen so, wie eine Seite ihn nennt; einen, der keine Position im Audit nennt, lehnt die Operation mit `core.invalid_cursor` ab (Art `rejected`, per HTTP 422). Einträge desselben Zeitpunkts ordnet ihre ID, sodass keine Seite einen Eintrag wiederholt oder auslässt, auch wenn inzwischen neue entstehen.
- Die Operation verweist auf das Recht `core.audit.read`, das nur die Startrolle `owner` hat: Nur ein Owner des Workspace liest dessen Audit (ADR-0021). Der Instanz-Admin liest das ganze Audit unabhängig von Mitgliedschaften über `core.listInstanceAuditEntries`, mit derselben Eingabe und Ausgabe, auch die Einträge mit `workspace` `null` (ADR-0022).

Jede Anmeldung mit lokalem Passwort oder über den OIDC-Provider und jede gescheiterte hinterlässt ebenfalls einen Eintrag (ADR-0025, ADR-0026), den nur `core.listInstanceAuditEntries` nennt, weil er keinen Workspace hat. Er hat kein `operation`; `apiTokenId` und `workspace` sind `null`:

```json
{
	"id": "5e1a…",
	"occurredAt": "2026-11-27T08:30:00.000Z",
	"actor": { "kind": "user", "id": "51c2…" },
	"apiTokenId": null,
	"workspace": null,
	"result": "login_failed",
	"reason": "wrong_password"
}
```

- `result` ist `logged_in` für eine gelungene Anmeldung, die eine Session öffnete, `login_failed` für eine gescheiterte und `user_created` für den Nutzer, den die erste Anmeldung einer OIDC-Identität oder die Einlösung einer Einladung anlegte; dessen Eintrag entsteht vor dem `logged_in` derselben Anmeldung, und `actor` ist der neue Nutzer. `actor` ist der Nutzer des Namens, bei `login_failed` mit einem Namen, den kein Nutzer hat, `null`; den versuchten Namen und das Passwort nennt kein Eintrag.
- Nur `login_failed` hat `reason`: `unknown_user` (kein Nutzer hat den Namen), `wrong_password` (auch für einen Nutzer ohne lokales Passwort), `throttled` (das Rate Limit einer Anmeldung oder Einlösung lehnte den Versuch ab, ohne das Passwort zu prüfen oder zu hashen), `invalid_oidc_response` (die Rückkehr vom OIDC-Provider gehörte nicht zum Login-Cookie des Browsers, oder das ID-Token war nicht vertrauenswürdig), `user_name_taken` (die erste Anmeldung einer OIDC-Identität oder die Einlösung einer Einladung fand ihren Namen schon bei einem anderen Nutzer), `no_user_name` (die OIDC-Identität nannte keinen gültigen Namen), `invalid_invitation` (die Einlösung nannte ein Token ohne Einladung oder eine eingelöste, widerrufene oder abgelaufene Einladung; bei diesen vier ist `actor` `null`) oder `deactivated_user` (der Nutzer ist deaktiviert, siehe [Nutzer verwalten](#nutzer-verwalten); Migration `0047_audit_logins_of_deactivated_users.sql`).
- Gescheiterte Anmeldungen desselben Nutzers (oder ohne Nutzer) aus demselben Grund in derselben Minute (UTC) hinterlassen nur den ersten Eintrag, damit Raten das Audit nicht wachsen lässt. Welche Minuten schon einen Eintrag haben, hält `core.login_failure_audits` fest; Minuten, die vorbei sind, löscht der Cron-Job des Cores `core.removeElapsedLoginFailureAudits` alle fünf Minuten (`*/5 * * * *`), höchstens 10 000 je Lauf.

### Events

Ein Plugin publiziert Events und abonniert die Events anderer Plugins. Ein Event ist ein Fakt in Vergangenheitsform. Seine Definition liegt im [Contract](#contract) des publizierenden Plugins, mit `defineEvent()` aus `@workbench/sdk`:

```ts
export const labelRenamed = defineEvent({
	plugin: "board",
	name: "LabelRenamed",
	version: 1,
	payload: z.object({ labelId: z.string() }),
});
```

- `plugin` ist der Name des publizierenden Plugins, `name` der Fakt in PascalCase. Geprüft wird beim Laden nur PascalCase; die Vergangenheitsform ist Konvention. Das Event heißt `<plugin>.<name>`, hier `acme/board.LabelRenamed`.
- `version` ist eine ganze Zahl ab 1, `payload` ein Schema nach Standard Schema (ADR-0010). Die Payload nennt IDs, keine Objekte: Wer mehr braucht, fragt das publizierende Plugin.

Das publizierende Plugin nennt seine Events in `definePlugin({ manifest, events })`. Ein abonnierendes Plugin importiert die Definition aus dem Contract, deklariert für jedes Event die Capability `event:<plugin>.<name>` (`eventSubscriptionCapability(labelRenamed)`) und registriert seinen Event-Handler ausdrücklich in `subscriptions`:

```ts
import { labelRenamed } from "@workbench/plugin-board/contract";

export default definePlugin({
	manifest: {
		name: "search",
		capabilities: [eventSubscriptionCapability(labelRenamed)],
	},
	subscriptions: [
		defineEventSubscription({
			event: labelRenamed,
			handle: async (event, ctx) => {},
		}),
	],
});
```

Ein Abo setzt kein `requires` voraus: Ist das publizierende Plugin nicht aktiv, kommt das Event nie. Das ist kein Ladefehler, denn das publizierende Plugin kann schlicht nicht aktiv sein; abonniert ein aktives Plugin aber ein Event, das kein aktives Plugin in `events` deklariert, etwa wegen eines Tippfehlers im Namen, steht das beim Start je Abo als Warnung `subscribed event not declared` mit `subscriber` und `event` im Log. `ctx.capability("event:board.LabelRenamed")` liefert `{ event: "board.LabelRenamed" }`.

Auch der Core publiziert Events; ihre Definitionen exportiert `@workbench/sdk`, weil ein Plugin nur Contracts importiert und der Core keinen hat:

| Event                        | Version | Payload                           | Wann                                                                                                                                                                                                                                              |
| ---------------------------- | ------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core.CollabDocumentChanged` | 1       | `type`, `id` (Objekt des Plugins) | Nach dem Festschreiben eines Updates eines Kollaborations-Dokuments (siehe [Kollaborations-Dokumente](#kollaborations-dokumente)), je Update ein Event im Workspace des Dokuments, zugestellt nur an das Plugin, das das Dokument gebunden hat    |
| `core.UserDeactivated`       | 1       | `user` (UUID)                     | Nach dem Festschreiben von `core.deactivateUser` (siehe [Nutzer verwalten](#nutzer-verwalten)), je ein Event in jedem Workspace, in dem der Nutzer Mitglied ist, nach Workspace sortiert                                                          |
| `core.WorkspaceDeleted`      | 1       | `workspace` (UUID)                | Nach dem Festschreiben der Bereinigung eines Workspace durch `core.purgeElapsedWorkspaces` (siehe [Workspaces, Mitgliedschaften und Rollen verwalten](#workspaces-mitgliedschaften-und-rollen-verwalten)), genau einmal, im bereinigten Workspace |

Ein Plugin abonniert es wie jedes Event, mit `userDeactivated` aus `@workbench/sdk` und der Capability `event:core.UserDeactivated`, etwa um Zuweisungen des Nutzers in seinem Workspace zu lösen. Ein Nutzer ohne Mitgliedschaft löst kein Event aus, eine zweite Deaktivierung und eine abgelehnte auch nicht.

`core.WorkspaceDeleted` abonniert ein Plugin mit `workspaceDeleted` aus `@workbench/sdk` und der Capability `event:core.WorkspaceDeleted`, um seine Daten des Workspace zu entfernen. Der Workspace ist dann schon fort, eine Operation auf ihm scheitert mit `workspace_not_found`; der Event-Handler löscht deshalb direkt in seinem Schema über `ctx.sql`. Wie jede Zustellung kann auch diese mehr als einmal kommen; der Handler muss eine Wiederholung ohne Wirkung überstehen, etwa mit `DELETE … WHERE workspace_id = …`. Sie kann auch vor der Zustellung eines älteren Events desselben Workspace kommen, die auf ihren nächsten Versuch wartet (die Reihenfolge ist nicht zugesichert, siehe [Zustellen](#zustellen)); ein Handler, der direkt in sein Schema schreibt, darf für einen Workspace, dessen Daten sein Plugin schon entfernt hat, nichts mehr anlegen, sonst bleiben diese Daten liegen.

Ein Plugin wird nicht geladen (`invalid_manifest`, `detail` nennt jeden Mangel), wenn

- es ein Event abonniert, ohne die Capability dieses Events zu deklarieren,
- es ein Event unter dem Namen eines anderen Plugins deklariert, mit einem Namen, der nicht PascalCase ist, ohne Version ab 1, ohne Payload-Schema oder mehrfach,
- ein Abo keine Event-Definition, eine mit ungültiger Plugin-ID oder ungültigem Event-Namen oder keinen Handler nennt oder dasselbe Event mehrfach abonniert.

#### Publizieren

Eine Mutation publiziert ein Event in `execute`:

```ts
await ctx.publish(labelRenamed, { labelId: input.labelId });
```

Der Core prüft die Payload gegen das Schema der Definition und schreibt das Event in die Outbox `core.events`, in der Transaktion der Mutation (ADR-0015): ID, Name, Version, Zeitpunkt in UTC, Workspace und Payload, dazu in `core.event_deliveries` je eine Zustellung für jedes als aktiv markierte Plugin, dessen gültige Definition das Event abonniert, auch wenn es gerade einen Ladefehler hat. Die Payload ist, was das Schema aus dem übergebenen Wert macht; zod-Objekte lassen unbekannte Felder weg. Gespeichert wird ihre JSON-Form, und weil der Handler später genau diese zu lesen bekommt, prüft der Core sie beim Publizieren noch einmal gegen das Schema. Was das Schema aus der gespeicherten Form macht, muss wieder dieselbe JSON-Form haben: `z.coerce.date()`, ein Standardwert oder weggelassene Felder erfüllen das, eine Umformung wie `.transform((n) => n * 2)`, die bei jedem Lesen weiterrechnet, nicht. Tiefer als 100 Ebenen aus Listen und Objekten darf eine Payload nicht verschachtelt sein. Wird die Mutation zurückgerollt, gibt es das Event nicht, und kein Handler erfährt je davon.

`publish` wirft, und die Mutation scheitert mit `internal_error` (`execute_threw` im Log, mit dem Fehler in `error`), wenn

- das Plugin das Event nicht selbst in `events` deklariert, etwa das Event eines anderen Plugins (`UndeclaredEventError`),
- die Payload nicht zum Schema passt (`InvalidEventPayloadError`, mit den Befunden in `issues`); ebenso, wenn das Schema ihre gespeicherte JSON-Form nicht wieder annimmt, etwa `z.date()`, dessen Datum in JSON ein String ist (`z.coerce.date()` nimmt ihn an), wenn es sie beim erneuten Lesen verändert, ist sie tiefer als 100 Ebenen verschachtelt oder hat sie keine JSON-Form, die Postgres speichert (`undefined`, eine Funktion, ein BigInt, ein Wert, der sich selbst enthält, ein String mit NUL-Zeichen oder halbem Surrogatpaar),
- eine Query publiziert (`EventPublishedByQueryError`).

#### Zustellen

Ein Event wird erst nach dem Festschreiben seiner Mutation zugestellt, jedem abonnierenden Plugin für sich und mindestens einmal. Der Handler erhält das Event und einen Kontext:

- `event` nennt `id`, `name` (`acme/board.LabelRenamed`), `version`, `occurredAt`, `workspace` und `payload`, geprüft gegen das Schema der Definition, die das abonnierende Plugin importiert hat.
- `ctx` nennt `sql`, `invoke()`, `now()`, `newId()` und `random()`. `sql` ist eine Transaktion mit dem Schema des abonnierenden Plugins als `search_path`. `invoke()` ruft eine Operation als [Plugin-Service-Account](#plugin-service-accounts) des abonnierenden Plugins auf (siehe [Operationen aus Jobs und Event-Handlern](#operationen-aus-jobs-und-event-handlern)).

Der Core vermerkt die Zustellung in der Transaktion des Handlers. Was der Handler über `ctx.sql` schreibt, gibt es deshalb nur zusammen mit der gelungenen Zustellung. Wirft der Handler, wird er nicht innerhalb von `PLUGIN_HOOK_TIMEOUT_MS` fertig, lehnt das Schema die Payload ab oder lässt sich die Transaktion nicht festschreiben, wird zurückgerollt, was er geschrieben hat, und der Core stellt später erneut zu, mit derselben `id`. Die Frist beginnt vor der Prüfung der Payload: Ein Schema, dessen Prüfung nicht fertig wird, scheitert wie ein Handler, der nicht fertig wird, und endet die Prüfung erst nach Ablauf der Frist, ruft der Core den Handler nicht mehr auf. Die Wartezeit wächst mit jedem Versuch exponentiell mit Zufallsanteil (bis 1 s nach dem ersten, höchstens 5 min). Nach 25 gescheiterten Versuchen gibt der Core die Zustellung auf und legt sie in den Dead-Letter; das sind im Mittel rund 40 min, höchstens rund 1,4 h nach dem ersten Versuch. Ein Durchgang, der als Ganzes scheitert, weil Postgres nicht antwortet, zählt keinen Versuch.

Läuft die Frist ab, während eine Anweisung des Handlers in Postgres läuft, bricht der Core sie über eine zweite Verbindung ab (`pg_cancel_backend`), die er nur dafür hält, mit derselben `DATABASE_URL` aufbaut und nach 30 s ohne Abbruch wieder schließt, rollt zurück und vermerkt die gescheiterte Zustellung sofort, statt auf das Ende der Anweisung zu warten. Steht danach noch die Antwort auf eine Anweisung aus, die der Handler vor Ablauf der Frist begonnen hat, etwa weil sie Postgres erst nach dem Abbruch erreichte, bricht der Core alle 100 ms erneut ab, bis keine mehr offen ist. Der Handler selbst läuft im Prozess weiter: Jede Anweisung, die er nach Ablauf der Frist über `ctx.sql` beginnt, lehnt der Core mit einem `StatementRefusedError` ab, ohne sie an Postgres zu senden, sodass sie das Zurückrollen nicht aufhält. Dafür nimmt `ctx.sql` im Handler Anweisungen nur als Tagged Template an und führt jede sofort aus; weitere Methoden des Datenbank-Clients hat es nicht. Code außerhalb von SQL, etwa der Aufruf eines Fremdsystems, lässt sich nicht abbrechen. Lässt sich die Anweisung nicht abbrechen, etwa weil Postgres binnen 5 s keine weitere Verbindung annimmt, steht der Eintrag `statement not cancelled` mit `eventId`, `event`, `subscriber` und dem Fehler in `error` im Log. Die Zustellung scheitert dann weiter mit `handler_timed_out`, aber erst, wenn die Anweisung endet: Für die Anweisungen des Handlers setzt der Core das `statement_timeout` auf `PLUGIN_HOOK_TIMEOUT_MS` plus 1 s, höchstens auf die 60 s der Verbindung, sodass Postgres jede von ihnen spätestens so lange nach ihrem Beginn abbricht. Für den Vermerk der Zustellung gelten danach wieder die 60 s.

Ein Handler ist deshalb idempotent: Eine Wirkung außerhalb der eigenen Datenbank, etwa eine Mail, kann sich wiederholen, wenn der Handler nach ihr scheitert. Die `id` des Events ist der Schlüssel, an dem er eine Wiederholung erkennt.

Eine gelungene Zustellung steht nur mit `LOG_LEVEL=debug` im Log, als Eintrag `event delivered` mit `eventId`, `event` (dem Namen, etwa `acme/board.LabelRenamed`) und `subscriber`. Jede gescheiterte Zustellung steht im Log als Eintrag `event not delivered` mit `eventId`, `event`, `subscriber`, `attempt`, `retryInMs` und `reason`; der 25. Versuch als Eintrag `event dead-lettered`, ohne `retryInMs`:

| `reason`            | Bedeutung                                                                                                                                                                     |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `handler_threw`     | Der Handler hat einen Fehler geworfen; er steht mit Name, Meldung und Stacktrace in `error`.                                                                                  |
| `handler_timed_out` | Die Prüfung der Payload und der Handler wurden zusammen nicht innerhalb von `timeoutMs` (`PLUGIN_HOOK_TIMEOUT_MS`) fertig.                                                    |
| `invalid_payload`   | Die Payload passt nicht zum Schema des abonnierenden Plugins; `issues` nennt die Befunde.                                                                                     |
| `delivery_failed`   | Die Zustellung scheiterte außerhalb des Handlers, etwa beim Festschreiben (ein aufgeschobener Constraint) oder weil das Schema der Payload warf; der Fehler steht in `error`. |

- Die Reihenfolge ist nicht zugesichert: Ein Event, dessen Zustellung scheitert, hält die folgenden nicht auf, gleich aus welchem Grund sie scheitert.
- Ein Plugin, das beim Publizieren als aktiv markiert ist, aber nicht läuft, etwa weil `activate` oder seine Migration scheiterte oder ein vorausgesetztes Plugin fehlt, erhält das Event, sobald es nach einem Neustart aktiv ist. Ausgenommen ist ein Plugin, dessen Definition selbst ungültig ist oder nicht geladen werden konnte (`invalid_manifest`, `load_timed_out`, `unknown_plugin`, `duplicate_plugin`): Für es entsteht keine Zustellung, und es erhält die Events aus dieser Zeit nie.
- Die Version eines Events wird nicht mit der Version verglichen, die das abonnierende Plugin importiert hat. Passt die Payload einer anderen Version nicht zu dessen Schema, scheitert die Zustellung bei jedem Versuch mit `invalid_payload`, bis sie nach dem 25. im Dead-Letter landet.
- Eine Zustellung an ein Plugin, das gerade nicht aktiv ist, bleibt liegen, bis es wieder aktiv ist, höchstens bis zur Zustellfrist von 30 Tagen nach `occurred_at` des Events. Ein Plugin, das ein Event erst später abonniert oder erst später aktiviert wird, erhält die Events von davor nicht.
- Ein Handler publiziert bisher selbst keine Events.

Die Instanz stellt zu, sobald eine Mutation mit Events festgeschrieben ist, und sieht zusätzlich jede Sekunde nach fälligen Zustellungen: nach Wiederholungen und nach Events, die ein Absturz oder ein anderer Prozess liegen ließ. Sie versucht eine Zustellung nach der anderen. Scheitert ein solcher Durchgang als Ganzes, etwa weil Postgres nicht antwortet, nennt das Log den Fehler im Eintrag `event delivery failed`, und der nächste Durchgang folgt nach einer Sekunde.

Ist eine Zustellung 30 Tage nach `occurred_at` ihres Events noch offen, ist ihre Zustellfrist abgelaufen: Der Core versucht sie nicht mehr und legt sie mit dem Grund `delivery_expired` in den Dead-Letter, auch wenn das abonnierende Plugin nicht aktiv ist oder gar nicht mehr als aktiv markiert ist. Er sieht danach mit der Aufbewahrung (unten) einmal je Stunde, höchstens 1000 Zustellungen auf einmal; eine abgelaufene Zustellung kann deshalb bis zu einer Stunde offen stehen, bevor sie im Dead-Letter liegt, wird aber nicht mehr versucht. Je abonnierendem Plugin steht dann der Eintrag `event deliveries expired` auf Level `error` mit `subscriber`, `reason` (`delivery_expired`) und der Zahl `expired` der Zustellungen im Log.

`core.event_deliveries` zeigt den Stand jeder Zustellung: `attempts`, `next_attempt_at`, `delivered_at` für eine gelungene und `dead_lettered_at` mit `failure_reason` für eine aufgegebene, der Grund des letzten Versuchs oder `delivery_expired`. Der Dead-Letter der Events sind die Zeilen mit `dead_lettered_at`. Ein Betreiber stellt eine solche Zustellung nach behobener Ursache von Hand erneut zu, solange ihr Event nicht gelöscht und ihre Zustellfrist nicht abgelaufen ist; sonst landet sie beim nächsten Nachsehen wieder im Dead-Letter:

```sql
UPDATE core.event_deliveries
SET dead_lettered_at = NULL, failure_reason = NULL, attempts = 0, next_attempt_at = now()
WHERE event_id = '…' AND subscriber = '…';
```

Abgeschlossene Events bleiben nicht für immer in der Outbox: Der Core löscht ein Event samt seinen Zustellungen aus `core.events` und `core.event_deliveries`, sobald jede seiner Zustellungen gelungen oder im Dead-Letter ist und die jüngste davon (`delivered_at` oder `dead_lettered_at`) 7 Tage zurückliegt; ein Event, das beim Publizieren kein Plugin abonnierte, löscht er 7 Tage nach `occurred_at`. Erneut zustellen lässt sich eine Zustellung im Dead-Letter also nur innerhalb dieser 7 Tage. Ein Event mit einer offenen Zustellung wird nicht gelöscht, und seine abgeschlossenen Zustellungen bleiben mit ihm stehen; spätestens nach Zustellfrist und Aufbewahrung, 37 Tage nach `occurred_at`, ist es fort. Die Fristen sind fest und rechnen mit der Uhr der Instanz. Jeder Prozess sieht dafür einmal je Stunde am Ende eines Durchgangs nach und löscht höchstens 1000 Events auf einmal; waren es 1000, macht er im nächsten Durchgang weiter, bis nichts mehr übrig ist. Hat er etwas gelöscht, steht mit `LOG_LEVEL=debug` der Eintrag `settled events removed` mit der Zahl `removed` der Events im Log. Das gilt auch in einer Instanz, in der kein aktives Plugin ein Event abonniert; gelöscht wird, sobald das Core-Schema migriert ist.

### Jobs

Ein Job ist Hintergrundarbeit eines Plugins, die eine Mutation einreiht und die Instanz nach dem Festschreiben ausführt, außerhalb der Anfrage und mindestens einmal (ADR-0016). Ein Plugin definiert ihn mit `defineJob()` aus `@workbench/sdk` und nennt ihn in `definePlugin({ manifest, jobs })`:

```ts
export const sendReminder = defineJob({
	name: "sendReminder",
	payload: z.object({ cardId: z.string() }),
	maxAttempts: 5,
	run: async (job, ctx) => {},
});
```

- `name` ist in camelCase; der Job heißt `<plugin>.<name>`, hier `acme/board.sendReminder`.
- `payload` ist ein Schema wie bei einer Operation.
- `maxAttempts` ist die Zahl der Versuche, nach der der Job im Dead-Letter landet, 1 bis 25.

Ein Plugin ist ungültig (`invalid_manifest`), wenn ein Job keinen Namen in camelCase, kein Payload-Schema, kein `maxAttempts` von 1 bis 25 oder keine Funktion `run` hat oder mehrfach deklariert ist; für einen [Cron-Job](#cron-jobs) gilt dasselbe, mit dem Zeitplan an der Stelle des Payload-Schemas.

#### Einreihen

Eine Mutation reiht einen Job in `execute` ein:

```ts
await ctx.enqueue(sendReminder, { cardId });
```

Der Core prüft die Payload gegen das Schema der Definition und schreibt den Job in die Job-Queue `core.jobs`, in der Transaktion der Mutation: ID, Name, Payload, Workspace und Zeitpunkt in UTC. Die Payload ist, was das Schema aus dem übergebenen Wert macht. Gespeichert wird ihre JSON-Form, und weil `run` später genau diese zu lesen bekommt, prüft der Core sie beim Einreihen noch einmal gegen das Schema. Was das Schema aus der gespeicherten Form macht, muss wieder dieselbe JSON-Form haben: `z.coerce.date()`, ein Standardwert oder weggelassene Felder erfüllen das, eine Umformung wie `.transform((n) => n * 2)`, die bei jedem Lesen weiterrechnet, nicht. Tiefer als 100 Ebenen aus Listen und Objekten darf eine Payload nicht verschachtelt sein. Wird die Mutation zurückgerollt, gibt es den Job nicht, und er läuft nie.

`enqueue` wirft, und die Operation scheitert mit `internal_error` (Log-Eintrag `operation failed`, `reason` `execute_threw`), wenn

- das Plugin den Job nicht selbst in `jobs` deklariert (`UndeclaredJobError`),
- die Payload nicht zum Schema passt (`InvalidJobPayloadError`, mit den Befunden in `issues`); ebenso, wenn das Schema ihre gespeicherte JSON-Form nicht wieder annimmt, etwa `z.date()`, dessen Datum in JSON ein String ist (`z.coerce.date()` nimmt ihn an), wenn es sie beim erneuten Lesen verändert, ist sie tiefer als 100 Ebenen verschachtelt oder hat sie keine JSON-Form, die Postgres speichert (`undefined`, eine Funktion, ein BigInt, ein Wert, der sich selbst enthält, ein String mit NUL-Zeichen oder halbem Surrogatpaar),
- eine Query einreiht (`JobEnqueuedByQueryError`).

#### Ausführen

Ein Job läuft erst nach dem Festschreiben seiner Mutation. `run` erhält den Job und einen Kontext:

- `job` nennt `id`, `name` (`acme/board.sendReminder`), `attempt` (ab 1), `enqueuedAt`, `workspace` und `payload`, erneut geprüft gegen das Schema der Definition.
- `ctx` nennt `sql`, eine Transaktion mit dem Schema des Plugins als `search_path`, `invoke()`, das eine Operation im Namen des Akteurs aufruft, der den Job ausgelöst hat (siehe [Operationen aus Jobs und Event-Handlern](#operationen-aus-jobs-und-event-handlern)), `now()`, `newId()` und `random()`.

Ein Job, den eine Operation eingereiht hat, läuft im Namen des Akteurs, der sie aufrief; `core.jobs` nennt ihn in `actor_kind` und `actor_id` und die Operation in `operation` (Migration `0044_name_triggering_actor_of_jobs.sql`). Vor jedem Versuch prüft der Core in dessen Transaktion erneut, ob der Akteur das Recht der Operation im Workspace des Jobs noch hat, mit seiner Mitgliedschaft und Rolle von jetzt, und ob er, wenn er ein Service-Account ist, noch nicht deaktiviert ist. Fehlt ihm das Recht inzwischen, läuft `run` nicht, und der Job landet ohne Wiederholung mit `access_denied` im Dead-Letter. Die Ablehnung hinterlässt einen Audit-Eintrag `denied`, der den auslösenden Akteur als `actor` mit `apiTokenId` `null` nennt, die auslösende Operation als `operation` und den Workspace des Jobs, mit `reason` `workspace_not_found`, `missing_right` oder `deactivated_service_account` (Migration `0045_audit_refused_job_triggers.sql`); wie jeder Eintrag `denied` höchstens einen je Minute, geschrieben nach dem Ende des Versuchs. Gibt es den Workspace oder die Operation nicht mehr, entsteht keiner. Ein Job, der vor dieser Migration eingereiht wurde, nennt keinen Akteur und läuft wie ein Cron-Job unter dem Plugin-Service-Account.

Der Core vermerkt den erledigten Job in der Transaktion von `run`. Was `run` über `ctx.sql` schreibt, gibt es deshalb nur zusammen mit dem erledigten Job. Ein Versuch scheitert, wenn `run` wirft, nicht innerhalb von `PLUGIN_HOOK_TIMEOUT_MS` fertig wird oder sich die Transaktion nicht festschreiben lässt; die Frist beginnt vor der Prüfung der Payload, sodass auch ein Schema, dessen Prüfung nicht fertig wird, den Versuch scheitern lässt, und endet die Prüfung erst nach Ablauf der Frist, ruft der Core `run` nicht mehr auf; dann wird zurückgerollt, was er geschrieben hat. Der Core wiederholt den Job mit derselben `id` nach einer Wartezeit, die mit jedem Versuch exponentiell wächst und einen Zufallsanteil hat (Full Jitter: bis 5 s nach dem ersten, bis 10 s nach dem zweiten, höchstens 1 h). Scheitert der letzte Versuch (`maxAttempts`), landet der Job im Dead-Letter und läuft nicht mehr.

Läuft die Frist ab, während eine Anweisung von `run` in Postgres läuft, bricht der Core sie über eine zweite Verbindung ab (`pg_cancel_backend`), die er nur dafür hält, mit derselben `DATABASE_URL` aufbaut und nach 30 s ohne Abbruch wieder schließt, rollt zurück und vermerkt den gescheiterten Versuch sofort, statt auf das Ende der Anweisung zu warten. Steht danach noch die Antwort auf eine Anweisung aus, die `run` vor Ablauf der Frist begonnen hat, etwa weil sie Postgres erst nach dem Abbruch erreichte, bricht der Core alle 100 ms erneut ab, bis keine mehr offen ist. `run` selbst läuft im Prozess weiter: Jede Anweisung, die es nach Ablauf der Frist über `ctx.sql` beginnt, lehnt der Core mit einem `StatementRefusedError` ab, ohne sie an Postgres zu senden, sodass sie das Zurückrollen nicht aufhält. Dafür nimmt `ctx.sql` in `run` Anweisungen nur als Tagged Template an und führt jede sofort aus; weitere Methoden des Datenbank-Clients hat es nicht. Code außerhalb von SQL, etwa der Aufruf eines Fremdsystems, lässt sich nicht abbrechen und kann sich mit der Wiederholung überschneiden. Lässt sich die Anweisung nicht abbrechen, etwa weil Postgres binnen 5 s keine weitere Verbindung annimmt, steht der Eintrag `statement not cancelled` mit `jobId`, `job`, `attempt` und dem Fehler in `error` im Log. Der Versuch scheitert dann weiter mit `run_timed_out`, aber erst, wenn die Anweisung endet: Für die Anweisungen von `run` setzt der Core das `statement_timeout` auf `PLUGIN_HOOK_TIMEOUT_MS` plus 1 s, höchstens auf die 60 s der Verbindung, sodass Postgres jede von ihnen spätestens so lange nach ihrem Beginn abbricht. Für den Vermerk des erledigten Jobs gelten danach wieder die 60 s.

Ein Job ist deshalb idempotent: Eine Wirkung außerhalb der eigenen Datenbank, etwa eine Mail, kann sich wiederholen, wenn der Job nach ihr scheitert. Die `id` des Jobs ist der Schlüssel, an dem er eine Wiederholung erkennt.

Ein erledigter Job steht nur mit `LOG_LEVEL=debug` im Log, als Eintrag `job completed` mit `jobId`, `job` (dem Namen) und `attempt`. Jeder gescheiterte Versuch steht im Log als Eintrag `job failed` mit `jobId`, `job`, `attempt`, `retryInMs` und `reason`; der letzte als Eintrag `job dead-lettered`, ohne `retryInMs`:

| `reason`                   | Bedeutung                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run_threw`                | `run` hat geworfen; der Fehler steht in `error`.                                                                                                                                                                                                                                                                                                                                                                             |
| `run_timed_out`            | Die Prüfung der Payload und `run` wurden zusammen nicht innerhalb von `timeoutMs` fertig.                                                                                                                                                                                                                                                                                                                                    |
| `invalid_payload`          | Das Schema der Definition lehnt die gespeicherte Payload ab, etwa nach einer Änderung des Schemas; `issues` nennt die Mängel. Der Job landet sofort im Dead-Letter, ohne Wiederholung.                                                                                                                                                                                                                                       |
| `attempt_failed`           | Der Versuch scheiterte außerhalb von `run`, etwa beim Festschreiben (ein aufgeschobener Constraint) oder weil das Schema der Payload warf; der Fehler steht in `error`.                                                                                                                                                                                                                                                      |
| `attempt_lost`             | Der letzte Versuch gelang weder noch scheiterte er vor Ablauf der Wiederzustellungsfrist, etwa weil der Prozess mitten darin endete. Der Job landet im Dead-Letter, ohne weiteren Versuch.                                                                                                                                                                                                                                   |
| `invoked_operation_failed` | Eine Operation, die `run` mit `ctx.invoke()` aufrief, scheiterte, und `run` fing den `InvokedOperationFailedError` nicht; `operation`, `code` und `kind` nennen sie und ihr Scheitern. Wiederholt wird nur bei `code` `workspace_not_found` oder `kind` `forbidden` oder `internal`, sonst landet der Job sofort im Dead-Letter (siehe [Operationen aus Jobs und Event-Handlern](#operationen-aus-jobs-und-event-handlern)). |
| `access_denied`            | Dem Akteur, der den Job ausgelöst hat, fehlt das Recht der Operation inzwischen; `code` nennt, warum: `workspace_not_found`, `missing_right`, `deactivated_service_account`, `deactivated_user` oder `unknown_operation`. Der Job landet sofort im Dead-Letter, ohne Wiederholung.                                                                                                                                           |

Die Job-Queue `core.jobs` zeigt den Stand jedes Jobs: `state` ist `pending`, `completed` oder `dead`, dazu `attempts`, `next_attempt_at`, `settled_at` und `failure_reason`, der Grund des letzten gescheiterten Versuchs. Der Dead-Letter sind die Zeilen mit `state = 'dead'`. Ein Betreiber reiht einen solchen Job nach behobener Ursache von Hand wieder ein:

```sql
UPDATE core.jobs SET state = 'pending', settled_at = NULL, attempts = 0, next_attempt_at = now() WHERE id = '…';
```

Abgeschlossene Jobs bleiben nicht für immer in `core.jobs`: Der Core löscht einen erledigten Job (`completed`) 7 Tage und einen Job im Dead-Letter (`dead`) 30 Tage nach `settled_at`. Von Hand wieder einreihen lässt sich ein Job im Dead-Letter also nur innerhalb dieser 30 Tage; danach ist er samt Payload fort. Ein offener Job (`pending`) wird nie gelöscht, wie lange er auch liegt, und je Cron-Job bleibt die Zeile mit der jüngsten Fälligkeit stehen, weil der Core an sie anschließt. Die Fristen sind fest und rechnen mit der Uhr der Instanz. Jeder Prozess sieht dafür einmal je Stunde am Ende eines Durchgangs nach und löscht höchstens 1000 Zeilen auf einmal; waren es 1000, macht er im nächsten Durchgang weiter, bis nichts mehr übrig ist. Hat er etwas gelöscht, steht mit `LOG_LEVEL=debug` der Eintrag `settled jobs removed` mit der Zahl `removed` im Log. Gelöscht wird auch in einer Instanz, in der kein aktives Plugin einen Job deklariert, sobald das Core-Schema migriert ist. Außerdem stehen dort immer die Cron-Jobs des Cores `core.removeExpiredIdempotencyKeys` (siehe [Idempotency-Keys](#idempotency-keys)), `core.removeRevokedAndExpiredApiTokens` (siehe [API-Tokens verwalten](#api-tokens-verwalten)), `core.removeExpiredSessions` und `core.removeElapsedLoginThrottles` (siehe [Anmelden mit lokalem Passwort](#anmelden-mit-lokalem-passwort)), `core.removeElapsedLoginFailureAudits` (siehe [Audit](#audit)), `core.removeRedeemedRevokedAndExpiredInvitations` (siehe [Einladungen](#einladungen)), `core.purgeElapsedWorkspaces` (siehe [Workspaces, Mitgliedschaften und Rollen verwalten](#workspaces-mitgliedschaften-und-rollen-verwalten)); Namen `core.<name>` gehören dem Core.

- Beginnt ein Versuch, zählt der Core ihn sofort und stellt den Job für die Wiederzustellungsfrist zurück: die Frist eines Versuchs (`PLUGIN_HOOK_TIMEOUT_MS`) plus 60 s. Endet der Prozess mitten im Versuch, läuft der Job nach dieser Frist erneut, auch in einem anderen Prozess; der abgebrochene Versuch zählt mit, und war es der letzte, landet der Job mit `attempt_lost` im Dead-Letter. Weil die Frist länger ist als die eines Versuchs, laufen nie zwei Versuche desselben Jobs zugleich, solange `run` seine Frist einhält.
- Die Reihenfolge ist nicht zugesichert: Ein Job, der scheitert, hält die übrigen nicht auf.
- Ein Job eines Plugins, das gerade nicht aktiv ist, bleibt liegen, bis es wieder aktiv ist, ohne Frist.
- Ein Job publiziert selbst keine Events und reiht selbst keine Jobs ein; das tun nur die Operationen, die er mit `ctx.invoke()` aufruft.

Die Instanz führt Jobs aus, sobald eine Mutation mit Jobs festgeschrieben ist, und sieht zusätzlich jede Sekunde nach fälligen Jobs: nach Wiederholungen und nach Jobs, die ein Absturz oder ein anderer Prozess liegen ließ. Sie führt einen Job nach dem anderen aus. Scheitert ein solcher Durchgang als Ganzes, etwa weil Postgres nicht antwortet, nennt das Log den Fehler im Eintrag `job queue failed`, und der nächste Durchgang folgt nach einer Sekunde.

#### Cron-Jobs

Ein Cron-Job ist ein Job, den keine Mutation einreiht, sondern ein Zeitplan. Ein Plugin definiert ihn mit `defineCronJob()` und nennt ihn in `definePlugin({ manifest, cronJobs })`:

```ts
export const sendDigest = defineCronJob({
	name: "sendDigest",
	schedule: "0 7 * * 1-5",
	maxAttempts: 3,
	run: async (job, ctx) => {},
});
```

- `schedule` ist ein Cron-Ausdruck aus fünf Feldern, in UTC: Minute (0 bis 59), Stunde (0 bis 23), Tag des Monats (1 bis 31), Monat (1 bis 12) und Wochentag (0 bis 7, 0 und 7 sind Sonntag). Ein Feld ist `*`, eine Zahl, ein Bereich (`1-5`) oder eine Liste davon (`0,30`), je mit optionaler Schrittweite (`*/15`, `10-50/20`). Namen wie `MON` oder `JAN` und Kürzel wie `@daily` gibt es nicht. Beginnt weder der Tag des Monats noch der Wochentag mit `*`, ist der Job fällig, wenn einer von beiden passt, wie bei `cron`: `0 0 13 * 5` läuft am 13. und an jedem Freitag. Beginnt eines der beiden Felder mit `*`, auch als `*/2`, müssen beide passen.
- Der Cron-Job teilt sich den Namensraum mit den Jobs des Plugins und heißt `<plugin>.<name>`.
- `job` nennt `id`, `name`, `attempt` und `dueAt`, die Fälligkeit, für die er läuft; `ctx` ist derselbe wie bei einem Job.

Ein Zeitplan, der nicht diese Form hat oder nie fällig wird (`0 0 30 2 *`), macht das Plugin ungültig (`invalid_manifest`). Ein seltener Zeitplan ist gültig, wie lang der Abstand zweier Fälligkeiten auch ist: `0 0 29 2 */7`, der 29. Februar an einem Sonntag, wird nach 2088 erst 2128 wieder fällig.

Der Core reiht jede Fälligkeit im Voraus ein: Ein Durchgang schreibt für jeden Cron-Job die nächste Fälligkeit nach dem Jetzt mit `due_at` nach `core.jobs`, und der Job läuft, sobald sie erreicht ist. Je Cron-Job und Fälligkeit gibt es höchstens eine Zeile (`UNIQUE (name, due_at)`); laufen zwei Prozesse gegen dieselbe Datenbank, legt nur einer sie an und nur einer führt sie aus. Von da an ist sie ein Job wie jeder andere, mit Versuchen, Wartezeit, Frist und Dead-Letter.

Dabei schließt der Core an die jüngste Fälligkeit an, die schon in `core.jobs` steht, nicht an das Jetzt. Sind seit ihr Fälligkeiten verstrichen, ohne eingereiht zu werden, weil ein Durchgang länger dauerte als der Abstand zweier Fälligkeiten oder weil keine Instanz lief, reiht er sie nach, höchstens die zehn jüngsten; `dueAt` nennt jeweils die Fälligkeit, für die der Job läuft.

- Solange je Cron-Job nicht mehr als zehn Fälligkeiten zwischen zwei Durchgängen verstreichen, läuft er für jede genau einmal, auch wenn ein Durchgang oder ein Stillstand sie überdeckt.
- Verstreichen mehr, etwa bei `* * * * *` nach einer Stunde Stillstand, läuft er für die eine, die schon eingereiht war, und für die zehn jüngsten; die dazwischen entfallen. Das Log meldet dann einmal die Warnung `cron due times skipped` mit `job` (dem Namen), `latestEnqueuedDueAt`, der Fälligkeit, die schon eingereiht war, und `oldestCaughtUpDueAt`, der ältesten nachgeholten; entfallen sind die Fälligkeiten zwischen den beiden. Ein Cron-Job, der keine auslassen darf, rechnet von `dueAt` aus selbst nach.
- Die Nachgeholten laufen nacheinander, die älteste zuerst, sobald eine Instanz läuft.
- Ein neuer Cron-Job läuft zum ersten Mal zur ersten Fälligkeit nach dem Start, an dem er aktiv wurde, nicht rückwirkend. War er früher schon einmal aktiv und steht noch eine Fälligkeit von damals in `core.jobs`, gilt sie als die jüngste, und er holt bis zu zehn nach.
- Eine bereits eingereihte Fälligkeit bleibt bestehen, wenn sich der Zeitplan ändert, und läuft noch einmal nach dem alten; nachgeholt wird nach dem neuen.
- Eine Wiederholung kann sich mit der nächsten Fälligkeit überschneiden; `dueAt` und `id` unterscheiden die beiden.

#### Operationen aus Jobs und Event-Handlern

Jobs und Event-Handler ändern einen Workspace über Operationen, wie ein Aufrufer über die HTTP-API:

```ts
const note = await ctx.invoke("workbench/reference.createNote", {
	workspace: job.workspace,
	input: { title: "Plan" },
});
```

- Akteur des Aufrufs ist bei einem Job, den eine Operation eingereiht hat, der Akteur, der sie aufrief, bei einem Cron-Job und einem Event-Handler der [Plugin-Service-Account](#plugin-service-accounts) des Plugins. Die Pipeline prüft Mitgliedschaft und Recht dieses Akteurs wie bei jedem Aufruf, ohne Token-Scope, und das Audit nennt ihn als `actor`, mit `apiTokenId` `null`; ein verweigerter Aufruf hinterlässt wie jeder einen Eintrag `denied`, den der Core nach dem Ende des Versuchs schreibt. Lässt sich dieser Eintrag nicht schreiben, steht `denials not audited` mit dem Fehler in `error` im Log, mit `jobId`, `job` und `attempt` des Jobs oder `eventId`, `event` und `subscriber` der Zustellung; der Versuch selbst ist dann schon vermerkt und steht wie sonst als `job failed`, `job dead-lettered`, `event not delivered` oder `event dead-lettered` im Log.
- Die Operation läuft in einem Savepoint der Transaktion des Jobs oder Handlers: Was sie schreibt, wird nur zusammen mit dem erledigten Job oder der gelungenen Zustellung festgeschrieben, und ein Idempotency-Key ist nicht nötig. Danach gilt wieder das Schema des aufrufenden Plugins als `search_path`. Eine Query läuft dabei nicht in einer nur lesenden Transaktion.
- `invoke()` gibt die Ausgabe der Operation zurück. Scheitert sie, wirft es einen `InvokedOperationFailedError` mit `operation`, `code` (etwa `workspace_not_found`, wenn der Akteur keine Mitgliedschaft hat) und `kind`, der Art des Scheiterns wie in den Problem Details (`invalid_input`, `forbidden`, `not_found`, `conflict`, `rejected`, `internal`). Fängt `run` ihn nicht, scheitert der Versuch mit `invoked_operation_failed`. Wiederholt wird er nur, wenn dem Akteur Mitgliedschaft oder Recht fehlt (`code` `workspace_not_found` oder `kind` `forbidden`), sodass er gelingt, sobald der Instanz-Admin die fehlende Rolle vergeben hat, und bei `internal`; nach jedem anderen Scheitern landet der Job sofort im Dead-Letter, weil eine Wiederholung dieselbe Eingabe an dieselbe Operation schickte. Fängt ein Event-Handler ihn nicht, scheitert die Zustellung mit `handler_threw` und wird wie jede gescheiterte wiederholt.
- Nach Ablauf der Frist eines Versuchs lehnt `invoke()` jeden weiteren Aufruf mit `StatementRefusedError` ab.

### Test-Harness

Plugins testen ihre Operationen als „Akteur ruft Operation auf“ gegen ein echtes Postgres (ADR-0011). Das Harness aus `@workbench/core/testing` legt eine eigene Datenbank an, migriert `core` und die Schemas der Plugins, aktiviert die Plugins und ruft Operationen über dieselbe Pipeline auf wie die Instanz:

```ts
import {
	pluginPackageAt,
	startOperationHarness,
} from "@workbench/core/testing";

const harness = await startOperationHarness({
	plugins: [await pluginPackageAt(join(import.meta.dir, ".."))],
});
const workspace = await harness.createWorkspace("Alpha", [
	{ actor: { kind: "user", id: "alice" }, role: "editor" },
]);
const result = await harness.call({
	actor: { kind: "user", id: "alice" },
	workspace,
	operation: "board.renameLabel",
	input: { label: "Urgent" },
});
await harness.stop();
```

`createWorkspace` legt den Workspace mit den genannten Mitgliedschaften an; ein Akteur ohne Mitgliedschaft erhält `workspace_not_found` (siehe [Rechte und Mitgliedschaften](#rechte-und-mitgliedschaften)). Wie `core.grantMembership` macht es nur einen Nutzer zum Mitglied, den es gibt: Ein Nutzer, der nicht in `core.users` steht, lässt `createWorkspace` mit einem `UnknownHarnessUserError` scheitern, ohne den Workspace anzulegen. `await harness.createUser({ id, name })` legt einen Nutzer mit einer UUID als `id` ohne Passwort an und gibt ihn als Akteur zurück. Service-Accounts müssen für `createWorkspace` nicht in der Datenbank stehen. Ein Aufruf kann einen `idempotencyKey` nennen; ohne ihn gilt er als Aufruf ohne Key (siehe [Idempotency-Keys](#idempotency-keys)). Eine Operation auf der Instanz ruft ein Test mit `workspace: null` auf; die Akteure, die dabei Instanz-Admin sind, nennt die Option `instanceAdmins` (ohne Angabe keiner), etwa für `core.createWorkspace` oder `core.defineRole` (siehe [Workspaces, Mitgliedschaften und Rollen verwalten](#workspaces-mitgliedschaften-und-rollen-verwalten)).

`result` ist `{ ok: true, output }` oder `{ ok: false, failure }` mit `code`, `kind`, `detail` und `issues`. Ohne Angabe gibt das Harness eine feste Uhr (`2026-11-26T08:00:00.000Z`), fortlaufende IDs im UUID-Format (`00000000-0000-4000-8000-000000000001`, …), den Audit-Einträgen fortlaufende IDs aus einer eigenen Folge (`00000000-0000-4000-a000-000000000001`, …), sodass eine Mutation die IDs der folgenden Operationen nicht verschiebt, den Events fortlaufende IDs aus einer dritten Folge (`00000000-0000-4000-e000-000000000001`, …), den Jobs aus einer vierten (`00000000-0000-4000-b000-000000000001`, …), den IDs, die Event-Handler ziehen, aus einer fünften (`00000000-0000-4000-c000-000000000001`, …) und denen der Job-Läufe aus einer sechsten (`00000000-0000-4000-d000-000000000001`, …), sodass Zustellung und Jobs die IDs der Operationen nicht verschieben, `random()` = `0.5` und jedem Aufruf eine fortlaufende Correlation-ID (`harness-call-1`, …), unter der die Pipeline loggt; `now`, `newId`, `newAuditEntryId`, `random` und `newCorrelationId` lassen sich als Optionen übergeben; ein übergebenes `newId` erreicht nur die Operationen. Die Frist von `ctx.exec` läuft ohne Angabe nach der echten Zeit ab; mit der Option `execTimer: timer.setTimer` und `const timer = manualTimer()` aus `@workbench/core/testing` löst ein Test sie mit `timer.expire()` aus, nachdem `await timer.set()` gezeigt hat, dass sie läuft (siehe [Binaries im Plugin](#binaries-im-plugin)). Lädt ein Plugin nicht, wirft `startOperationHarness` einen `HarnessStartError` mit dem Ladefehler, außer das Plugin steht in der Option `rejectedPlugins`. `harness.logEntries` enthält die Log-Einträge.

Events stellt das Harness nicht von selbst zu: `await harness.deliverEvents()` ruft die Handler aller fälligen Zustellungen auf und kehrt zurück, wenn jede einmal versucht ist. Eine gescheiterte Zustellung wird erst wieder fällig, wenn die Uhr des Harness (`now`) weiter ist als ihre Wartezeit. Stellt ein Test die Uhr um Tage vor, legt `deliverEvents()` wie die Instanz die Zustellungen in den Dead-Letter, deren Zustellfrist abgelaufen ist, und löscht die Events aus der Outbox, deren Zustellungen alle seit 7 Tagen gelungen oder im Dead-Letter sind. `await harness.redeliverEvents()` stellt jede schon gelungene Zustellung noch einmal zu, wie es die Instanz mindestens einmal darf; ein Test zeigt damit, dass ein Event-Handler eine Wiederholung ohne Wirkung übersteht.

`harness.sql` fragt die Datenbank des Harness ab (`` await harness.sql`SELECT …` ``), für einen Zustand, den keine Operation mehr zeigt, etwa die Daten eines Plugins nach der Bereinigung eines Workspace.

Auch Jobs führt das Harness nicht von selbst aus: `await harness.runJobs()` versucht jeden fälligen Job einmal und kehrt dann zurück. Ein gescheiterter Job wird erst wieder fällig, wenn die Uhr des Harness (`now`) weiter ist als seine Wartezeit; ein Test stellt die Uhr vor, statt zu warten. Für einen Cron-Job reiht der erste Aufruf die nächste Fälligkeit nach der Uhr des Harness ein; ist die Uhr danach bei ihr angekommen, führt der nächste Aufruf ihn aus, auch für die Fälligkeiten, über die der Test die Uhr hinweggestellt hat, höchstens die zehn jüngsten. Stellt ein Test die Uhr um Tage vor, löscht `runJobs()` wie die Instanz erledigte Jobs nach 7 und Jobs im Dead-Letter nach 30 Tagen aus `core.jobs`.

Clients der [Echtzeit-Kanäle](#echtzeit-kanäle) verbindet `harness.connectClient(actor)` ohne WebSocket mit denselben Abos, Presence-Sitzungen und Prüfungen wie die Instanz: `await client.subscribe(workspace, channel)` antwortet mit dem Frame `subscribed` oder `refused`, `await client.enter(workspace, object, { cursor, selection })` mit `presence` oder `presence_refused`, `client.leave(workspace, object)` verlässt das Objekt (eine Operation liest dieselbe Presence über `ctx.realtime.presence`), `await client.openDocument(workspace, object)` öffnet ein [Kollaborations-Dokument](#kollaborations-dokumente) und liefert `{ frame, doc, close }` (`frame` ist `document_opened` oder `document_refused`; Änderungen an `doc` gehen als Updates an die Instanz, Updates anderer Clients kommen in `doc` an), `await client.settled()` wartet, bis die Instanz jeden Frame des Clients verarbeitet, etwa jedes Update gespeichert hat, und `await client.next()` liefert den ältesten noch nicht abgeholten Frame, sobald er da ist. Ein Test mit zwei Clients ruft eine Mutation auf oder betritt dasselbe Objekt und wartet dann auf den Frame beider Clients, statt eine Zeit abzuwarten; ein Entzug wie `core.revokeMembership` zeigt sich als Frame `ended` beziehungsweise `presence_ended`.

Wie die Instanz legt das Harness beim Start jedem Plugin seinen [Plugin-Service-Account](#plugin-service-accounts) an, ohne Mitgliedschaft. Ein Test, in dem ein Cron-Job oder Event-Handler über `ctx.invoke()` einen Workspace ändern soll, liest dessen ID als Instanz-Admin aus `core.listServiceAccounts` und gibt ihm mit `core.grantMembership` eine Rolle.

Das Referenz-Plugin bietet so die Mutation `workbench/reference.createNote` (Eingabe `title`, 1 bis 200 Zeichen nach Entfernen von Leerraum am Rand; der Akteur wird Besitzer der Notiz), die Query `workbench/reference.listNotes` (Eingabe `limit`, 1 bis 100; die neuesten zuerst), die Query `workbench/reference.listNoteTemplates` (Eingabe `{}`; die Vorlagen für Notizen, die andere Plugins dem Extension Point `workbench/reference.noteTemplates` beitragen, je mit `plugin`, `key` und `title`) und die Mutation `workbench/reference.renameNote` (Eingabe `noteId` und `title`; nur der Besitzer benennt eine Notiz um, geprüft über `ctx.auth`, eine Notiz ohne Besitzer aus der Zeit vor `0003_add_holder_to_notes.sql` jeder mit dem Recht), alle auf den Notizen eines Workspaces in `plugin_workbench__reference.notes`. `workbench/reference.createNote` publiziert das Event `workbench/reference.NoteCreated` (Version 1, Payload `noteId`), dessen Definition `noteCreated` im Contract des Plugins liegt (siehe [Events](#events)). Nach jedem `createNote` und `renameNote` schickt es auf dem Kanal `workbench/reference.notes` des Workspace die Nachricht `{"noteId":"…"}` (`NOTES_CHANNEL` und `NotesChanged` im Contract, siehe [Echtzeit-Kanäle](#echtzeit-kanäle)). Auf `core.WorkspaceDeleted` löscht es die Notizen des bereinigten Workspace. `createNote` bindet an jede neue Notiz ein [Kollaborations-Dokument](#kollaborations-dokumente) mit den Rechten `workbench/reference.note.read` zum Lesen und `workbench/reference.note.edit` zum Bearbeiten (ein Betrachter sieht den Inhalt nur lesend), dessen Text `body` (`NOTE_BODY_TEXT` im Contract) der Inhalt der Notiz ist; auf `core.CollabDocumentChanged` schreibt es diesen Text als Projektion in die Spalte `body` der Notiz (Migration `0004_add_body_to_notes.sql`). Notizen von vor dieser Migration haben kein Dokument. Seine Tests in `packages/plugin-reference/src/operations.test.ts`, `live-updates.test.ts` und `note-bodies.test.ts` zeigen das Harness im Einsatz.

### HTTP-API

Jede Operation des Cores und der aktiven Plugins ist per HTTP erreichbar, als dünner Adapter auf dieselbe Pipeline (ADR-0013):

```sh
curl -X POST "http://127.0.0.1:3000/api/workspaces/$WORKSPACE/operations/workbench/reference.createNote" \
	-H "Authorization: Bearer $TOKEN" \
	-d '{"title":"Plan"}'
```

- Der Pfad ist `POST /api/workspaces/{workspace}/operations/{operation}`, auch für eine Query, für eine Operation auf der Instanz `POST /api/operations/{operation}` (siehe [Workspaces, Mitgliedschaften und Rollen verwalten](#workspaces-mitgliedschaften-und-rollen-verwalten)). `{operation}` ist der Name der Operation, bei einer Operation eines Plugins samt dem `/` seiner ID, etwa `/api/workspaces/{workspace}/operations/workbench/reference.createNote` (ADR-0043). Der Body ist die Eingabe als JSON, höchstens 1 MiB (1048576 Bytes); die Antwort 200 enthält die Ausgabe der Operation. Eine andere Methode auf diesem Pfad beantwortet die API vor der Prüfung des Tokens mit 405 und `Allow: POST`, als Problem Details mit `code` `method_not_allowed`.
- `GET /api/plugins` listet die aktiven Plugins in der Reihenfolge ihrer Aktivierung. Hat ein Plugin einen Client-Teil in seinem Artefakt, trägt es unter `client` dessen Katalog (Texte je Sprache, beschränkt auf Titel von Views und Commands und Beschriftungen von Settings, dazu Views, Commands, Beiträge zu Regionen, Settings und ob es ein Layout stellt) unter `chunk` den Pfad des Chunks mit seinem Code und unter `stylesheet` den Pfad seines Stylesheets, beide unter `/plugins/`; die Shell zeigt so Navigation, Command-Palette und Settings, ohne Code eines Plugins zu laden, und lädt den Chunk erst bei Bedarf (ADR-0056): `{"plugins":[{"name":"workbench/default-layout","client":{"catalog":{"messages":{"en":{},"de":{}},"views":[],"commands":[],"contributions":[],"settings":[],"layout":true},"chunk":"/plugins/3f9a0c1d2e4b5a67/index-3k1v.js","stylesheet":"/plugins/3f9a0c1d2e4b5a67/styles-8d2e.css"}},{"name":"workbench/tasks"}]}`. Ohne Client-Teil im Artefakt fehlt `client`. Er braucht ein API-Token oder eine Session; eine andere Methode beantwortet die API vor der Prüfung mit 405 und `Allow: GET` (`method_not_allowed`).
- `GET /api/operations` listet die Operationen des Cores und der aktiven Plugins, nach den Codepoints des Namens sortiert (Großbuchstaben vor Kleinbuchstaben, unabhängig von der Locale), je mit Namen und Art: `{"operations":[{"name":"workbench/reference.createNote","kind":"mutation"}, …]}`. Er braucht wie jeder Aufruf ein API-Token; eine andere Methode beantwortet die API vor der Prüfung des Tokens mit 405 und `Allow: GET` (`method_not_allowed`).
- `GET /api/workspaces/{workspace}/operations` listet in derselben Form und Reihenfolge nur die Operationen auf dem Workspace, die der Aufrufer dort aufrufen darf, nach denselben Regeln wie ein Aufruf: Mitgliedschaft, Recht der Rolle (auch einer eigenen Rolle), Token-Scope, für `core.grantMembership` und `core.revokeMembership` der Instanz-Admin. Die Shell blendet damit Commands aus, deren Operation der Nutzer nicht ausführen darf (ADR-0037). Ohne Mitgliedschaft und für einen Workspace, den es nicht gibt, antwortet sie gleich mit 404 `workspace_not_found`, eine ID, die keine UUID ist, mit 400 `invalid_workspace_id`. Die Liste hinterlässt keinen Audit-Eintrag. Sie braucht ein API-Token oder eine Session; eine andere Methode beantwortet die API vor der Prüfung mit 405 und `Allow: GET` (`method_not_allowed`).
- Jeder Aufruf braucht ein API-Token als `Authorization: Bearer <token>`; das Schema `Bearer` gilt in beliebiger Groß- und Kleinschreibung (RFC 9110). Fehlt es, steht es in einem anderen Schema, ist es unbekannt, abgelaufen oder widerrufen oder ist sein Service-Account deaktiviert, antwortet die API mit 401 und `WWW-Authenticate: Bearer`, als Problem Details mit `code` `unauthenticated`. Die Antwort sagt nicht, welcher Fall vorlag; das Log nennt ihn im Eintrag `request not authenticated` mit `reason` (`missing_token`, `unknown_token`, `expired_token`, `revoked_token`, `deactivated_service_account`). Der Akteur des Aufrufs ist der Service-Account des Tokens.
- Statt eines Tokens trägt der Aufruf eines Nutzers das Session-Cookie seiner Anmeldung und, außer bei `GET`, deren CSRF-Token im Header `X-CSRF-Token` (siehe [Anmelden mit lokalem Passwort](#anmelden-mit-lokalem-passwort)); trägt er beides, gilt das Token. Der Akteur ist der Nutzer der Session, ein Audit-Eintrag nennt `apiTokenId` `null`. Ist die Session unbekannt oder abgelaufen, antwortet die API mit 401 (`unauthenticated`, im Log `reason` `unknown_session` oder `expired_session`, für einen deaktivierten Nutzer `deactivated_user`) und löscht das Cookie per `Set-Cookie` mit `Max-Age=0`; fehlt das CSRF-Token oder ist es falsch, mit 403 (`invalid_csrf_token`) und dem Log-Eintrag `request refused` mit `reason` `invalid_csrf_token`, und die Operation läuft nicht. Der MCP-Endpunkt nimmt nur API-Tokens an.
- Den Idempotency-Key einer Mutation nennt der Header `Idempotency-Key` (siehe [Idempotency-Keys](#idempotency-keys)), als Text (`Idempotency-Key: retry-1`) oder als String der Structured Fields nach RFC 9651 in Anführungszeichen (`Idempotency-Key: "retry-1"`), wie im Entwurf der IETF; beide nennen denselben Key. Weil ein Key kein Komma enthält, scheitert eine Mutation mit einem doppelt geschickten Header mit `invalid_idempotency_key`: Der Server sieht zwei Header als einen Wert, durch `, ` getrennt. Eine Wiederholung antwortet mit 200 und demselben Body wie der erste Aufruf. Eine Query beachtet den Header nicht.
- Jede Datenbankanweisung einer Anfrage darf höchstens 60 s dauern (`statement_timeout`); dauert sie länger, scheitert die Anfrage.
- Jedes Scheitern kommt als Problem Details mit `Content-Type: application/problem+json` und der Korrelations-ID in `correlationId`, mit dem Status nach der Art (siehe [Aufruf einer Operation](#aufruf-einer-operation)). Ein interner Fehler nennt nur `internal_error` und eine neutrale Meldung, nie Stacktrace, Pfad oder Query; die Details stehen unter derselben Korrelations-ID im Log.

| Code                            | Status | Bedeutung                                                                                                                                                        |
| ------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unauthenticated`               | 401    | Kein gültiges API-Token und keine gültige Session.                                                                                                               |
| `invalid_credentials`           | 401    | Name oder Passwort einer Anmeldung sind falsch; ein unbekannter Name erhält dieselbe Antwort wie ein falsches Passwort.                                          |
| `invalid_csrf_token`            | 403    | Ein Aufruf mit Session-Cookie außer `GET` trägt nicht das CSRF-Token der Session in `X-CSRF-Token`.                                                              |
| `foreign_origin`                | 403    | Ein WebSocket auf `/api/realtime` mit Session-Cookie kommt nicht von einer Seite der Instanz selbst.                                                             |
| `websocket_required`            | 400    | Eine Anfrage auf `/api/realtime` ist kein WebSocket-Upgrade.                                                                                                     |
| `login_throttled`               | 429    | Zu viele gescheiterte Anmeldungen mit diesem Namen; `Retry-After` nennt die Sekunden bis zum nächsten Versuch.                                                   |
| `unsupported_media_type`        | 415    | Eine Anmeldung oder Einlösung einer Einladung ohne `Content-Type: application/json`.                                                                             |
| `invalid_oidc_response`         | 400    | Die Rückkehr vom OIDC-Provider gehört nicht zum Login-Cookie des Browsers, oder ihr ID-Token ist nicht vertrauenswürdig.                                         |
| `oidc_user_name_taken`          | 409    | Die erste Anmeldung einer OIDC-Identität fand den Namen aus ihren Claims schon bei einem anderen Nutzer.                                                         |
| `oidc_user_name_missing`        | 422    | Die erste Anmeldung einer OIDC-Identität fand in `preferred_username`, `email` und `sub` keinen gültigen Namen.                                                  |
| `oidc_provider_failed`          | 502    | Der OIDC-Provider war nicht erreichbar oder lehnte die Anmeldung ab.                                                                                             |
| `invalid_invitation`            | 401    | Das Token der Einlösung nennt keine Einladung, oder diese ist eingelöst, widerrufen oder abgelaufen; die Antwort sagt nicht, welches.                            |
| `user_name_taken`               | 409    | Die Einlösung einer Einladung nennt einen Namen, den schon ein anderer Nutzer hat.                                                                               |
| `redemption_throttled`          | 429    | Zu viele Einlösungen dieser Einladung; `Retry-After` nennt die Sekunden bis zum nächsten Versuch.                                                                |
| `invalid_input`                 | 400    | Der Body ist kein JSON, oder die Eingabe passt nicht zum Eingabe-Schema.                                                                                         |
| `route_not_found`               | 404    | Weder Methode noch Pfad passen zu einer Route.                                                                                                                   |
| `method_not_allowed`            | 405    | Der Pfad einer Operation oder der MCP-Endpunkt mit anderer Methode als `POST`, die Listen der Operationen und Plugins und `/api/realtime` mit anderer als `GET`. |
| `malformed_path`                | 400    | Der Pfad enthält eine ungültige Prozent-Kodierung.                                                                                                               |
| `invalid_workspace_id`          | 400    | Der Workspace im Pfad oder im Argument `workspace` eines MCP-Tools ist keine UUID.                                                                               |
| `workspace_not_found`           | 404    | Kein Workspace hat diese UUID, der Service-Account des Tokens hat keine Mitgliedschaft in ihm, oder der Scope des Tokens nennt ihn nicht.                        |
| `operation_outside_token_scope` | 403    | Der Scope des Tokens nennt die Operation nicht.                                                                                                                  |
| `instance_outside_token_scope`  | 403    | Das Token ist auf Workspaces beschränkt, die Operation läuft auf der Instanz.                                                                                    |
| `missing_right`                 | 403    | Die Rolle der Mitgliedschaft hat das Recht der Operation nicht.                                                                                                  |
| `object_not_found`              | 404    | Die Operation fand das Objekt nicht oder in einem anderen Workspace.                                                                                             |
| `not_object_holder`             | 403    | Das Objekt gehört einem anderen Akteur.                                                                                                                          |
| `not_instance_admin`            | 403    | Der Service-Account des Tokens ist kein Instanz-Admin.                                                                                                           |
| `workspace_required`            | 400    | Eine Operation auf einem Workspace kam über den Pfad der Instanz.                                                                                                |
| `workspace_not_expected`        | 400    | Eine Operation auf der Instanz kam über den Pfad eines Workspace oder als MCP-Tool mit `workspace`.                                                              |
| `unknown_operation`             | 404    | Weder der Core noch ein aktives Plugin hat eine Operation dieses Namens.                                                                                         |
| `body_too_large`                | 413    | Der Body ist größer als 1 MiB.                                                                                                                                   |
| `invalid_idempotency_key`       | 400    | Der Header `Idempotency-Key` hat nicht 1 bis 255 sichtbare ASCII-Zeichen oder Leerzeichen ohne Komma, oder er kam mehrfach.                                      |
| `idempotency_key_reused`        | 422    | Der Idempotency-Key kam schon mit einer anderen Operation, einem anderen Workspace oder einem anderen Body.                                                      |
| `instance_not_ready`            | 503    | Die Instanz startet noch oder ihr Start ist gescheitert.                                                                                                         |
| `internal_error`                | 500    | Die Anfrage scheiterte aus einem internen Grund.                                                                                                                 |

#### Service-Account und API-Token anlegen

Den ersten Service-Account samt API-Token legt der Betreiber im Container an:

```sh
bun run create-service-account --name "deploy agent" --valid-days 90
```

Das Kommando liest dieselben Umgebungsvariablen wie die Instanz (mindestens `DATABASE_URL` oder `DATABASE_URL_FILE` und `SECRETS_KEY` oder `SECRETS_KEY_FILE`), migriert bei Bedarf das Schema `core`, legt den Service-Account an und schreibt eine JSON-Zeile auf die Standardausgabe:

```json
{
	"serviceAccount": "7d4b…",
	"token": "wbt_…",
	"expiresAt": "2027-02-25T08:00:00.000Z"
}
```

- `--name` ist 1 bis 200 Zeichen lang (nach Entfernen von Leerraum am Rand), `--valid-days` eine ganze Zahl von 1 bis 3650; das Token gilt bis `expiresAt`, ausschließlich. Jede Datenbankanweisung des Kommandos darf höchstens 60 s dauern.
- Der Klartext des Tokens erscheint nur in dieser Ausgabe. Die Instanz speichert nur seinen SHA-256-Hash (ADR-0012); ein verlorenes Token lässt sich nicht wieder anzeigen, sondern nur neu anlegen.
- Fehlt eine Option, ist ein Wert ungültig oder ist eine Option unbekannt, endet das Kommando mit Exit-Code 1 und der Zeile `usage: create-service-account …` auf der Standardfehlerausgabe. Scheitert die Datenbank, endet es mit Exit-Code 1 und dem Log-Eintrag `service account not created` mit `reason` (`core_schema_not_migrated` oder `database_failed`) auf der Standardfehlerausgabe.

Der Service-Account hat zunächst keine Mitgliedschaft und damit Zugriff auf keinen Workspace; eine gibt ihm der Instanz-Admin mit `core.grantMembership`. Den ersten Instanz-Admin legt der Betreiber so an und nennt seine ID danach in `INSTANCE_ADMIN_SERVICE_ACCOUNTS` (siehe [Workspaces, Mitgliedschaften und Rollen verwalten](#workspaces-mitgliedschaften-und-rollen-verwalten)). Jeden weiteren Service-Account legt der Instanz-Admin ohne Zugriff auf den Container mit `core.createServiceAccount` an (siehe [Service-Accounts verwalten](#service-accounts-verwalten)). Das Token des Kommandos hat keinen Scope; weitere Tokens mit Scope legt der Service-Account selbst mit `core.createApiToken` an und widerruft sie mit `core.revokeApiToken` (siehe [API-Tokens verwalten](#api-tokens-verwalten)).

#### Nutzer anlegen

Einen Nutzer mit lokalem Passwort legt der Betreiber im Container an. Das Passwort liest das Kommando von der Standardeingabe bis zu ihrem Ende, ohne einen abschließenden Zeilenumbruch, damit es weder in der Prozessliste noch in der Shell-History steht:

```sh
bun run --silent create-user --name admin < admin-password
```

Das Kommando liest dieselben Umgebungsvariablen wie die Instanz, migriert bei Bedarf das Schema `core`, legt den Nutzer an und schreibt eine JSON-Zeile auf die Standardausgabe:

```json
{ "user": "51c2…" }
```

- `--name` ist 1 bis 200 Zeichen lang (nach Entfernen von Leerraum am Rand) und eindeutig; die Anmeldung entfernt Leerraum am Rand genauso. Das Passwort hat 15 bis 256 Zeichen (NIST SP 800-63B-4 für ein Passwort als einzigen Faktor).
- Die Instanz speichert nur den Argon2id-Hash des Passworts (`Bun.password`, 64 MiB, 2 Durchläufe, mit eigenem Salz); `core.users` lehnt per `CHECK` jeden anderen Wert ab.
- Fehlt `--name` oder ist eine Option unbekannt, endet das Kommando mit Exit-Code 1 und der Zeile `usage: create-user …`, ist das Passwort zu kurz oder zu lang, mit der Zeile `the password must have 15 to 256 characters`, beides auf der Standardfehlerausgabe. Hat schon ein Nutzer den Namen oder scheitert die Datenbank, endet es mit Exit-Code 1 und dem Log-Eintrag `user not created` mit `reason` (`name_taken`, `core_schema_not_migrated` oder `database_failed`). Ist die Konfiguration ungültig, etwa ohne `DATABASE_URL`, endet es mit Exit-Code 1 und dem Log-Eintrag `invalid configuration, not creating a user` mit `issues`, die je Befund die Variable nennen, nie ihren Wert.

Der Nutzer hat zunächst keine Mitgliedschaft; eine gibt ihm der Instanz-Admin mit `core.grantMembership` und `"actor":{"kind":"user","id":"…"}`. Den ersten Instanz-Admin nennt der Betreiber danach in `INSTANCE_ADMIN_USERS`. Ändern, deaktivieren oder löschen lässt sich ein Nutzer noch nicht, und API-Tokens hält nur ein Service-Account (`core.createApiToken` antwortet einem Nutzer mit `core.not_a_service_account`).

#### Anmelden mit lokalem Passwort

Ein Nutzer meldet sich mit Namen und Passwort an und erhält eine Session (ADR-0025):

```sh
curl -si -X POST http://127.0.0.1:3000/api/session -H 'Content-Type: application/json' -d '{"name":"admin","password":"…"}'
```

```json
{
	"user": { "id": "51c2…", "name": "admin" },
	"isInstanceAdmin": true,
	"csrfToken": "q3Jf…",
	"expiresAt": "2026-11-27T20:30:00.000Z"
}
```

- `isInstanceAdmin` sagt, ob der Nutzer in `INSTANCE_ADMIN_USERS` steht; die Shell bietet nur dann die [Plugin-Verwaltung](#plugin-verwaltung) an. Es ändert kein Recht: Jede Operation prüft den Akteur selbst.
- Die Antwort 200 setzt das Session-Cookie `__Host-workbench-session` mit `Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/` und `Max-Age=43200`. Eine Session gilt 12 Stunden ab der Anmeldung, bis `expiresAt` ausschließlich, und verlängert sich nicht. Ein Browser sendet ein `Secure`-Cookie nur über HTTPS oder an `localhost`, deshalb gehört die Instanz hinter einen Reverse Proxy mit TLS.
- Jeder Aufruf mit dem Cookie außer `GET` braucht `csrfToken` im Header `X-CSRF-Token`. `GET /api/session` nennt Nutzer, `isInstanceAdmin`, CSRF-Token und `expiresAt` der Session erneut, etwa nach dem Neuladen eines Clients; ohne gültige Session antwortet es mit 401 (`unauthenticated`, im Log `reason` `missing_session`, `unknown_session`, `expired_session` oder `deactivated_user`); trug die Anfrage ein Cookie, löscht die Antwort es (`Max-Age=0`), damit der Browser es nicht weiter sendet. `DELETE /api/session` mit CSRF-Token beendet die Session, antwortet mit 204, löscht das Cookie (`Max-Age=0`) und loggt `user logged out` mit `user`. Eine andere Methode beantwortet der Pfad mit 405 und `Allow: GET, POST, DELETE`.
- Die Anmeldung verlangt `Content-Type: application/json` (sonst 415 `unsupported_media_type`), damit kein Formular einer fremden Seite einen Browser in eine Session des Angreifers anmeldet; ein Body, der nicht `name` (1 bis 200 Zeichen nach Entfernen von Leerraum am Rand, wie beim Anlegen, ohne NUL-Zeichen) und `password` (1 bis 256 Zeichen) als Strings nennt, scheitert mit 400 `invalid_input`.
- Ein falsches Passwort und ein Name, den kein Nutzer hat, ergeben dieselbe Antwort 401 `invalid_credentials`, ohne Cookie; auch für einen unbekannten Namen prüft die Instanz ein Passwort gegen einen Argon2id-Hash, damit die Antwortzeit ihn nicht verrät. Ebenso ein deaktivierter Nutzer mit richtigem Passwort; erst nach der Prüfung des Passworts verrät das Log, dass er deaktiviert ist. Das Log nennt den Fall im Eintrag `login failed` (Stufe `warn`) mit `reason` (`unknown_user`, `wrong_password`, `deactivated_user`, `throttled` oder `too_many_password_checks`) und, wenn es den Nutzer gibt, `user`; eine gelungene Anmeldung loggt `user logged in` mit `user`. Weder Log noch Audit nennen Passwort oder versuchten Namen.
- Rate Limit: Je Name zählt die Instanz die Versuche in einem Fenster von 15 Minuten ab dem ersten. Nach 5 Versuchen ohne Erfolg lehnt sie jeden weiteren dieses Namens bis zum Ende des Fensters mit 429 `login_throttled` und `Retry-After` (Sekunden) ab, auch mit richtigem Passwort und ohne das Passwort zu prüfen, für einen unbekannten Namen wie für einen bekannten. Gleichzeitige Versuche zählen einzeln, sodass auch dann nie mehr als 5 das Passwort prüfen. Eine gelungene Anmeldung setzt den Zähler ihres Namens zurück. Das Limit gilt je Name, nicht je Client: Wer viele Namen mit einem Passwort probiert, bremst es nicht. `core.login_throttles` speichert den Namen nur als SHA-256-Hash (`name_hash`, hex), nie im Klartext.
- Ein Prozess prüft oder hasht höchstens 4 Passwörter zugleich, für Anmeldungen und [Einlösungen von Einladungen](#über-eine-einladung-beitreten) zusammen; höchstens 64 weitere warten auf eine freie Prüfung. Jede darüber hinaus lehnt er ab, ohne das Passwort zu prüfen, mit 503 `too_many_password_checks` und `Retry-After: 1`, und loggt `login failed` mit `reason` `too_many_password_checks` (und `user`, wenn es den Nutzer gibt). Sie zählt im Rate Limit ihres Namens, hinterlässt aber keinen Audit-Eintrag.
- Jede Anmeldung und jede gescheiterte hinterlässt einen Audit-Eintrag (siehe [Audit](#audit)), außer einer wegen `too_many_password_checks` abgelehnten.
- Abgelaufene Sessions löscht der Cron-Job des Cores `core.removeExpiredSessions`, Zähler, deren Fenster vorbei ist, `core.removeElapsedLoginThrottles`, beide alle fünf Minuten (`*/5 * * * *`) und höchstens 10 000 je Lauf. Eine abgelaufene Session gilt schon vorher nicht mehr. `core.sessions` speichert nur den SHA-256-Hash des Session-Tokens (`wbs_…`); das CSRF-Token leitet die Instanz aus dem Session-Token ab und speichert es nicht.

#### Anmelden über den OIDC-Provider

Mit OIDC-Konfiguration (siehe [Umgebungsvariablen](#umgebungsvariablen)) meldet sich ein Nutzer im Browser über den OIDC-Provider an und erhält dieselbe Session wie mit lokalem Passwort (ADR-0026). Beim Provider registriert der Betreiber die Instanz als vertraulichen Client mit dem Code-Flow, `client_secret_basic` und genau der Rückkehr-URL aus `OIDC_REDIRECT_URL`.

- `GET /api/session/oidc` leitet mit 303 zum Provider und setzt das Login-Cookie `__Host-workbench-oidc-login` (`Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, `Max-Age=600`), das State, Nonce und PKCE-Verifier des Logins trägt. Ist der Provider nicht erreichbar oder seine Discovery ungültig, antwortet es mit 502 `oidc_provider_failed` und loggt `oidc provider failed` mit `reason` (`provider_unreachable` oder `provider_error`); der nächste Login versucht die Discovery erneut. Jeder Aufruf des Providers hat eine Frist von 10 Sekunden.
- Der Provider schickt den Browser zu `GET /api/session/oidc/callback` zurück. Gehört der State nicht zum Login-Cookie oder fehlt das Cookie, antwortet die Instanz mit 400 `invalid_oidc_response`, ohne den Provider zu fragen; ebenso, wenn Nonce, Signatur, Aussteller, Audience oder Fristen des ID-Tokens nicht stimmen. Das Log nennt `login failed` mit `reason` `invalid_state` oder `invalid_token_response`. Lehnt der Provider ab (etwa `error=access_denied`) oder ist er nicht erreichbar, antwortet sie mit 502 `oidc_provider_failed`. Jede Antwort löscht das Login-Cookie.
- Ist der OIDC-Identität (Aussteller aus `OIDC_ISSUER`, Subject `sub` des ID-Tokens) ein Nutzer zugeordnet, öffnet die Instanz eine Session, setzt das Session-Cookie wie `POST /api/session`, loggt `user logged in` mit `user` und leitet mit 303 auf `/`. Das CSRF-Token nennt danach `GET /api/session`.
- Ist ihr kein Nutzer zugeordnet, legt die Instanz bei dieser ersten Anmeldung einen Nutzer ohne lokales Passwort an, ordnet ihm die OIDC-Identität zu und öffnet seine Session, alles in einer Transaktion; sie loggt `user created` und `user logged in`, beide mit `user`. Jeder, der sich beim Provider anmelden kann, erhält so einen Nutzer. Der Name ist der erste gültige (1 bis 200 Zeichen nach Entfernen von Leerraum am Rand, ohne NUL-Zeichen, wie bei `create-user`) aus den Claims `preferred_username`, `email` und `sub` des ID-Tokens; die Instanz fragt dafür die Scopes `openid profile email` an. Hat schon ein anderer Nutzer den Namen, antwortet sie mit 409 `oidc_user_name_taken`, legt nichts an, ordnet die OIDC-Identität nicht dem anderen Nutzer zu und loggt `login failed` mit `reason` `user_name_taken`; der Betreiber kann sie diesem mit `link-oidc-identity` zuordnen (siehe unten). Ist keiner der Claims ein gültiger Name, antwortet sie mit 422 `oidc_user_name_missing` und loggt `login failed` mit `reason` `no_user_name`. Melden sich zwei Browser zugleich zum ersten Mal mit derselben OIDC-Identität an, entsteht ein Nutzer, und beide erhalten seine Session. Spätere Änderungen der Claims beim Provider ändern den Namen nicht.
- Ist der zugeordnete Nutzer deaktiviert, antwortet die Instanz mit 403 `user_deactivated`, öffnet keine Session und loggt `login failed` mit `reason` `deactivated_user` und `user`.
- Ein Nutzer ohne lokales Passwort meldet sich mit `POST /api/session` nicht an: Jedes Passwort ergibt 401 `invalid_credentials` mit derselben Prüfzeit wie ein falsches, im Log und Audit `wrong_password`.
- Ohne OIDC-Konfiguration antworten beide Pfade mit 404 `route_not_found`, und nur der lokale Login ist aktiv. Eine andere Methode als `GET` beantworten sie mit 405 und `Allow: GET`.
- Die Tokens des Providers speichert die Instanz nicht; die Session gilt 12 Stunden wie jede. Die Abmeldung beendet nur die Session der Instanz, nicht die beim Provider. Die Anmeldung über den Provider hat kein Rate Limit, weil sie kein Passwort prüft.

Eine OIDC-Identität ordnet der Betreiber einem bestehenden Nutzer im Container zu, etwa einem aus `create-user` oder einem, dessen Name die erste Anmeldung schon besetzt fand:

```sh
bun run --silent link-oidc-identity --user 51c2… --subject 248289761001
```

Das Kommando liest dieselben Umgebungsvariablen wie die Instanz, migriert bei Bedarf das Schema `core`, speichert die Zuordnung mit dem Aussteller aus `OIDC_ISSUER` in `core.oidc_identities` und schreibt `{"user":"51c2…","subject":"248289761001"}` auf die Standardausgabe. Ein Nutzer hat je Aussteller höchstens eine OIDC-Identität; dieselbe Zuordnung noch einmal gelingt. Fehlt `--user` (eine UUID) oder `--subject` (1 bis 255 Zeichen), endet es mit Exit-Code 1 und `usage: link-oidc-identity …`; sonst mit Exit-Code 1 und dem Log-Eintrag `oidc identity not linked` mit `reason`: `oidc_not_configured`, `unknown_user`, `identity_linked_already` (ein anderer Nutzer hat das Subject), `user_linked_already` (der Nutzer hat beim Aussteller schon ein anderes; trifft beides zu, nennt es `identity_linked_already`), `core_schema_not_migrated` oder `database_failed`. Ist die Konfiguration ungültig, loggt es `invalid configuration, not linking an oidc identity`.

#### Über eine Einladung beitreten

Wer das Token einer Einladung (siehe [Einladungen](#einladungen)) erhalten hat, löst es mit dem Namen und dem lokalen Passwort seines neuen Nutzers ein und ist danach angemeldet (ADR-0027):

```sh
curl -si -X POST http://127.0.0.1:3000/api/session/invitation -H 'Content-Type: application/json' -d '{"token":"wbi_…","name":"carol","password":"…"}'
```

- Die Antwort 200 hat denselben Body und dasselbe Session-Cookie wie `POST /api/session`. In einer Transaktion legt die Instanz den Nutzer mit dem Argon2id-Hash des Passworts an, vergibt ihm die Mitgliedschaft der Einladung, markiert die Einladung als eingelöst und öffnet seine Session; sie loggt `user created` und `user logged in`, beide mit `user`, und das Audit nennt `user_created` vor `logged_in`.
- Der Body nennt `token` (1 bis 200 Zeichen), `name` (wie bei `create-user`) und `password` (15 bis 256 Zeichen); sonst 400 `invalid_input`. Ohne `Content-Type: application/json` antwortet die Instanz mit 415 `unsupported_media_type`, mit einer anderen Methode als `POST` mit 405 und `Allow: POST`.
- Nennt das Token keine Einladung, ist sie eingelöst, widerrufen oder abgelaufen oder liegt ihr Workspace im [Papierkorb](#workspaces-mitgliedschaften-und-rollen-verwalten), antwortet die Instanz mit 401 `invalid_invitation`, ohne Cookie und ohne zu sagen, welcher Fall vorlag; das Log nennt ihn im Eintrag `login failed` mit `reason` (`unknown_invitation`, `invitation_redeemed`, `invitation_revoked`, `invitation_expired` oder `workspace_not_found`), das Audit `login_failed` mit `invalid_invitation`. Ein Token prüft die Instanz, bevor sie das Passwort hasht.
- Hat schon ein anderer Nutzer den Namen, antwortet sie mit 409 `user_name_taken`, legt nichts an und loggt `login failed` mit `reason` `user_name_taken`; die Einladung bleibt einlösbar, etwa mit einem anderen Namen.
- Jede Einladung legt höchstens einen Nutzer an: Die Einlösung sperrt die Zeile der Einladung bis zum Ende ihrer Transaktion, sodass von zwei gleichzeitigen Einlösungen desselben Tokens eine gelingt und die andere mit 401 `invalid_invitation` (`invitation_redeemed`) scheitert.
- Das Passwort hasht die Instanz unter derselben Grenze wie die Prüfungen der Anmeldung (siehe [Anmelden mit lokalem Passwort](#anmelden-mit-lokalem-passwort)): Ist sie erreicht, antwortet sie mit 503 `too_many_password_checks` und `Retry-After: 1`, ohne zu hashen, und loggt `login failed` mit `reason` `too_many_password_checks`, ohne Audit-Eintrag.
- Rate Limit: Je Einladung zählt die Instanz die Einlösungen in einem Fenster von 15 Minuten ab der ersten. Ab der sechsten im Fenster antwortet sie bis zu dessen Ende mit 429 `redemption_throttled` und `Retry-After` (Sekunden), ohne das Passwort zu hashen, und loggt `login failed` mit `reason` `redemption_throttled`; das Audit nennt `login_failed` mit `throttled`. Es zählt jede Einlösung einer einlösbaren Einladung, auch eine mit besetztem Namen; Fenster und Zähler stehen in `core.invitations` (`redemption_window_started_at`, `redemption_attempts`).
- Der neue Nutzer meldet sich danach mit `POST /api/session` an.

#### API-Vertrag

`docs/openapi.json` beschreibt die HTTP-API als OpenAPI 3.1, erzeugt aus den Operationen des Cores und aller Plugin-Pakete im Repository:

```sh
bun run openapi
```

Die Liste der Operationen erscheint als `listOperations`, die der auf einem Workspace aufrufbaren als `listExecutableOperations` mit dem Parameter `workspace`. Jede Operation erscheint mit ihrem Namen als `operationId`, Ein- und Ausgabe-Schema als JSON Schema und Problem Details für jedes Scheitern. Eine Operation auf der Instanz erscheint unter `/api/operations/{operation}`, ohne Parameter `workspace`. Die Antworten 403 und 404 nennen die Codes einer Verweigerung in `code` als `enum`: jede Operation auf einem Workspace 404 `workspace_not_found` und 403 `missing_right` und `operation_outside_token_scope`, eine des Instanz-Admins statt `missing_right` 403 `not_instance_admin`, eine Operation mit `target` `object` dazu 403 `not_object_holder` und 404 `object_not_found`; eine Operation auf der Instanz nennt 403 `instance_outside_token_scope` und `operation_outside_token_scope`, eine des Instanz-Admins dazu `not_instance_admin`. `core.createApiToken`, `core.createServiceAccountApiToken` und `core.createInvitation` nennen keinen Header `Idempotency-Key`. Jede Operation und die Liste der Operationen nennen die Sicherheitsschemas `apiToken` (Bearer-Token) und `session` (das Cookie `__Host-workbench-session`); jede Operation nennt dazu den Header `X-CSRF-Token` und in 403 den Code `invalid_csrf_token`. Der Header steht als optional da, weil OpenAPI einen Header nicht an ein Sicherheitsschema binden kann; mit dem Session-Cookie ist er Pflicht, mit einem Bearer-Token entfällt er. Anmelden, Session und Abmelden erscheinen unter `/api/session` als `logIn` (ohne Sicherheitsschema), `showSession` und `logOut` (Sicherheitsschema `session`, das Cookie `__Host-workbench-session`), die Einlösung einer Einladung als `redeemInvitation` unter `/api/session/invitation` (ohne Sicherheitsschema), die Anmeldung über den OIDC-Provider als `startOidcLogin` unter `/api/session/oidc` und `completeOidcLogin` unter `/api/session/oidc/callback`, beide ohne Sicherheitsschema. Die Schemas kommen aus [Standard JSON Schema](https://standardschema.dev) (`~standard.jsonSchema`, etwa von zod 4); ein Schema ohne diese Erweiterung erscheint als `{}`. `bun run check` scheitert, wenn die Datei nicht zu den Operationen passt; dann `bun run openapi` ausführen und das Ergebnis committen.

### Echtzeit-Kanäle

Ein Plugin schickt Clients Nachrichten über Kanäle, ohne dass diese neu laden; der Core lässt nur Mitglieder des Workspace zu (ADR-0051). Ein Kanal gehört einem Plugin und einem Workspace und heißt `<plugin>.<name>`, etwa `workbench/reference.notes`. Eine Mutation publiziert in `execute`:

```ts
await ctx.realtime.publish("notes", { noteId: created.id });
```

- Der Name besteht aus Kleinbuchstaben und Ziffern mit einzelnen `-`, `.` oder `_` dazwischen, höchstens 100 Zeichen; der Core setzt die Plugin-ID davor, ein Plugin publiziert also nur auf seinen eigenen Kanälen und immer im Workspace des Aufrufs. Die Payload ist ein JSON-Wert.
- Der Core schreibt die Nachricht als Postgres-Notification in die Transaktion der Mutation: Postgres stellt sie erst nach dem Festschreiben zu, eine zurückgerollte Mutation (auch nur ihr Savepoint, etwa ein gescheiterter Aufruf aus einem Event-Handler) schickt nichts. Dieselbe Payload auf demselben Kanal zweimal in einer Mutation kommt einmal an.
- Eine Nachricht erreicht jeden Client, der den Kanal in diesem Moment abonniert hat, höchstens einmal; der Core speichert sie nicht. Ein Client lädt deshalb den Stand, nachdem sein Abo bestätigt ist, und nimmt eine Nachricht als Anlass, neu zu laden. Die Payload nennt IDs, keine Objekte.
- `publish` wirft, und die Mutation scheitert mit `internal_error` (`execute_threw` im Log), wenn der Name ungültig ist (`InvalidChannelNameError`), die Nachricht samt Workspace und Kanal als JSON mehr als 7999 Bytes hat (`RealtimeMessageTooLargeError`, die Grenze einer Postgres-Notification) oder eine Query publiziert (`RealtimePublishedByQueryError`).

Ein Client öffnet einen WebSocket auf `GET /api/realtime`, mit einem API-Token als `Authorization: Bearer <token>` oder, im Browser, mit dem Session-Cookie. Mit dem Cookie muss der Header `Origin` die Instanz selbst nennen (Host und Port wie im Header `Host`), sonst antwortet die API mit 403 `foreign_origin` und dem Log-Eintrag `request refused` mit `reason` `foreign_origin`; ein Reverse-Proxy muss den Header `Host` deshalb unverändert weitergeben. Ohne gültige Anmeldung antwortet sie mit 401 (`unauthenticated`), mit einer anderen Methode mit 405 und `Allow: GET`, ohne WebSocket-Upgrade mit 400 `websocket_required`. Das Log nennt die Öffnung als `request completed` mit `status` 101.

Über den WebSocket gehen Text-Frames mit JSON, vom Client höchstens 512 KiB (524288 Bytes):

| Richtung | Frame                                                                                                                  | Bedeutung                                                                                                                                                                                                                                                          |
| -------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Client   | `{"type":"subscribe","workspace":"…","channel":"workbench/reference.notes"}`                                           | Abonniert den Kanal; ein zweites Abo desselben Kanals bestätigt nur noch einmal.                                                                                                                                                                                   |
| Client   | `{"type":"unsubscribe","workspace":"…","channel":"…"}`                                                                 | Beendet das Abo ohne Antwort; läuft seine Prüfung noch, bleibt sie ohne Antwort.                                                                                                                                                                                   |
| Client   | `{"type":"enter","workspace":"…","object":{"plugin":"…","type":"…","id":"…"},"cursor":…,"selection":…}`                | Betritt das Objekt mit Cursor und Auswahl oder aktualisiert den Stand eines schon betretenen Objekts.                                                                                                                                                              |
| Client   | `{"type":"leave","workspace":"…","object":{"plugin":"…","type":"…","id":"…"}}`                                         | Verlässt das Objekt ohne eigene Antwort; den verbleibenden Clients im Objekt sendet der Hub ein neues `presence`.                                                                                                                                                  |
| Client   | `{"type":"open_document","workspace":"…","object":{…},"stateVector":"<base64>"}`                                       | Öffnet das [Kollaborations-Dokument](#kollaborations-dokumente) des Objekts mit dem Yjs-Zustandsvektor des Clients; ein zweites Öffnen antwortet erneut.                                                                                                           |
| Client   | `{"type":"edit_document","workspace":"…","object":{…},"update":"<base64>"}`                                            | Ein Yjs-Update des geöffneten Dokuments; gespeichert wird es ohne eigene Antwort.                                                                                                                                                                                  |
| Client   | `{"type":"close_document","workspace":"…","object":{…}}`                                                               | Schließt das Dokument ohne Antwort.                                                                                                                                                                                                                                |
| Server   | `{"type":"subscribed","workspace":"…","channel":"…"}`                                                                  | Das Abo gilt; ab jetzt kommen Nachrichten.                                                                                                                                                                                                                         |
| Server   | `{"type":"refused","workspace":"…","channel":"…","reason":"…"}`                                                        | Der Core lehnt das Abo ab, mit `reason` (siehe unten).                                                                                                                                                                                                             |
| Server   | `{"type":"message","workspace":"…","channel":"…","payload":…}`                                                         | Eine Nachricht einer festgeschriebenen Mutation.                                                                                                                                                                                                                   |
| Server   | `{"type":"ended","workspace":"…","channel":"…","reason":"…"}`                                                          | Das Abo ist beendet, mit `reason` (siehe unten).                                                                                                                                                                                                                   |
| Server   | `{"type":"presence","workspace":"…","object":{…},"present":[{"actor":…,"cursor":…,"selection":…}]}`                    | Flüchtige Presence aller Verbindungen, die dieses Objekt gerade betreten haben.                                                                                                                                                                                    |
| Server   | `{"type":"presence_refused","workspace":"…","object":{…},"reason":"…"}`                                                | Der Core lehnt das Betreten des Objekts ab, mit `reason` (siehe unten).                                                                                                                                                                                            |
| Server   | `{"type":"presence_ended","workspace":"…","object":{…},"reason":"…"}`                                                  | Die Presence in diesem Objekt ist beendet, mit `reason` (`access_revoked` oder `interrupted`).                                                                                                                                                                     |
| Server   | `{"type":"document_opened","workspace":"…","object":{…},"update":"<base64>","stateVector":"<base64>","editable":true}` | Das Dokument ist geöffnet, `editable` sagt, ob die Rolle das Bearbeiten gewährt: `update` enthält, was dem Client fehlt, `stateVector` ist der Stand des gespeicherten Dokuments, gegen den der Client seine fehlenden Änderungen als `edit_document` nachschickt. |
| Server   | `{"type":"document_edited","workspace":"…","object":{…},"update":"<base64>"}`                                          | Ein gespeichertes Update eines anderen Clients, der das Dokument geöffnet hat; es kommt erst nach `document_opened`. Ein Update, das während des Öffnens gespeichert wurde, kann zusätzlich schon in dessen `update` stecken; Yjs wendet es nur einmal an.         |
| Server   | `{"type":"document_refused","workspace":"…","object":{…},"reason":"…"}`                                                | Der Core lehnt das Öffnen oder ein Update ab, mit `reason` (siehe unten); das Dokument ist danach für diesen Client geschlossen.                                                                                                                                   |
| Server   | `{"type":"document_ended","workspace":"…","object":{…},"reason":"…"}`                                                  | Das Dokument ist für diesen Client geschlossen, mit `reason` (`access_revoked` oder `interrupted`).                                                                                                                                                                |

Der Core prüft jedes Abo, jedes erste Betreten eines Objekts und jedes erste Öffnen eines Dokuments, nicht der WebSocket: Er lässt es nur zu, solange der Akteur aktiv und Mitglied des Workspace ist, gleich in welcher Rolle (für ein Dokument entscheidet die Rolle zusätzlich über seine Rechte, siehe [Kollaborations-Dokumente](#kollaborations-dokumente)), und der Workspace nicht im Papierkorb liegt. Ein Instanz-Admin ohne Mitgliedschaft abonniert und betritt nichts. Abgelehnt wird ein Abo mit `invalid_channel` (der Name ist nicht `<plugin>.<name>`), `workspace_not_found` (keine Mitgliedschaft, kein solcher Workspace oder einer im Papierkorb; die Antwort sagt nicht, welches), `workspace_outside_token_scope` (der Scope des Tokens nennt den Workspace nicht), `too_many_subscriptions` (die Verbindung hat schon 100 Abos, die Abos mitgezählt, deren Prüfung noch läuft, auch nach ihrem `unsubscribe`, bis die Prüfung endet) und `access_check_overtaken` (während jeder von drei Prüfungen kam ein Entzug an, sodass keine den Zugang sicher bestätigt), jeweils mit dem Log-Eintrag `realtime subscription refused` mit `actor`, `workspace`, `channel` und `reason`. Für Presence lauten die Ablehnungsgründe `invalid_object` (`plugin` ist keine gültige Plugin-ID, `type` kein camelCase oder `id` leer), `workspace_not_found`, `workspace_outside_token_scope`, `too_many_presences` (die Verbindung hält schon 100 Objekte), `access_check_overtaken`, `too_many_presences_of_actor` (der Akteur ist im Objekt schon mit 5 Verbindungen anwesend; geprüft vor `object_full`, damit ein Akteur allein das Objekt nie füllt), `object_full` (im Objekt sind schon 100 Verbindungen anwesend) und `state_too_large` (`cursor` und `selection` zusammen sind als JSON `{"cursor":…,"selection":…}` länger als 512 Bytes; trifft das eine Aktualisierung, verlässt der Client das Objekt zugleich), mit dem Log-Eintrag `realtime presence refused` (`actor`, `workspace`, `object`, `reason`). Für Kollaborations-Dokumente lauten sie `invalid_object`, `invalid_state_vector` (der Zustandsvektor ist kein Yjs-Zustandsvektor), `workspace_not_found`, `workspace_outside_token_scope`, `too_many_documents` (die Verbindung hat schon 100 Dokumente geöffnet), `access_check_overtaken`, `document_not_found` (an das Objekt hat im Workspace kein Plugin ein Dokument gebunden), `missing_right` (die Rolle gewährt beim Öffnen das Recht zum Lesen, bei einem Update das zum Bearbeiten nicht), `document_not_open` (ein Update für ein Dokument, das der Client nicht geöffnet hat), `invalid_update` (Yjs kann das Update nicht lesen) und `document_full` (auch zusammengefügt hätte das Dokument mit dem Update mehr als 8 MiB), mit dem Log-Eintrag `realtime document refused` (`actor`, `workspace`, `object`, `reason`). Ein Abo, jede Presence und jedes geöffnete Dokument in diesem Workspace enden mit `access_revoked`, sobald `core.revokeMembership` die Mitgliedschaft des Akteurs festschreibt, `core.deleteWorkspace` den Workspace in den Papierkorb legt oder `core.deactivateUser` beziehungsweise `core.deactivateServiceAccount` den Akteur deaktiviert; mit `interrupted`, wenn die Verbindung der Instanz zu Postgres, über die die Notifications kommen, abriss und wieder steht (Log `realtime notifications resumed`), weil dazwischen Nachrichten und Entzüge verloren gehen konnten. Jedes Ende steht im Log als `realtime subscription ended`, `realtime presence ended` beziehungsweise `realtime document ended` mit `actor`, `workspace`, `channel` bzw. `object` und `reason`. Bei einem `leave`, beim Schließen des WebSockets und nach einem Entzug verschwindet die Presence des Clients aus dem Objekt, und die übrigen Clients im Objekt erhalten ein aktualisiertes `presence`. Der Hub sendet je Objekt höchstens alle 50 ms ein `presence`; Änderungen dazwischen fasst er zu einem Frame mit dem neuesten Stand aller Anwesenden zusammen. Presence wird ausschließlich flüchtig im Arbeitsspeicher des Hubs gehalten und nie dauerhaft gespeichert (ADR-0052). Ein Client abonniert nach `interrupted` neu und lädt den Stand, ebenso betritt er offene Objekte neu und öffnet offene Dokumente neu. Abmelden oder der Ablauf der Session beenden einen offenen WebSocket nicht, ebenso wenig der Widerruf eines API-Tokens.

Einen Frame, den der Server nicht kennt, beantwortet er mit dem Schließen des WebSockets mit Code 1008 und dem Log-Eintrag `realtime frame refused` mit `reason` `invalid_frame`; scheitert die Prüfung eines Abos oder eines Betretens intern, etwa weil Postgres nicht erreichbar ist, schließt er ihn mit Code 1011 und dem Log-Eintrag `realtime subscription failed`, `realtime presence failed` beziehungsweise, auch beim Speichern eines Updates, `realtime document failed` mit dem Fehler in `error`. Eine Notification, die er nicht lesen kann, meldet er als `realtime notification unreadable` mit dem Postgres-Kanal in `notification`. Die Instanz lauscht ab dem ersten Abo oder der ersten Presence auf den Postgres-Kanälen `workbench_realtime_messages` und `workbench_realtime_revocations`, über eine eigene Verbindung ihres Pools.

### Kollaborations-Dokumente

Ein Kollaborations-Dokument ist der gemeinsam und gleichzeitig bearbeitbare Zustand eines Objekts als Yjs-Dokument (ADR-0005, ADR-0054). Eine Mutation bindet es an ein Objekt, das das Plugin im Workspace des Aufrufs im [Objekt-Register](#objekt-register) angemeldet hat:

```ts
await ctx.objects.register([{ type: "note", id, title }]);
await ctx.collab.bind(
	{ type: "note", id },
	{ read: noteRead.name, edit: noteEdit.name },
);
```

- `bind` wirft, und die Mutation scheitert mit `internal_error` (`execute_threw` im Log), wenn das Objekt im Workspace nicht angemeldet ist (`UnregisteredCollabObjectError`), sein Schlüssel ungültig ist (`InvalidCollabObjectError`), ein Recht keines ist, das eine Operation des Plugins verlangt (`UnknownCollabRightError`), oder eine Query bindet (`CollabBoundByQueryError`). Ein zweites `bind` desselben Objekts ersetzt nur seine Rechte. Meldet das Plugin das Objekt ab oder wird der Workspace bereinigt, löscht der Core das Dokument samt Updates.
- Ein Mitglied des Workspace öffnet ein gebundenes Dokument über den WebSocket der [Echtzeit-Kanäle](#echtzeit-kanäle), wenn seine Rolle das Recht `read` gewährt, und bearbeitet es, wenn sie auch `edit` gewährt; der Core entscheidet das wie für eine Operation, aus den Standardrollen der Rechte oder den Rechten einer eigenen Rolle. Das Recht zum Lesen prüft er beim Öffnen (`missing_right`), das zum Bearbeiten bei jedem Update, sodass eine geänderte Rolle sofort gilt; ein abgelehntes Update speichert er nicht. Den Scope eines API-Tokens auf Operationen prüft er nicht, nur den auf Workspaces. Im Browser öffnet eine View es mit `workspace.openDocument(object, onStatus)` aus `useShownWorkspace()` und erhält `{ doc, close }`: `doc` ist ein `Y.Doc`, das die Shell mit dem gespeicherten Stand abgleicht; jede lokale Änderung schickt sie als Update, Updates anderer Clients spielt sie ein, und nach einem Verbindungsabbruch öffnet sie das Dokument neu und schickt nach, was offline geändert wurde. `onStatus` erhält `opened`, sobald das Dokument abgeglichen ist, `read_only`, wenn die Rolle das Bearbeiten nicht gewährt (lokale Änderungen schickt die Shell dann nicht), und `refused`, `ended` oder `full` (die letzte Änderung wurde als zu groß abgelehnt und nicht gespeichert), wenn es endgültig geschlossen ist; zwei Views desselben Objekts teilen ein `doc`. Ein Plugin importiert `yjs` nicht selbst, sondern arbeitet mit dem `doc` der Shell.
- Der Core speichert jedes Update als Zeile in `core.collab_updates`. Wären es sonst mehr als 50 Updates oder mehr als 8 MiB, fügt er beim Speichern alle Updates des Dokuments zu einem zusammen, in dem gelöschter Text keinen Platz mehr belegt. Beim Öffnen fügt er alle Updates zusammen; nach einem Neustart ist der Stand deshalb unverändert da. Hätte auch der zusammengefügte Stand mit dem neuen Update mehr als 8 MiB, lehnt er das Update mit `document_full` ab und speichert es nicht; die Shell meldet der View dann `full`. Wäre ein Update als Frame `edit_document` größer als die 512 KiB, die ein Client senden darf, etwa nach einem langen eingefügten Text oder nach vielen Änderungen ohne Verbindung, sendet die Shell es nicht, weil die Instanz sonst den WebSocket schlösse und die Shell es nach jedem Neuverbinden erneut senden würde; sie schließt das Dokument mit `close_document` und meldet der View ebenfalls `full`.
- Nach jedem gespeicherten Update erhält das Plugin, das das Dokument gebunden hat, das Event `core.CollabDocumentChanged` mit `{ type, id }` (Definition `collabDocumentChanged` aus `@workbench/sdk`, Capability `event:core.CollabDocumentChanged`). Sein Event-Handler liest mit `ctx.collab.findDocument({ type, id })` den aktuellen Stand als eigenes `Y.Doc`, oder `null`, wenn kein Dokument mehr gebunden ist, und schreibt daraus seine Projektion ins eigene Schema. Andere Plugins erhalten das Event nicht.

Eine Operation liest die Presence eines Objekts im Workspace des Aufrufs mit `await ctx.realtime.presence({ plugin, type, id })` (ADR-0053). Die Antwort ist die Liste der Verbindungen, die das Objekt gerade betreten haben, je mit `actor`, `cursor` und `selection`, in der Reihenfolge ihres Betretens und im neuesten Stand ohne die Bündelung auf 50 ms. Ist niemand im Objekt, ist sie leer, ebenso für dasselbe Objekt in einem anderen Workspace. Query und Mutation lesen gleichermaßen, schreiben kann eine Operation keine Presence. Ein Objekt, das ein Client mit `invalid_object` nicht betreten könnte, lässt `presence` mit `InvalidPresenceObjectError` werfen, und die Operation scheitert mit `internal_error` (`execute_threw` im Log).

### MCP

Jede Operation des Cores und der aktiven Plugins ist auch als Tool des [Model Context Protocol](https://modelcontextprotocol.io) erreichbar, als dünner Adapter auf dieselbe Pipeline wie die HTTP-API (ADR-0018). Ein MCP-Client verbindet sich per Streamable HTTP mit `http://<host>/api/mcp` und schickt das API-Token als Header, etwa für Claude Code:

```sh
claude mcp add --transport http workbench "http://127.0.0.1:3000/api/mcp" --header "Authorization: Bearer $TOKEN"
```

- Der Endpunkt nimmt nur `POST` an, zustandslos und ohne Session; die Antwort ist JSON, kein SSE-Stream. `GET` und `DELETE` beantwortet er vor der Prüfung des Tokens mit 405 und `Allow: POST`, als Problem Details mit `code` `method_not_allowed`. Solange die Instanz startet oder ihr Start gescheitert ist, antwortet er wie die HTTP-API mit 503 (`instance_not_ready`).
- Jede Anfrage braucht ein gültiges API-Token als `Authorization: Bearer <token>`, wie die HTTP-API: Ohne gültiges Token antwortet der Endpunkt mit 401 und `WWW-Authenticate: Bearer` (`unauthenticated`), listet keine Tools und ruft keines auf; das Log nennt den Grund im Eintrag `request not authenticated`. OAuth bietet der Endpunkt nicht an. Der Akteur eines Aufrufs ist der Service-Account des Tokens, und eine Mutation schreibt wie über HTTP einen Audit-Eintrag mit dem Token.
- Der Name eines Tools ist der Name der Operation mit `__` statt `/` und `_` statt `.`, etwa `workbench__reference_createNote` für `workbench/reference.createNote` und `core_listWorkspaces` für `core.listWorkspaces` (ADR-0043). Ein Tool-Name hat höchstens 64 Zeichen; eine Operation eines Plugins, deren Tool-Name länger wäre, macht das Plugin ungültig (`invalid_manifest`). Seine Argumente sind `workspace`, die UUID des Workspace (nicht bei einer Operation auf der Instanz, dort scheitert es mit `workspace_not_expected`), und `input`, die Eingabe der Operation; das Eingabe-Schema des Tools nennt unter `input` das JSON Schema aus dem [API-Vertrag](#api-vertrag). Eine Query trägt die Annotation `readOnlyHint: true`. Der Server nennt sich `workbench` in der Version des [API-Vertrags](#api-vertrag) (`info.version`). Ein Tool-Name, den die Liste der Tools nicht nennt, auch der Name der Operation selbst, scheitert als Tool-Fehler mit `unknown_operation`.
- Das Ergebnis eines Tools ist ein Textblock mit der Ausgabe als JSON, mit denselben Feldern und Werten wie der Body der HTTP-API. Scheitert ein Aufruf, ist das Ergebnis ein Tool-Fehler (`isError: true`), dessen Text die Problem Details der HTTP-API mit demselben `code` sind (siehe die Tabelle unter [HTTP-API](#http-api)); fehlt `workspace` bei einer Operation auf einem Workspace oder ist es keine UUID, ist der Code `invalid_workspace_id`.
- Den [Idempotency-Key](#idempotency-keys) einer Mutation nennt das Argument `idempotencyKey`, ein String; das Eingabe-Schema eines Tools nennt es nur an einer Mutation, nicht an `core_createApiToken`, `core_createServiceAccountApiToken` und `core_createInvitation` (siehe [API-Tokens verwalten](#api-tokens-verwalten)). Es ist derselbe Key wie im Header `Idempotency-Key` der HTTP-API: Ein Aufruf über MCP mit dem Key eines Aufrufs über HTTP desselben Akteurs erhält dessen Antwort. Ist das Argument bei einer Mutation kein gültiger Key, auch kein String, scheitert der Aufruf als Tool-Fehler mit `invalid_idempotency_key`; eine Query beachtet es nicht.
- Der Body einer Anfrage ist höchstens 1 MiB groß; einen größeren lehnt der Endpunkt mit 413 als Fehler von JSON-RPC ab.

### CLI

Jede Operation des Cores und der aktiven Plugins ist auch auf der Kommandozeile erreichbar, als dünner Client der [HTTP-API](#http-api) einer laufenden Instanz (ADR-0019). Das Kommando braucht nur Bun und das Repository, keinen Zugang zur Datenbank:

```sh
export WORKBENCH_URL=http://127.0.0.1:3000
bun run workbench operations
bun run workbench workbench/reference create-note --workspace "$WORKSPACE" --input '{"title":"Plan"}'
```

- `workbench operations` listet die Operationen der Instanz aus `GET /api/operations` in deren Reihenfolge, je Zeile das CLI-Kommando, den Namen der Operation und ihre Art, durch Tabulatoren getrennt, etwa `workbench/reference create-note`, `workbench/reference.createNote`, `mutation`.
- `workbench <plugin> <operation> --workspace <uuid> --input <json>` ruft eine Operation auf, `<plugin>` ist `core` oder die Plugin-ID, ohne `--workspace` auf der Instanz (`POST /api/operations/<operation>`), etwa `workbench core list-workspaces --input '{"limit":10,"cursor":null}'`; eine Operation auf einem Workspace ohne `--workspace` beantwortet die Instanz mit `workspace_required`. `<operation>` ist ihr Name in kebab-case, aus `createNote` wird `create-note`; der Name selbst (`createNote`, `workbench/reference.createNote`) ist kein Kommando. `--input` ist die Eingabe als JSON, wie der Body der HTTP-API. Den [Idempotency-Key](#idempotency-keys) einer Mutation nennt `--idempotency-key <key>`; er ist derselbe Key wie im Header `Idempotency-Key`.
- Gelingt der Aufruf, schreibt das Kommando die Ausgabe als eine Zeile JSON auf die Standardausgabe, mit denselben Feldern und Werten wie der Body der HTTP-API, und endet mit Exit-Code 0.
- Scheitert er, schreibt es auf die Standardfehlerausgabe in der ersten Zeile `<code>: <detail>` aus den Problem Details der HTTP-API, mit demselben `code` (siehe die Tabelle unter [HTTP-API](#http-api)), darunter je Befund des Eingabe-Schemas eine eingerückte Zeile `<pfad>: <meldung>` und zuletzt `correlation id: <id>`, und endet mit Exit-Code 1:

  ```text
  invalid_input: the input does not match the input schema of the operation
    title: Too small: expected string to have >=1 characters
  correlation id: 4f0c…
  ```

- Ein Steuerzeichen (C0, DEL, C1) in einem Text der Instanz, etwa eine Escape-Sequenz oder ein Zeilenumbruch in `detail`, in einer Meldung oder einem Pfad eines Befunds, schreibt das Kommando auf die Standardfehlerausgabe sichtbar als `\x<hex>`, aus ESC wird `\x1b`, sodass eine Antwort weder das Terminal steuern noch eine Zeile vortäuschen kann. In der JSON-Ausgabe stehen sie als `\u<hex>`, aus U+009B wird `\u009b`; das JSON hat dieselben Werte wie der Body der HTTP-API.
- Ist die Instanz nicht erreichbar oder antwortet sie nicht binnen 120 s, meldet das Kommando `the instance at <origin> cannot be reached`; antwortet dort etwas anderes als die Instanz, etwa ein Proxy, `the instance answered with HTTP <status> and an unexpected body`, jeweils mit Exit-Code 1.
- Ein ungültiger Aufruf endet mit Exit-Code 2, bevor etwas die Instanz erreicht: ein unbekanntes Kommando oder eine unbekannte Option, ein fehlendes `--input`, eine Eingabe, die kein JSON ist (`--input is not JSON`), ein Idempotency-Key, den die Instanz nicht annähme (`--idempotency-key must be 1 to 255 visible ASCII characters or spaces, without a comma`). Die Standardfehlerausgabe nennt den Grund und darunter `usage: workbench …`, aber keinen übergebenen Wert.

Das API-Token kommt nie als Argument, damit es in keiner Prozessliste, Shell-History und keinem Log steht; eine Option `--token` gibt es nicht. Token und Adresse der Instanz kommen aus der Umgebung oder aus einer Konfigurationsdatei, die Umgebung geht je Wert vor:

| Variable           | Feld der Datei | Bedeutung                                                                                                                                                        |
| ------------------ | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WORKBENCH_URL`    | `url`          | Adresse der Instanz, `http://` oder `https://` mit Host; das Kommando nutzt nur ihren Origin. Pflicht.                                                           |
| `WORKBENCH_TOKEN`  | `token`        | Das API-Token. Pflicht. Secret.                                                                                                                                  |
| `WORKBENCH_CONFIG` | –              | Pfad der Konfigurationsdatei. Ohne Angabe `$XDG_CONFIG_HOME/workbench/cli.json`, sonst `$HOME/.config/workbench/cli.json`; fehlt diese Datei, gilt sie als leer. |

Die Konfigurationsdatei ist ein JSON-Objekt mit höchstens den Feldern `url` und `token`, beide Strings:

```json
{ "url": "https://workbench.example", "token": "wbt_…" }
```

Fehlt ein Pflichtwert, ist die Adresse ungültig, besteht das Token nicht nur aus sichtbaren ASCII-Zeichen (`must consist of visible ASCII characters only`, etwa mit Zeilenumbruch oder Leerzeichen, sodass es sich nicht als Bearer-Token senden ließe), fehlt die Datei aus `WORKBENCH_CONFIG`, lässt sich eine Datei nicht lesen (`<datei> cannot be read`, etwa ein Verzeichnis oder ohne Leserecht) oder ist sie kein solches Objekt, endet das Kommando mit Exit-Code 2 und `invalid configuration:`, darunter je Befund eine Zeile, die Variable, Feld oder Datei nennt, nie einen Wert, etwa `WORKBENCH_TOKEN, or token in /home/ada/.config/workbench/cli.json is required`.

### Contract

Ein Plugin importiert aus einem anderen Plugin nur dessen Contract (ADR-0004). Ein Plugin-Paket veröffentlicht ihn als Subpath-Export `./contract`, der genau eine Datei nennt:

```json
{
	"name": "@acme/plugin-board",
	"exports": { "./contract": "./src/contract/index.ts" }
}
```

Andere Plugins importieren ihn als `@workbench/plugin-board/contract`; das Referenz-Plugin veröffentlicht so `@workbench/plugin-reference/contract`. Der Contract ist das Verzeichnis dieser Datei, hier `src/contract/`, ohne die Tests darin. Er darf aus mehreren Dateien bestehen und enthält nur Typen, Schemas, Event-Definitionen, [Service-Contracts](#services), [Extension Points](#extension-points) und Werte-Typen.

Die Architekturtests in `packages/architecture` lassen `bun run check` scheitern, wenn

- ein Plugin aus einem anderen Plugin etwas anderes als `<Paket>/contract` importiert, auch als reinen Typ-Import oder über einen relativen Pfad in dessen Verzeichnis,
- ein Plugin außerhalb seiner Tests `import(…)`, `require(…)`, `require.resolve(…)`, `import.meta.resolve(…)` oder `mock.module(…)` mit einem berechneten Modulpfad aufruft, etwa einer Variable, einer Verkettung oder einem Template-Literal mit `${…}` (`computed_import`); die Prüfung sieht nur Modulpfade, die als einfaches String-Literal dastehen,
- eine Datei des Contracts eine Datei ihres eigenen Pakets außerhalb des Contracts importiert, etwa Server- oder Client-Code des Plugins oder einen Test; erlaubt sind die übrigen Dateien des Contracts, andere Pakete und die Contracts fremder Plugins,
- die Datei, die `./contract` nennt, eine Datei des Contracts nicht über relative Importe erreicht; das Verzeichnis enthält dann Code, der kein Contract ist, etwa Client-Code neben `./src/contract.ts`,
- das Verzeichnis des Contracts den Einstieg des Plugins enthält oder `./contract` keine einzelne Datei nennt,
- ein Plugin außerhalb seiner Tests `defineEvent` in einer Datei nennt, die nicht zu seinem Contract gehört; die Prüfung sieht das Wort, nicht ein von Hand gebautes Objekt derselben Form (ADR-0015),
- der Core oder das SDK außerhalb ihrer Tests Begriffe der fachlichen Plugins enthält, etwa `kanban`, `issue tracker` oder `note`; die Liste steht in `packages/architecture/src/domain-language.ts`.
- ein Plugin außerhalb seiner Tests eine UI-Bibliothek außer `@workbench/ui` importiert (`foreign_ui_library`): ein Paket, das `react` in `dependencies` oder `peerDependencies` nennt, etwa `@radix-ui/react-dialog` oder `react-dom`; React selbst und Plugin-Pakete sind erlaubt (ADR-0032),
- eine Datei im Client-Teil eines Plugins (im Verzeichnis der Datei aus `workbench.plugin.client`) außerhalb der Tests etwas anderes importiert als eigene Dateien in diesem Verzeichnis über einen relativen Pfad (auch Texte als JSON, aber nichts unter `node_modules` und keine Datei des Plugins außerhalb des Verzeichnisses), `@workbench/ui`, `@workbench/sdk/client`, `react`, `react/jsx-runtime` oder den Contract eines Plugins (`foreign_client_import`), etwa ein Stylesheet wie `bootstrap/dist/css/bootstrap.css` oder ein nicht installiertes Paket (ADR-0032),
- der Core oder das SDK außerhalb ihrer Tests ein Plugin-Paket importiert, auch dessen Contract oder über einen relativen Pfad; der Kernel findet die Plugin-Pakete erst zur Laufzeit (ADR-0007),
- ein Paket unter `packages/` dockview importiert (`dockview`, `dockview-core`, `dockview-react` oder ein anderes `dockview-…`, auch über einen Pfad nach `node_modules`), außer der Shell in `packages/core/src/client` außerhalb ihrer Tests; auch kein Test darf es (ADR-0033). Die Tests der Architektur selbst sind ausgenommen, weil sie solche Importe als Text ihrer Fixtures enthalten.

### Secrets im Plugin

Eine Operation eines Plugins liest ein [Secret](#secrets) mit `ctx.findSecret(scope, name)`, nur wenn das Plugin die Capability `secrets` deklariert (ADR-0046):

```ts
import { definePlugin, SECRETS_CAPABILITY } from "@workbench/sdk";

definePlugin({
	manifest: { name: "acme/forge", capabilities: [SECRETS_CAPABILITY] },
	operations: [
		defineOperation({
			// …
			execute: async (input, ctx) => {
				const token = await ctx.findSecret("user", "forge.token");
				if (token === null) return { linked: false };
				return { linked: await forge.check(token.reveal()) };
			},
		}),
	],
});
```

- `scope` ist einer der Werte aus `SECRET_SCOPES`: `instance` liest das Secret der Instanz, `workspace` das des Workspace der Operation, `user` das des aufrufenden Nutzers und `service_account` das des aufrufenden Service-Accounts. Fehlt das Secret in genau diesem Scope, ist das Ergebnis `null`; der Core greift nie auf einen anderen Scope zurück, ein Nutzer-Secret ist also nie über `workspace` oder `instance` erreichbar, und kein Plugin liest das Secret eines anderen Nutzers. Für einen Service-Account ist `user` immer `null`, für einen Nutzer `service_account`.
- Das Ergebnis ist ein `SecretValue`: `reveal()` gibt den Wert heraus, `JSON.stringify` und `String` zeigen `[redacted]`, die Inspektion (`console.log`, `Bun.inspect`) keinen Wert. Was das Plugin danach mit dem Wert tut, verantwortet es; er gehört in keine Ausgabe, kein Event und kein Log.
- Ohne die Capability wirft `findSecret` einen `UndeclaredCapabilityError`; fängt das Plugin ihn nicht, scheitert die Operation mit `internal_error` (500), und das Log nennt den Fehler im Eintrag `operation failed`. Hat ein anderer Schlüssel als der aus `SECRETS_KEY` das Secret verschlüsselt, wirft es `UnopenableSecretError` mit derselben Folge. Beide Fehler exportiert `@workbench/sdk`, ein Plugin erkennt sie mit `instanceof`.
- Event-Handler und Jobs lesen Secrets über die Operationen, die sie aufrufen, als deren Akteur. `ctx.capability("secrets")` in `activate` liefert `undefined`: Dort gibt es weder Akteur noch Workspace, also kein Secret.
- Das [Test-Harness](#test-harness) verschlüsselt mit einem festen Schlüssel; ein Test hinterlegt das Secret eines Nutzers mit `core.setPersonalSecret` als dieser Nutzer.

### Binaries im Plugin

Eine Operation eines Plugins startet ein Binary aus dem `PATH` der Instanz mit `ctx.exec(binary, args, { timeoutMs })`, nur wenn das Plugin dafür die Capability `exec:<name>` deklariert (ADR-0047):

```ts
import { definePlugin, execCapability } from "@workbench/sdk";

definePlugin({
	manifest: { name: "acme/forge", capabilities: [execCapability("git")] },
	operations: [
		defineOperation({
			// …
			execute: async ({ ref }, ctx) => {
				const { exitCode, stdout } = await ctx.exec(
					"git",
					["rev-parse", "--verify", ref],
					{ timeoutMs: 5_000 },
				);
				return exitCode === 0 ? { commit: stdout.trim() } : { commit: null };
			},
		}),
	],
});
```

- Der Name nach `exec:` ist ein bloßer Dateiname aus Buchstaben, Ziffern, `_`, `.`, `+` und `-`, der nicht mit `.` oder `-` beginnt, höchstens 255 Zeichen. Ein Manifest mit einem Pfad (`exec:/bin/sh`, `exec:../git`) oder ohne Namen (`exec:`) ist ungültig (`invalid_manifest`). Ob das Binary im Image liegt, prüft erst der Aufruf.
- Der Core übergibt `args` als Liste ohne Shell an das Binary: `$(…)`, `;`, `|`, `>`, `*`, `~`, `$HOME`, Anführungszeichen und Leerzeichen kommen unverändert an. Das Binary erhält eine leere Umgebung (also weder `DATABASE_URL` noch `SECRETS_KEY`), kein stdin und das Arbeitsverzeichnis der Instanz; es läuft mit den Rechten der Instanz.
- Das Ergebnis ist `{ exitCode, stdout, stderr }`, die Ausgaben als UTF-8-Text. Ein Exit-Code ungleich 0 ist ein Ergebnis, kein Fehler.
- `timeoutMs` ist Pflicht, eine ganze Zahl von 1 bis 60 000 (`MAX_EXEC_TIMEOUT_MS`), sonst wirft `exec` einen `InvalidExecTimeoutError`, ohne das Binary zu starten. Läuft das Binary länger, beendet der Core es samt allen Prozessen seiner Prozessgruppe mit `SIGKILL` und wirft einen `ExecTimedOutError`. Schreibt es mehr als 1 MiB (`MAX_EXEC_OUTPUT_BYTES`) auf stdout oder stderr, beendet er es ebenso und wirft einen `ExecOutputTooLargeError`. Liegt das Binary nicht im `PATH`, wirft er einen `BinaryNotFoundError`. Solange das Binary läuft, hält die Operation ihre Transaktion offen; längere Arbeit gehört in einen [Job](#jobs).
- Ohne die Capability wirft `exec` einen `UndeclaredCapabilityError`, ohne einen Prozess zu starten. Fängt das Plugin einen dieser Fehler nicht, scheitert die Operation mit `internal_error` (500), und das Log nennt den Fehler im Eintrag `operation failed`. Alle Fehler exportiert `@workbench/sdk`, ein Plugin erkennt sie mit `instanceof`.
- `ctx.capability("exec:<name>")` in `activate` liefert `undefined`; Binaries startet nur eine Operation. Event-Handler und Jobs starten sie über die Operationen, die sie aufrufen.
- Die Capability ist eine Sperre im Contract von `ctx`, keine Isolation: Ein Plugin läuft im Prozess der Instanz. Wer ein Plugin aktiviert, vertraut ihm.

### Services

Ein Plugin bietet anderen Plugins Funktion als Service an (ADR-0045). Den Service-Contract deklariert das Plugin, dem er gehört, in seinem Contract; der Typ des Services steht nur für TypeScript daneben:

```ts
import { defineServiceContract } from "@workbench/sdk";

export type IssueProvider = { forge(): string };

export const issueProvider = defineServiceContract<IssueProvider>({
	plugin: "acme/issues",
	name: "IssueProvider",
});
```

Jedes Plugin, auch ein anderes als `acme/issues`, bietet einen Service zu ihm in `services` seiner Definition an: `services: [implementService(issueProvider, { forge: () => "GitHub" })]`. Ein Service ist ein Objekt im Prozess, ohne eigene Transaktion und ohne `ctx`; er liest keine Daten seines Plugins. Eine Operation ruft mit `ctx.services(issueProvider)` die Services aller aktiven Plugins zu diesem Contract ab, als `{ plugin, service }` nach Plugin-ID geordnet; bieten mehrere Plugins einen an, etwa einen je Forge, kommen alle. Ohne aktives anbietendes Plugin ist die Liste leer; wer einen Service nutzt, braucht dafür kein `requires` und entscheidet selbst, was er ohne ihn tut. Das nutzende Plugin importiert den Contract wie jeden anderen (siehe [Contract](#contract)) und nennt dessen Paket in seinen `dependencies`.

Ein Plugin ist ungültig (`invalid_manifest`), wenn `services` keine Liste ist, ein Contract keine Plugin-ID oder keinen Namen in PascalCase mit höchstens 64 Zeichen nennt, die Implementierung kein Objekt ist oder das Plugin einen Contract mehr als einmal implementiert.

### Extension Points

Ein Plugin lässt andere Plugins über einen Extension Point zu sich beitragen (ADR-0045). Es deklariert ihn in seinem Contract mit einem Schlüssel in camelCase (höchstens 64 Zeichen) und einem Standard Schema und nennt ihn in `extensionPoints` seiner Definition:

```ts
import { defineExtensionPoint } from "@workbench/sdk";
import { z } from "zod";

export const signatures = defineExtensionPoint({
	plugin: "acme/mail",
	name: "signatures",
	schema: z.object({ key: z.string(), text: z.string().max(500) }),
});
```

Ein anderes Plugin leistet in `contributions` seiner Definition einen Beitrag: `contributions: [contribute(signatures, { key: "legal", text: "…" })]`. Nach der Aktivierung aller Plugins prüft der Kernel jeden Beitrag der aktiven Plugins mit dem Schema aus der Definition des deklarierenden Plugins, nicht mit dem aus der Kopie des Contracts, die das beitragende Plugin kennt. Eine Operation des deklarierenden Plugins liest die angenommenen Beiträge mit `await ctx.contributionsTo(signatures)` als `{ plugin, value }`, nach der Plugin-ID des beitragenden Plugins und dann nach der Reihenfolge in `contributions` geordnet; `value` ist die Ausgabe des Schemas. Ein anderes Plugin kann sie nicht lesen: `ctx.contributionsTo` wirft `UndeclaredExtensionPointError` für einen Extension Point, den das aufrufende Plugin nicht deklariert, auch für eine Kopie gleichen Namens mit einem anderen Schema-Objekt als dem in `extensionPoints`, und der Aufruf scheitert mit `internal_error`. Der Kernel prüft jeden Beitrag genau einmal, beim Start; `ctx.contributionsTo` liefert die Ausgabe des Schemas von damit, ohne es erneut anzuwenden, so dass eine Transformation (`z.string().transform(Number)`) nur einmal wirkt. Das Referenz-Plugin deklariert so `workbench/reference.noteTemplates` (`key` in kebab-case bis 50 Zeichen, `title` 1–200 Zeichen) und bietet den Service `workbench/reference.NoteTitles` an; `workbench/tasks` nutzt beide.

Ein Beitrag, der nicht angenommen wird, ist kein Ladefehler: Das beitragende Plugin bleibt aktiv, mit seinen übrigen Beiträgen. Das Log nennt jeden solchen Beitrag mit `plugin` (dem beitragenden Plugin), `extensionPoint` und `reason`:

| Eintrag                          | `reason`                     | Bedeutung                                                                                                                                                  |
| -------------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contribution rejected` (Fehler) | `invalid_contribution`       | Das Schema des Extension Point nimmt den Beitrag nicht an oder wirft; `detail` nennt jeden Mangel mit seinem Pfad, ein geworfener Fehler steht in `error`. |
| `contribution rejected` (Fehler) | `contribution_timed_out`     | Das Schema des Extension Point hat den Beitrag nicht innerhalb von `PLUGIN_HOOK_TIMEOUT_MS` geprüft; der Start geht ohne ihn weiter.                       |
| `contribution dropped` (Info)    | `plugin_not_active`          | Das deklarierende Plugin ist nicht aktiv, etwa weil es nicht als aktiv markiert ist. Ein Beitrag setzt kein `requires` voraus.                             |
| `contribution dropped` (Warnung) | `undeclared_extension_point` | Das deklarierende Plugin ist aktiv, deklariert den Extension Point aber nicht, etwa wegen eines Tippfehlers oder weil seine Version ihn nicht mehr kennt.  |

Ein Plugin ist ungültig (`invalid_manifest`), wenn `extensionPoints` oder `contributions` keine Liste ist, ein Extension Point eine andere Plugin-ID als die eigene, einen anderen Schlüssel als einen in camelCase oder kein Standard Schema hat oder doppelt deklariert ist, oder ein Beitrag keinen Extension Point mit Plugin-ID und Schlüssel nennt.

## Umgebungsvariablen

Die Konfiguration kommt ausschließlich aus der Umgebung und wird beim Start geprüft. Fehlt eine Pflichtvariable oder ist ein Wert ungültig, endet der Start mit Exit-Code 1 und einer Meldung, die die Variable nennt, aber keinen Wert ausgibt. Leere Variablen gelten als nicht gesetzt. Zahlen sind ganze Dezimalzahlen ohne Vorzeichen, führende Nullen oder Leerraum; Schreibweisen wie `0x1F90` oder `1e3` werden abgelehnt.

| Variable                          | Pflicht | Standard                          | Bedeutung                                                                                                                                                                                                                                                                                                                           |
| --------------------------------- | ------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                    | ja      | –                                 | Postgres-URL (`postgres://` oder `postgresql://`) mit Host. Secret.                                                                                                                                                                                                                                                                 |
| `DATABASE_URL_FILE`               | –       | –                                 | Pfad einer Datei mit der Postgres-URL (Docker-Secret). Ersetzt `DATABASE_URL`; beide zugleich sind ein Fehler.                                                                                                                                                                                                                      |
| `SECRETS_KEY`                     | ja      | –                                 | Schlüssel, mit dem die Instanz die [Secrets](#secrets) mit AES-256-GCM verschlüsselt: 32 Zufallsbytes in Base64, etwa aus `openssl rand -base64 32`. Fehlt er oder ist er ungültig, startet die Instanz nicht. Secret.                                                                                                              |
| `SECRETS_KEY_FILE`                | –       | –                                 | Pfad einer Datei mit dem Schlüssel (Docker-Secret). Ersetzt `SECRETS_KEY`; beide zugleich sind ein Fehler.                                                                                                                                                                                                                          |
| `PORT`                            | nein    | `3000`                            | HTTP-Port, 0 bis 65535 (0 wählt einen freien Port).                                                                                                                                                                                                                                                                                 |
| `LOG_LEVEL`                       | nein    | `info`                            | `debug`, `info`, `warn` oder `error`.                                                                                                                                                                                                                                                                                               |
| `READINESS_TIMEOUT_MS`            | nein    | `2000`                            | Frist der Datenbankprüfung im Readiness-Check in Millisekunden, 1 bis 60000.                                                                                                                                                                                                                                                        |
| `PLUGIN_HOOK_TIMEOUT_MS`          | nein    | `10000`                           | Frist in Millisekunden, die ein Plugin je für das Laden seines Einstiegs, für `activate`, für `deactivate`, für jeden Aufruf eines Event-Handlers und für jeden Versuch eines Jobs hat, 1 bis 600000.                                                                                                                               |
| `INSTANCE_ADMIN_SERVICE_ACCOUNTS` | nein    | –                                 | IDs (UUIDs) der Service-Accounts, die Instanz-Admin sind, durch Komma getrennt. Leer oder ohne Angabe gibt es keinen.                                                                                                                                                                                                               |
| `INSTANCE_ADMIN_USERS`            | nein    | –                                 | IDs (UUIDs) der Nutzer, die Instanz-Admin sind, durch Komma getrennt (aus `create-user`). Leer oder ohne Angabe gibt es keinen.                                                                                                                                                                                                     |
| `OIDC_ISSUER`                     | nein    | –                                 | Aussteller des OIDC-Providers, `https://` ohne Query und Fragment, höchstens 2048 Zeichen, genau wie `issuer` seiner Discovery. Mit den drei folgenden Variablen: Fehlen alle vier, gibt es nur den lokalen Login; fehlt ein Teil, bricht der Start ab und nennt jede fehlende mit `is required when another OIDC variable is set`. |
| `OIDC_CLIENT_ID`                  | nein    | –                                 | Client-ID der Instanz beim OIDC-Provider, höchstens 255 Zeichen.                                                                                                                                                                                                                                                                    |
| `OIDC_CLIENT_SECRET`              | nein    | –                                 | Client-Secret der Instanz beim OIDC-Provider. Secret.                                                                                                                                                                                                                                                                               |
| `OIDC_CLIENT_SECRET_FILE`         | –       | –                                 | Pfad einer Datei mit dem Client-Secret (Docker-Secret). Ersetzt `OIDC_CLIENT_SECRET`; beide zugleich sind ein Fehler.                                                                                                                                                                                                               |
| `OIDC_REDIRECT_URL`               | nein    | –                                 | Öffentliche Rückkehr-URL der Instanz, `https://` mit dem Pfad `/api/session/oidc/callback`, wie beim OIDC-Provider registriert.                                                                                                                                                                                                     |
| `CLIENT_DIRECTORY`                | nein    | `dist/client` im Repository       | Absoluter Pfad des gebauten Clients, den `bun run build` schreibt und die Instanz beim Start liest (siehe [Shell](#shell)).                                                                                                                                                                                                         |
| `BUILT_IN_SOURCES_DIRECTORY`      | nein    | `dist/sources` im Repository      | Absoluter Pfad der eingebauten Quellen, je Unterverzeichnis eine `workbench-source.json` mit ihren Artefakten; `bun run build` schreibt dort je Herausgeber eine Quelle. Die Instanz liest sie nur auf ihrem ersten Start und im Entwicklungsmodus (siehe [Plugins](#plugins)).                                                     |
| `PLUGIN_CACHE_DIRECTORY`          | nein    | `dist/plugin-cache` im Repository | Absoluter, beschreibbarer Pfad, in den die Instanz die Artefakte beim Start entpackt; im Image `/tmp/workbench-plugin-cache`.                                                                                                                                                                                                       |

Für die Tests gilt zusätzlich `TEST_DATABASE_URL` (Standard: die Datenbank aus `compose.dev.yaml`).
