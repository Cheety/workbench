# Betrieb

Wie ein Betreiber einen Mandanten anlegt, ihn per TLS erreichbar macht, sichert, wiederherstellt und aktualisiert. Ein Mandant ist eine eigene Instanz: eigener Linux-User, eigenes Compose-Projekt, eigene Datenbank, eigene Secrets, eigene Subdomain (ADR-0001, ADR-0006). Was `compose.yaml` und das Image im Einzelnen tun, steht in der README unter [Betrieb mit Docker Compose](../README.md#betrieb-mit-docker-compose).

Die Befehle sind für Debian oder Ubuntu geschrieben. Geprüft sind Caddy-Profil, Backup und Restore mit Docker Compose durch `scripts/smoke-test.sh`; das Anlegen des Linux-Users, rootless Docker und Podman prüft es nicht.

## Mandant anlegen

Beispiel: Mandant `firma` unter `firma.example.org`.

1. **DNS.** Einen A- und, falls der Host IPv6 hat, einen AAAA-Eintrag für `firma.example.org` auf den Host setzen. Ports 80 und 443 müssen aus dem Internet erreichbar sein, damit Caddy das Zertifikat per ACME (Let's Encrypt) holen kann.

2. **Linux-User.** Als root einen User je Mandant anlegen und ihm erlauben, Dienste ohne Anmeldung laufen zu lassen:

   ```sh
   useradd --create-home --shell /bin/bash wb-firma
   loginctl enable-linger wb-firma
   ```

   `useradd` trägt auf aktuellen Distributionen untergeordnete UIDs und GIDs in `/etc/subuid` und `/etc/subgid` ein; rootless Docker und Podman brauchen sie. Fehlen sie, mit `usermod --add-subuids 100000-165535 --add-subgids 100000-165535 wb-firma` ergänzen, je Mandant mit einem eigenen Bereich.

3. **Container-Laufzeit als dieser User.** Alle weiteren Schritte laufen als `wb-firma` in einer eigenen Login-Sitzung, etwa per `ssh wb-firma@host` oder `machinectl shell wb-firma@` (Paket `systemd-container`); `su` und `sudo -u` setzen `XDG_RUNTIME_DIR` nicht, das `systemctl --user` braucht.
   - **Rootless Docker:** als root einmal `apt install docker-ce-rootless-extras uidmap` (Paket aus dem Docker-Repository), dann als `wb-firma`:

     ```sh
     dockerd-rootless-setuptool.sh install
     systemctl --user enable --now docker
     echo 'export DOCKER_HOST=unix://$XDG_RUNTIME_DIR/docker.sock' >> ~/.bashrc
     ```

   - **Podman:** als root einmal `apt install podman` und `docker compose` (Paket `docker-compose-plugin` aus dem Docker-Repository oder `docker-compose-v2` aus Ubuntu), dann als `wb-firma` den Docker-kompatiblen Socket starten, den `docker compose` anspricht:

     ```sh
     systemctl --user enable --now podman.socket
     echo 'export DOCKER_HOST=unix://$XDG_RUNTIME_DIR/podman/podman.sock' >> ~/.bashrc
     ```

   Ein rootless Container darf auf dem Host keine Ports unter 1024 öffnen. Für das Caddy-Profil erlaubt der Betreiber das einmal für den ganzen Host als root:

   ```sh
   echo 'net.ipv4.ip_unprivileged_port_start=80' > /etc/sysctl.d/50-unprivileged-ports.conf
   sysctl --system
   ```

   Die Einstellung gilt für jeden User des Hosts und jede Adresse: Jeder unprivilegierte User, auch der eines anderen Mandanten, darf danach 80 und 443 öffnen, etwa auf der IP eines Mandanten, dessen Caddy gerade nicht läuft, dort die ACME-Prüfung beantworten und ein Zertifikat für dessen Subdomain holen. Das hebt die Trennung der Mandanten durch eigene Linux-User auf. Ein eigener Caddy je Mandant mit dieser Einstellung passt deshalb nur, wenn der Betreiber allen Usern des Hosts vertraut, etwa weil nur er sich anmeldet. Sonst bleibt der Port-Bereich unverändert, das Profil aus, und ein Reverse Proxy des Betreibers leitet für alle Mandanten weiter (siehe [TLS mit dem Caddy-Profil](#tls-mit-dem-caddy-profil)).

4. **Dateien.** Als `wb-firma` in ein eigenes Verzeichnis `compose.yaml`, `Caddyfile` und `.env.example` der Version holen, die laufen soll (hier `v1.2.3`):

   ```sh
   mkdir -p ~/workbench && cd ~/workbench
   for file in compose.yaml Caddyfile .env.example; do
     curl --fail --silent --show-error --location --remote-name "https://raw.githubusercontent.com/Cheety/workbench/v1.2.3/$file"
   done
   cp .env.example .env
   ```

5. **`.env`.** Eindeutig je Mandant sind `COMPOSE_PROJECT_NAME` und `WORKBENCH_PORT`; das Image nennt die Version, das Caddy-Profil die Subdomain:

   ```sh
   COMPOSE_PROJECT_NAME=workbench-firma
   WORKBENCH_IMAGE=ghcr.io/cheety/workbench:1.2.3
   WORKBENCH_PORT=8081
   COMPOSE_PROFILES=caddy
   WORKBENCH_DOMAIN=firma.example.org
   ```

   Alle Variablen erklärt `.env.example`; die Variablen der Instanz die README unter [Umgebungsvariablen](../README.md#umgebungsvariablen).

6. **Secrets.** Eigene Secrets je Mandant, nie von einem anderen kopiert:

   ```sh
   mkdir -m 700 secrets
   openssl rand -hex 24 > secrets/postgres_password
   printf 'postgres://workbench:%s@postgres:5432/workbench\n' "$(cat secrets/postgres_password)" > secrets/database_url
   openssl rand -base64 32 > secrets/secrets_key
   chmod 644 secrets/*
   ```

7. **Starten.** Das Image laden und den Mandanten starten:

   ```sh
   docker compose pull
   docker compose up --detach --wait
   ```

   `up --wait` kehrt zurück, wenn Postgres, Instanz und Caddy `healthy` sind. Caddy holt das Zertifikat beim ersten Aufruf der Subdomain oder kurz nach dem Start; danach antwortet `curl https://firma.example.org/health/ready` mit `{"status":"ready"}`. Den Fortschritt zeigt `docker compose logs caddy`.

8. **Ersten Instanz-Admin anlegen**, wie in der README unter [Betrieb mit Docker Compose](../README.md#betrieb-mit-docker-compose) beschrieben (`create-service-account` oder `create-user`, dann die ID in `.env` und erneut `docker compose up --detach --wait`).

## TLS mit dem Caddy-Profil

`compose.yaml` enthält den Dienst `caddy` im Profil `caddy`. Ohne Profil startet Compose ihn nicht; die Instanz ist dann nur auf `127.0.0.1:WORKBENCH_PORT` für einen Reverse Proxy des Betreibers erreichbar. Eingeschaltet wird das Profil mit `COMPOSE_PROFILES=caddy` in der `.env` (oder `docker compose --profile caddy …`).

- Caddy liest `Caddyfile` neben `compose.yaml`, nimmt die Subdomain aus `WORKBENCH_DOMAIN`, holt und erneuert das Zertifikat selbst und leitet HTTP auf HTTPS um. Er spricht die Instanz im Compose-Netz `default` unter `workbench:3000` an, auch WebSockets. Fehlt `WORKBENCH_DOMAIN`, endet der Container mit `WORKBENCH_DOMAIN is required` im Log, und `docker compose up --wait` scheitert mit `container … is unhealthy`. Sein Healthcheck fragt die Admin-API von Caddy im Container ab (`127.0.0.1:2019`), die nur antwortet, wenn Caddy seine Konfiguration geladen hat.
- Caddy öffnet die Ports aus `CADDY_HTTP_PUBLISH` (Standard `80`) und `CADDY_HTTPS_PUBLISH` (Standard `443`, TCP und UDP für HTTP/3) auf allen Adressen des Hosts. Eine Adresse davor (`203.0.113.11:443`) bindet nur sie.
- Zertifikate und ACME-Konto liegen im Volume `caddy-data`, die laufende Konfiguration in `caddy-config`. Ohne `caddy-data` holt Caddy neue Zertifikate; bei häufigem Neuanlegen greifen die Rate Limits von Let's Encrypt.
- Ein Port kann auf einer Adresse nur einem Container gehören. Mehrere Mandanten auf einem Host mit je eigenem Caddy brauchen deshalb je eine eigene IP-Adresse (`CADDY_HTTP_PUBLISH=203.0.113.11:80`, `CADDY_HTTPS_PUBLISH=203.0.113.11:443`). Mit nur einer Adresse lässt der Betreiber das Profil aus und betreibt einen Reverse Proxy für alle Mandanten, der je Subdomain an `127.0.0.1:WORKBENCH_PORT` des Mandanten weiterleitet.
- Der Container läuft mit schreibgeschütztem Dateisystem, nur mit der Capability `NET_BIND_SERVICE` und `no-new-privileges`; sein Image ist per Digest gepinnt.

## Backup

Zu sichern sind je Mandant die Datenbank, das Verzeichnis `secrets` und, mit Caddy-Profil, das Volume `caddy-data`. Ohne `secrets/secrets_key` sind die [Secrets](../README.md#secrets) im Dump nicht mehr zu entschlüsseln; mit ihm entschlüsselt sie jeder, der den Dump hat. Deshalb landet `secrets_key` nicht in `~/backup`, sondern in `~/backup-key`. Als `wb-firma` im Verzeichnis des Mandanten, während er läuft:

```sh
mkdir -p ~/backup ~/backup-key
chmod 700 ~/backup ~/backup-key
docker compose exec -T postgres pg_dump --username workbench --dbname workbench --format custom > ~/backup/workbench.dump
docker compose run --rm --no-deps -T --entrypoint tar caddy -C /data -cf - . > ~/backup/caddy-data.tar
tar -C secrets --exclude secrets_key -cf ~/backup/secrets.tar .
cp secrets/secrets_key ~/backup-key/secrets_key
```

- `pg_dump` liefert einen konsistenten Stand der laufenden Datenbank, mit allen Schemas von Core und Plugins; das Volume `postgres-data` wird nicht als Dateien kopiert, weil eine Kopie eines laufenden Postgres nicht konsistent ist.
- Der zweite Befehl startet einen kurzlebigen Container aus dem Caddy-Image, der `caddy-data` als Tar auf die Standardausgabe schreibt; ohne Caddy-Profil entfällt er. `caddy-config` braucht kein Backup, Caddy schreibt es beim Start neu.
- Dump und Tars tragen Passwort-Hashes und verschlüsselte Secrets; `chmod 700` macht beide Verzeichnisse nur für `wb-firma` lesbar, auch wenn es sie schon gab, bevor Dump und Tars hineingeschrieben werden.
- `secrets.tar` enthält die übrigen Secrets (`postgres_password`, `database_url`, gegebenenfalls `oidc_client_secret`), aber nicht `secrets_key`.
- Die Dateien liegen danach auf dem Host des Mandanten; der Betreiber bringt sie auf ein anderes System und hält eine Aufbewahrungsfrist ein. `~/backup-key` kommt auf einen anderen Speicher als `~/backup`, auf den nicht dieselben Zugänge führen; wer nur eines der beiden Backups erbeutet, liest keine Secrets.

## Restore

Ein Restore geht in eine frische Instanz: ein Compose-Projekt mit leeren Volumes, auf demselben oder einem neuen Host. In eine Datenbank, auf der die Instanz schon migriert hat, lässt sich der Dump nicht einspielen. Soll der bisherige Mandant ersetzt werden, entfernt `docker compose down --volumes` ihn samt Daten; das erst tun, wenn das Backup vollständig ist.

Mit `compose.yaml`, `Caddyfile` und `.env` des Mandanten (Schritte 4 und 5 oben) im Verzeichnis:

```sh
mkdir -m 700 secrets
tar -C secrets -xf ~/backup/secrets.tar
cp ~/backup-key/secrets_key secrets/secrets_key
docker compose up --detach --wait postgres
docker compose exec -T postgres pg_restore --username workbench --dbname workbench --no-owner --exit-on-error --single-transaction < ~/backup/workbench.dump
docker compose run --rm --no-deps -T --entrypoint tar caddy -C /data -xf - < ~/backup/caddy-data.tar
docker compose up --detach --wait
```

Dafür liegen `~/backup` und `~/backup-key` wieder auf dem Host.

- Die Secrets kommen aus dem Backup, `secrets_key` aus seinem getrennten Speicher: `secrets_key` entschlüsselt die gespeicherten Secrets, `postgres_password` und `database_url` setzen das Passwort der frischen Datenbank.
- Erst startet nur Postgres, damit die Instanz nicht vor dem Restore ein leeres Schema migriert. `pg_restore` spielt den Dump in einer Transaktion ein und bricht beim ersten Fehler ohne Teilstand ab.
- Danach startet die Instanz, wendet Migrationen an, die das Image mitbringt und der Dump noch nicht kennt, und ist mit denselben Nutzern, Tokens, Workspaces und Objekten bereit wie beim Backup.

`scripts/smoke-test.sh` spielt Backup und Restore mit genau diesen Befehlen in ein frisches Projekt durch und prüft, dass dort dieselben Notizen liegen, das Token aus dem gesicherten Projekt gilt und Caddy mit dem gesicherten Zertifikat antwortet.

## Upgrade

Upgrade heißt: neues Image ziehen, neu starten. Vorher ein [Backup](#backup).

```sh
# in .env: WORKBENCH_IMAGE=ghcr.io/cheety/workbench:1.2.4
docker compose pull
docker compose up --detach --wait
```

Beim Start wendet die Instanz die Migrationen des neuen Images an; `up --wait` kehrt zurück, wenn sie bereit ist. Folgt `WORKBENCH_IMAGE` einem wandernden Tag wie `1.2` oder `latest`, reicht es, die beiden Befehle auszuführen. Ändern sich `compose.yaml` oder `Caddyfile` mit der Version, holt der Betreiber sie wie in Schritt 4. Ein Downgrade gibt es nicht, weil Migrationen nur vorwärts laufen; zurück geht es per [Restore](#restore) des Backups in eine frische Instanz mit dem alten Image.

Nach dem Upgrade auf eine Version mit `0005_record_document_of_notes.sql` des Referenz-Plugins ruft je Workspace ein `owner` einmal `workbench/reference.bindNoteDocuments` auf (Eingabe `{}`), damit ältere Notizen ein Kollaborations-Dokument bekommen und in der Suche stehen; den Rest erledigt ein Job. Landet dieser Job im Dead-Letter (Log-Eintrag `job dead-lettered` mit `job` `workbench/reference.bindRemainingNoteDocuments`, siehe [README](../README.md#ausführen)), bleibt der Rest ohne Dokument; ein neuer Aufruf der Mutation durch einen `owner` setzt fort.
