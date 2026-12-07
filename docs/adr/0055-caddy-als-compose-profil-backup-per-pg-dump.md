# Caddy als Compose-Profil je Mandant, Backup per `pg_dump` und Restore in eine frische Instanz

Stories 1, 82 und 83 (#46) verlangen, dass eine Instanz unter ihrer Subdomain per TLS erreichbar ist, dass ein Betreiber einen Mandanten Schritt für Schritt anlegt und ihn sichern und wiederherstellen kann. ADR-0006 sieht Caddy optional in der Compose-Datei vor; ADR-0020 ließ ihn noch weg.

## Caddy im Profil `caddy` derselben Compose-Datei

`compose.yaml` enthält den Dienst `caddy` im Compose-Profil `caddy`. Der Betreiber schaltet ihn mit `COMPOSE_PROFILES=caddy` in der `.env` ein; ohne Profil startet er nicht, und die Instanz lauscht wie bisher nur auf `127.0.0.1:WORKBENCH_PORT`. Caddy holt das Zertifikat für `WORKBENCH_DOMAIN` selbst per ACME, leitet HTTP auf HTTPS um und spricht die Instanz im Netz `default` an. Das `Caddyfile` liegt neben `compose.yaml` und hat einen Platzhalter für die Domain, damit der Betreiber keine Konfiguration von Hand schreibt.

Erwogen wurden:

- eine zweite Compose-Datei (`compose.caddy.yaml`), die der Betreiber mit `--file` dazunimmt. Dann müsste er sie bei jedem Befehl nennen, auch bei Backup und Upgrade; ein Profil schaltet er einmal in der `.env` ein.
- Traefik mit Labels. Er braucht den Docker-Socket, der unter rootless Docker oder Podman je Mandant anders liegt und einem Proxy Root-Rechte über alle Container des Users gibt; Caddy braucht nur die Domain.

`WORKBENCH_DOMAIN` ist mit Profil Pflicht, kann aber nicht per `${WORKBENCH_DOMAIN:?…}` erzwungen werden: Compose interpoliert die ganze Datei, auch Dienste inaktiver Profile, und bräche ohne Profil ab. Deshalb prüft der Befehl des Containers die Variable und endet mit `WORKBENCH_DOMAIN is required`; ein Healthcheck auf die Admin-API von Caddy lässt `docker compose up --wait` dann scheitern statt erfolgreich zurückzukehren.

## Backup per `pg_dump`, Restore in eine frische Instanz

Gesichert wird die Datenbank per `pg_dump --format custom` aus dem laufenden Container, dazu das Verzeichnis `secrets` und das Volume `caddy-data` als Tar. Wiederhergestellt wird nur in ein Compose-Projekt mit leeren Volumes: erst Postgres allein starten, dann `pg_restore --single-transaction`, dann die Instanz. `scripts/smoke-test.sh` spielt genau diese Befehle durch.

Erwogen wurde, das Volume `postgres-data` als Dateien zu sichern. Eine Kopie eines laufenden Postgres ist nicht konsistent; der Betreiber müsste die Instanz dafür anhalten, und das Backup bände an die Hauptversion von Postgres. Erwogen wurde auch ein Restore in eine laufende Instanz mit `pg_restore --clean`; die Instanz hätte dann schon migriert und hielte Verbindungen, und ein Fehler hinterließe einen Mischstand.

## Consequences

- Ein Port gehört je Adresse nur einem Container: Mehrere Mandanten mit je eigenem Caddy brauchen je eine IP-Adresse (`CADDY_HTTPS_PUBLISH=203.0.113.11:443`). Mit nur einer Adresse lässt der Betreiber das Profil aus und betreibt einen gemeinsamen Reverse Proxy vor `127.0.0.1:WORKBENCH_PORT` der Mandanten.
- Rootless Docker und Podman öffnen Ports unter 1024 erst nach `net.ipv4.ip_unprivileged_port_start=80` auf dem Host.
- Der Smoke-Test prüft TLS mit einer `*.localhost`-Domain, für die Caddy aus seiner lokalen CA ausstellt; ACME gegen Let's Encrypt prüft er nicht.
- Upgrade ist neues Image ziehen und neu starten; da Migrationen nur vorwärts laufen, führt der Weg zurück über ein Restore.
- Das Anlegen des Linux-Users und rootless Docker oder Podman beschreibt `docs/operations.md`; geprüft sind sie nicht.
