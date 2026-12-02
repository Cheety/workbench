# Der Entwicklungsmodus baut den Client neu und startet die Instanz neu; der Generator schreibt nie über ein Paket

Stories 30 und 44 verlangen (#34), dass `bun dev` Instanz und Client mit Hot Reload startet und ein Generator ein Plugin-Paket anlegt, das sofort lädt und die Architekturtests besteht, ohne ein bestehendes Paket zu überschreiben. Neue Abhängigkeiten sind dafür nicht freigegeben.

## Entwicklungsmodus

`bun dev` (`packages/core/src/dev.ts`) baut den Client mit demselben `buildClient()` wie `bun run build` in `CLIENT_DIRECTORY` und startet `main.ts` als eigenen Prozess. Ein `fs.watch` über `packages/` meldet jede geänderte Datei; Tests und alles unter `node_modules` zählen nicht. Folgt 150 ms lang keine weitere Änderung, baut er den Client neu und startet die Instanz neu, nacheinander und nie zweimal zugleich; was während eines Neustarts geändert wird, löst danach genau einen weiteren aus. Der Browser zeigt den neuen Client nach dem Neuladen der Seite.

Die Instanz startet bei jeder Änderung neu, auch bei einer, die nur den Client betrifft: Die Instanz liest den gebauten Client nur beim Start (ADR-0032), und `buildClient()` ersetzt das Verzeichnis samt den Namen der Assets. Der Client wird bei jeder Änderung neu gebaut, auch bei einer, die nur den Server-Teil betrifft: Der Build dauert lokal unter einer Sekunde, und so muss der Entwicklungsmodus nicht wissen, welche Datei zu welchem Teil gehört. Ein Neustart wendet auch neue Migrationen an und entdeckt geänderte `package.json`.

Erwogen wurden:

- `bun --watch main.ts` für die Instanz und daneben ein Watcher nur für die Eingaben des Clients (aus der `metafile` von `Bun.build`). Ein Neustart nach einem Build des Clients bliebe trotzdem nötig, zwei Mechanismen könnten die Instanz gleichzeitig neu starten, und `--watch` sieht keine neue Migration, weil der Kernel SQL-Dateien liest und nicht importiert.
- `bun --hot`. Es tauscht Module im laufenden Prozess; `main.ts` öffnet aber HTTP-Server, Verbindungen, Zustellung und Job-Queue einmal, und ein neu ausgewertetes `main.ts` öffnete sie ein zweites Mal.
- die Instanz den Client bei jeder Anfrage neu lesen zu lassen, oder Live Reload im Browser. Beides änderte die Instanz oder die Shell nur für die Entwicklung, mit eigener Konfiguration oder einem eingebetteten Skript gegen die Content-Security-Policy.
- Vite. Eine weitere, nicht freigegebene Abhängigkeit (ADR-0032).

Die Instanz läuft in einer eigenen Prozessgruppe. Sonst erreichte ein Ctrl-C im Terminal sie und den Entwicklungsmodus zugleich, und der Entwicklungsmodus schickte beim Beenden ein zweites Signal, das einen zweiten Shutdown der Instanz begänne. Der Entwicklungsmodus selbst erhält ein Ctrl-C zweimal, vom Terminal und weitergeleitet von `bun run`, und behält deshalb seinen Listener, statt beim zweiten Signal sofort zu enden und die Instanz zurückzulassen. Aus demselben Grund behandelt er `SIGHUP`: Schließt das Terminal, erreicht das Signal nur ihn, nicht die Instanz in ihrer eigenen Sitzung. Eine Instanz, die nach `SIGTERM` nicht innerhalb von 30 s endet, beendet er mit `SIGKILL`, damit ein hängender Shutdown weder den nächsten Neustart noch das Ende von `bun dev` blockiert.

Die Instanz endet mit dem Entwicklungsmodus, wie auch immer er endet, auch durch einen Fehler oder mit `SIGKILL`. Er startet sie über `dev-instance.ts` mit einer Pipe als Standardeingabe, in die er nie schreibt. Endet er, schließt der Kernel das schreibende Ende, die Instanz liest das Ende der Eingabe und schickt sich selbst `SIGTERM`, sodass derselbe Shutdown läuft wie nach einem Stopp durch den Entwicklungsmodus. `main.ts` reagiert nicht auf seine Eingabe, denn in Produktion (Docker, `bun start`) ist sie oft von Anfang an leer oder geschlossen. Erwogen wurden `PR_SET_PDEATHSIG`, das `Bun.spawn` nicht anbietet, und ein Hook beim Prozessende des Entwicklungsmodus, der der Instanz `SIGTERM` schickt; den erreicht ein `SIGKILL` nicht, und neben der Pipe schickte er ein zweites Signal.

## Generator

`bun run create-plugin --name <plugin>` (`packages/core/src/create-plugin.ts`) legt `packages/plugin-<plugin>` mit dem Paket `@workbench/plugin-<plugin>` an und ruft danach `bun install`, das das neue Paket mit seinen Abhängigkeiten im Workspace verknüpft und `bun.lock` ergänzt; ohne diesen Schritt fände das Paket `@workbench/sdk` nicht. Das Paket enthält das Manifest mit der Capability `database`, einen Einstieg, einen Test, der das Plugin mit dem Test-Harness startet, einen Contract mit dem Namen des Plugins, einen Client-Teil mit einer View und Texten in `en` und `de` und ein leeres Verzeichnis `migrations/`.

Das Verzeichnis der Migrationen bleibt leer. Eine Beispiel-Migration würde beim ersten Start angewandt; ändert der Entwickler sie danach zu seiner ersten echten Migration, erkennt der Runner das nicht (ADR-0008), und seine Datenbank hätte ein anderes Schema als jede neue. Ebenso enthält das Paket keine Beispiel-Operation und keine Beispiel-Tabelle; die zeigt das Referenz-Plugin.

Der Generator überschreibt nichts: Er legt das Verzeichnis des Pakets mit einem `mkdir` ohne `recursive` an, das scheitert, wenn es schon existiert, und schreibt dann erst die Dateien. Vorher lehnt er einen Namen ab, den der Kernel nicht laden würde (dieselbe Prüfung wie für das Manifest), und einen, den schon ein anderes Plugin-Paket deklariert (sonst `duplicate_plugin`); in jedem Fall schreibt er nichts. Scheitert das Schreiben einer Datei, entfernt er das Verzeichnis, das er selbst angelegt hat. Erwogen wurde, in ein temporäres Verzeichnis zu schreiben und es umzubenennen; `rename` ersetzt aber ein leeres Zielverzeichnis, das in der Zwischenzeit entstanden ist.

Die Vorlage steht als Text im Generator, nicht als eingechecktes Beispielpaket. Ein eingechecktes Paket prüfte `bun run check` zwar bei jedem Lauf mit Typen, Biome und Architekturtests, es wäre aber ein weiteres Plugin, das der Kernel entdeckt, das der Client bündelt und das im Image liegt. Der Test des Generators startet das erzeugte Paket stattdessen mit dem Test-Harness.

## Consequences

- Die Vorlage prüft kein Test mit `tsc`, Biome und den Architekturtests; das geschieht erst, wenn ein erzeugtes Paket im Repository liegt. Wer die Vorlage ändert, erzeugt ein Paket und ruft `bun run check`.
- Ein Neustart dauert so lange wie der Start der Instanz; Änderungen am Client erscheinen erst nach dem Neuladen der Seite.
- Stirbt der Entwicklungsmodus, während die Instanz schon nach seinem `SIGTERM` herunterfährt, erreicht sie ein zweites `SIGTERM` und endet sofort, ohne den Shutdown abzuschließen.
