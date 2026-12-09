# Artefakte liegen in Postgres

Ein installiertes Plugin soll laden, ohne dass seine Quelle beim Neustart erreichbar ist, und das Datenbank-Backup soll die Plugins mit enthalten (Story 21, #87). Bisher las die Instanz die Artefakte bei jedem Start aus den eingebauten Quellen des Images (ADR-0059).

## Entscheidung

Die Installation speichert die Bytes des Artefakts in `core.plugins.artifact` (`bytea`) zusammen mit ihrem SHA-256-Digest. Beim Start liest die Instanz die Artefakte der aktiven Plugins aus der Datenbank, prüft den Digest erneut und lehnt ein Artefakt, dessen Bytes nicht mehr dazu passen, als Ladefehler `invalid_artifact` seines Plugins ab; die übrigen laden. Danach entpackt sie jedes Artefakt wie bisher unter seinem Digest in `PLUGIN_CACHE_DIRECTORY`, mit derselben Prüfung von Archiv, Beschreibung, Herausgeber und Katalog; eine schon vorhandene Entpackung nutzt sie wieder.

Aus dem Cache entfernt ein Start nur Verzeichnisse, deren Digest zu keinem installierten Plugin mehr gehört. Teilen sich Instanzen einen Cache und startet eine mit weniger aktiven Plugins, löschte sie sonst die Dateien, die eine früher gestartete noch ausliefert. Ein Verzeichnis `.extracting-…`, in das eine andere Instanz gerade entpackt, lässt der Start ebenso stehen; sonst scheiterte deren Umbenennen auf den Digest und mit ihm ihr Start. Bleibt es nach einem Absturz mitten im Entpacken liegen, entfernt es keine Instanz.

Abgelöst für das Entpacken und Aufräumen durch ADR-0066: Jeder Start entpackt frisch in ein eigenes Verzeichnis im Cache, und der nächste Start auf demselben Host entfernt die Verzeichnisse beendeter Instanzen.

Ein Artefakt ist höchstens so groß, wie die Prüfung entpackt zulässt (128 MiB, ADR-0059); die mitgelieferten liegen bei einigen Kilobyte. Die Grenze für Artefakte aus fremden Quellen legt die Installation aus Quellen fest (#81, Story 13).

## Erwogen und verworfen

- **Das Artefakt im Dateisystem eines Volumes, in der Datenbank nur Digest und Pfad.** Das Backup der Datenbank enthielte die Plugins nicht, Instanzen bräuchten ein gemeinsames Volume, und Datenbank und Dateien könnten auseinanderlaufen.
- **Nur die URL der Quelle speichern und beim Start neu holen.** Ein Neustart hinge vom Server der Quelle ab, was Story 21 ausschließt.
- **Large Objects (`pg_largeobject`) statt `bytea`.** Erlaubten Streaming über 1 GiB, aber `pg_dump` sichert sie nur mit eigener Option, und ihre Rechte und ihr Aufräumen laufen neben der Tabelle her; für Artefakte im Megabyte-Bereich bringt das nichts.
- **Eine eigene Tabelle nur für die Bytes.** Trennte die großen Werte von den Zeilen, die die Instanz häufig liest; Postgres lagert große `bytea`-Werte ohnehin per TOAST aus, und Abfragen, die das Artefakt nicht nennen, lesen es nicht.
- **Den Digest beim Laden nicht erneut prüfen.** Ein in der Datenbank verändertes Artefakt liefe unbemerkt mit vollem Vertrauen im Prozess.

## Folgen

- Die eingebauten Quellen braucht eine Instanz nur noch für ihren ersten Start und im Entwicklungsmodus (ADR-0060).
- Ist der Cache nicht beschreibbar, bricht der Start ab und meldet `plugin cache unusable` mit `cacheDirectory` und `reason`; ohne Cache lüde kein Plugin, und kein Ladefehler erklärte es.
- Das Backup per `pg_dump` (ADR-0055) enthält die Artefakte; ein zurückgespieltes Backup startet mit genau den Plugins, die beim Backup installiert waren.
