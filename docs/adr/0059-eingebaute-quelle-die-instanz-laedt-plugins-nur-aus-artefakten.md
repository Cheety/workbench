# Die eingebauten Plugins kommen aus einer eingebauten Quelle; die Instanz lädt Plugins nur aus Artefakten

Bisher entdeckte der Kernel die Plugin-Pakete unter `packages/` und lud ihren Quelltext, und `bun run build` bündelte die Client-Teile mit der Shell in einem `Bun.build` (ADR-0032, ADR-0056). Seit ADR-0057 baut ein Herausgeber seine Plugins zu Artefakten. #86 verlangt, dass auch die eingebauten Plugins diesen Weg nehmen: Das Image enthält sie nur noch als Artefakte mit einer `workbench-source.json`, und Kernel und Shell laden sie nur von dort. Damit gibt es einen Ladeweg, den später jede installierte Quelle nutzt.

## Die eingebaute Quelle

`bun run build` baut neben der Shell die eingebauten Quellen, je Herausgeber eine: Er ruft die CLI von `@workbench/build` mit dem Repository und `--publisher <Herausgeber>` auf und schreibt die Artefakte der Plugin-Pakete dieses Herausgebers samt `workbench-source.json` nach `<BUILT_IN_SOURCES_DIRECTORY>/<Herausgeber>/`, für die mitgelieferten Plugins also nach `workbench/`. Eine Quelle hat genau einen Herausgeber (ADR-0057), aber ein Plugin, das ein Entwickler mit `create-plugin` im Repository anlegt, hat nie den Herausgeber `workbench`; mit einer einzigen Quelle scheiterte `bun dev`, sobald es eines gibt. `--publisher` ist dafür neu in der CLI; ohne die Option baut sie wie bisher alle Plugins des Repositorys, die dann einen Herausgeber teilen müssen. Geprüft werden bei jedem Aufruf alle Plugin-Pakete, ein ungültiges lässt also die Quellen aller Herausgeber scheitern. Jede Quelle entsteht in einem Verzeichnis daneben und ersetzt die des früheren Builds erst, wenn sie gebaut ist; so behält `bun dev` nach einem Fehler die zuletzt gebauten Quellen, statt ohne Plugins neu zu starten. Quellen eines früheren Builds, deren Herausgeber kein Plugin-Paket mehr hat, erkennbar an ihrer `workbench-source.json`, entfernt der Build erst, wenn alle Quellen gebaut sind. Jedes Unterverzeichnis von `BUILT_IN_SOURCES_DIRECTORY` ist eine Quelle; die Artefakte liegen neben ihrer `workbench-source.json`, und die Instanz liest sie über den Dateinamen ihrer URL, ohne Netz. Die Basis-URL der eingebauten Quelle ist deshalb eine Adresse unter `.invalid`, die nie aufgelöst wird.

Beim Start liest die Instanz jede Quelle, prüft jedes angebotene Artefakt (Datei vorhanden, SHA-256, Archiv, entpackt höchstens 128 MiB gegen eine Gzip-Bombe, Beschreibung, Herausgeber, Katalog), entpackt es in `PLUGIN_CACHE_DIRECTORY` unter seinem Digest und entfernt dort, was keine Quelle mehr anbietet. Das Entpacken verwirft jeden Eintrag, der das Zielverzeichnis verlassen oder einen Link anlegen würde, nach einer reinen Regel mit eigenem Ladefehler `unsafe_artifact`; was kein Archiv ist oder nicht zur Quelle passt, ist `invalid_artifact`. Der Leser ist von Hand geschrieben wie der Schreiber in `@workbench/build`, so kommt keine Abhängigkeit hinzu. Server-Bundles lassen `@workbench/sdk` extern; ein Link im Cache gibt ihnen das SDK der Instanz. Ein abgelehntes Artefakt meldet der Kernel als Ladefehler seines Plugins, sobald `PLUGINS` es nennt, nicht als `unknown_plugin`.

Fehlt `BUILT_IN_SOURCES_DIRECTORY`, startet die Instanz ohne Plugins und warnt; ist der Cache nicht beschreibbar, bricht der Start ab, denn dann wäre jedes Plugin verloren, ohne dass ein Ladefehler es erklärt.

Der Core ruft die CLI als eigenen Prozess auf, statt `@workbench/build` zu importieren: Das Werkzeug hängt über `@workbench/core/plugin-package-check` vom Core ab, ein Import zurück schlösse einen Zyklus.

## Client-Dateien der Plugins

Die Instanz liefert den Inhalt von `client/` eines Artefakts unter `/plugins/<die ersten 16 Hex-Ziffern des Digests>/<Pfad unter client/>` mit `immutable` aus; Katalog, Server-Code und Migrationen bleiben privat; ein Artefakt, das eines davon unter `client/` legt, lehnt die Instanz als `invalid_artifact` ab. Die relativen Importe zwischen den Chunks eines Plugins gelten unter diesem Pfad unverändert. 64 Bit des Digests unterscheiden die Artefakte einer Instanz; der volle Digest machte `GET /api/plugins`, das zwei solche Pfade je Plugin nennt, um fast 100 Bytes je Plugin länger und sprengte das Budget des Shell-Starts. Teilen zwei Artefakte mit verschiedenem Digest dieses Präfix, lehnt die Instanz das spätere als `invalid_artifact` ab; bei den wenigen Artefakten einer Instanz ist das kaum je der Fall, aber so liefert sie nie die Dateien des einen unter dem Pfad des anderen aus.

`GET /api/plugins` nennt je Client-Teil neben Katalog und Chunk sein Stylesheet. Die Shell hängt das Stylesheet eines Plugins erst ein, wenn sie seinen Chunk lädt, und wartet auf beides; so kostet ein Plugin, das der Nutzer nicht öffnet, auch kein CSS.

## Geteilte Module

Ein Chunk eines Artefakts lässt `react`, `react/jsx-runtime`, `react-dom`, `@workbench/ui` und `@workbench/sdk/client` extern. Die Shell-Seite trägt eine Import Map, die jeden dieser Namen auf einen Einstieg im Bundle der Shell abbildet; die Content-Security-Policy erlaubt sie über ihren SHA-256. Jeder dieser Einstiege exportiert die Namen seines Moduls einzeln, weil Bun hinter `export *` die benannten Exporte eines CommonJS-Moduls verliert, und importiert die übrigen geteilten Module mit, damit der Bundler alle in einen gemeinsamen Chunk legt, den die Shell beim Start ohnehin lädt. Ohne das bekäme jeder Einstieg eigene Chunks, und der erste Chunk eines Plugins kostete weitere Anfragen.

## Erwogen und verworfen

- **Der Core importiert `@workbench/build`.** Schlösse einen Zyklus zwischen Core und Werkzeug (ADR-0057).
- **Die Build-Skripte der Instanz wandern nach `packages/build`.** Das Werkzeug ist für Herausgeber; Shell, Konfiguration und Entwicklungsmodus der Instanz gehören dem Core.
- **Die Plugins bleiben im Bundle der Shell und nur der Server-Teil kommt aus dem Artefakt.** Zwei Ladewege, und der Client-Weg einer installierten Quelle bliebe ungeprüft.
- **Die Import Map als eigene Datei.** Kostet beim Start eine Anfrage, bevor irgendein Modul laden kann; inline mit Hash in der CSP kostet sie nichts.
- **Getrennte Builds der geteilten Module mit `external`.** Die Shell und die geteilten Module hätten je eine eigene Kopie von Kontexten wie dem der Texte und von yjs; React-Kontexte über die Grenze hinweg wären leer.
- **Alle Stylesheets aktiver Plugins beim Start einhängen.** Der Start wüchse wieder mit der Zahl der Plugins, was ADR-0056 gerade vermeidet.
- **Der Chunk hängt sein Stylesheet selbst ein.** Jedes Plugin bräuchte denselben Code, und die Shell könnte nicht auf das Stylesheet warten, bevor sie die View zeigt.
- **Der volle Digest im Pfad.** Siehe oben: das Budget des Shell-Starts.
- **Eine einzige eingebaute Quelle für alle Herausgeber.** Widerspräche ADR-0057, nach dem eine Quelle einen Herausgeber hat und der Lader jedes Artefakt dagegen prüft; die Regel für installierte Quellen aufzuweichen, nur damit die eingebaute passt, verlöre diese Prüfung.
- **Nur die Plugins des Herausgebers `workbench` bauen.** Ein im Repository angelegtes Plugin wäre in `bun dev` nie ladbar.

## Folgen

- ADR-0032 ist abgelöst: Die Instanz bündelt keinen Client-Teil mehr; `catalogs.json` entfällt, Kataloge und Chunks kommen aus den Artefakten.
- Das Image enthält die Quelltexte der Plugin-Pakete und `packages/build` nicht mehr, nur `dist/sources/` und den gebauten Client. Der Cache liegt dort unter `/tmp`, weil das Dateisystem des Containers schreibgeschützt ist; er entsteht bei jedem Start neu.
- Das Format von Artefakt und Quelle (Dateinamen, `format`, die Formen von `artifact.json` und `workbench-source.json`) steht einmal in `@workbench/core/artifact-format`; das Werkzeug schreibt danach, der Lader prüft sein Schema per `satisfies` dagegen. Wie die Prüfregeln bündelt das veröffentlichte Werkzeug es in seine CLI (ADR-0058).
- `bun dev` baut nach jeder Änderung Shell und eingebaute Quelle neu; die Instanz entpackt beim Neustart nur Artefakte, deren Digest der Cache noch nicht kennt.
- Eine weitere Quelle, die der Instanz-Admin hinzufügt (#81), nutzt denselben Lader; offen bleibt, die Artefakte über das Netz zu holen und in Postgres zu speichern.

Überholt durch ADR-0060 und ADR-0061: Die Instanz liest die eingebauten Quellen nur noch beim ersten Start gegen eine leere Datenbank und im Entwicklungsmodus, speichert die Artefakte in `core.plugins` und lädt die aktiven Plugins von dort; `PLUGINS` entfällt.
