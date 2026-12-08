# Die Shell ist ein beim Build gebündelter Client; Plugins nennen ihren Client-Teil in der `package.json`

Stories 55, 66 und 69 verlangen (#25) eine Shell in React, die nach der Anmeldung das Default-Layout als eigenes Plugin mit einer View des Referenz-Plugins zeigt, ein Designsystem `@workbench/ui` auf Basis von shadcn/ui, das als einzige UI-Bibliothek der Plugins gilt, WCAG 2.2 AA, Tastaturbedienung und Texte in Übersetzungsdateien.

## Bündeln und Ausliefern

`bun run build` bündelt mit `Bun.build` einen erzeugten Einstieg, der die Shell aus `packages/core/src/client` startet und jeden Client-Teil als `() => import(…)` nennt, mit `splitting`: React und `@workbench/ui` landen einmal in der Shell, jeder Client-Teil in einem eigenen Chunk, den die Shell erst lädt, wenn sein Plugin aktiv ist. Das Stylesheet baut `@tailwindcss/cli` aus einer erzeugten Datei, die das Stylesheet von `@workbench/ui` importiert und die Verzeichnisse der Shell und der Client-Teile als `@source` nennt. Beides liegt mit dem Hash des Inhalts im Namen unter `assets/` im Verzeichnis aus `CLIENT_DIRECTORY`, ohne Angabe unter `dist/client/assets/` im Wurzelverzeichnis des Repositorys (außerhalb von `packages/`, deren Quellen die Architekturtests prüfen), daneben `index.html`. Die Instanz liest das Verzeichnis beim Start und liefert nur Dateien aus, die darin lagen; ein Pfad wird nie auf das Dateisystem abgebildet. Das Image baut den Client in einer eigenen Stufe mit den Entwicklungsabhängigkeiten und übernimmt nur `dist/`.

Überholt durch ADR-0056: Der Einstieg startet nur noch die Shell und nennt keinen Client-Teil; jeder Client-Teil ist ein eigener Einstieg desselben `Bun.build`, dessen Chunk die Shell über den Pfad aus `catalogs.json` lädt, wenn sie ihn braucht, nicht schon, weil sein Plugin aktiv ist.

Abgelöst durch ADR-0059: Der Herausgeber baut den Client-Teil zu einem Artefakt (ADR-0057), auch die eingebauten Plugins kommen als Artefakte aus der eingebauten Quelle, und die Instanz bündelt keinen Client-Teil mehr. Der Einstieg der Shell stellt den Chunks React, `@workbench/ui` und `@workbench/sdk/client` über eine Import Map bereit.

Erwogen wurden:

- den Client beim Start der Instanz zu bauen, nur mit den Client-Teilen der aktiven Plugins. Dann bräuchte das Laufzeit-Image Bundler, Tailwind und dessen native Binaries, jeder Start dauerte Sekunden länger, und ein Fehler im Client-Code zeigte sich erst in Produktion.
- Vite oder `bun-plugin-tailwind`. Beides wäre eine weitere, nicht freigegebene Abhängigkeit; `Bun.build` bündelt TSX selbst, und die CLI ist Tailwinds eigener Weg ohne Bundler.
- die programmatische API von `@tailwindcss/node`. Sie ist nicht als öffentliche Schnittstelle dokumentiert.

## Client-Teile und aktive Plugins

Ein Plugin-Paket nennt seinen Client-Teil in `workbench.plugin.client`, wie Einstieg und Migrationen (ADR-0007, ADR-0008); `bun run build` findet ihn über dieselbe Entdeckung wie der Kernel. Der Client-Teil exportiert `defineClientPlugin()` aus `@workbench/sdk/client`: Texte, Views und, für ein Layout-Plugin, das Layout. Welche Plugins aktiv sind, erfährt die Shell nach der Anmeldung aus `GET /api/plugins`, das wie `GET /api/operations` ein Token oder eine Session braucht. Das Layout stellt das erste aktive Plugin in Aktivierungsreihenfolge, das eines hat. Stellen mehrere aktive Plugins ein Layout bereit, gewinnt dieses erste, und die Shell übergeht die Layouts der übrigen ohne Meldung; ihre Views zeigt sie trotzdem. Das ist eine Übergangsregel: Welches Plugin das Default-Layout ersetzen darf, regelt der Override (Story 62).

Überholt durch ADR-0056: Texte, Views, Commands, Region-Beiträge, Setting-Labels und ob ein Layout kommt, stehen im Katalog in `workbench.plugin.catalog`; `defineClientPlugin(catalog, code)` liefert nur noch den Code zu den IDs des Katalogs. `GET /api/plugins` trägt den Katalog und den Pfad des Chunks jedes aktiven Plugins mit Client-Teil.

Erwogen wurden:

- die Liste der aktiven Plugins in `index.html` einzubetten. Die Seite müsste je Anfrage erzeugt werden, und ein eingebettetes Skript verlangte eine weichere Content-Security-Policy.
- feste Verzeichnisse wie `src/client/` als Client-Teil. Das wäre Verdrahtung über Namen statt über eine ausdrückliche Angabe. Das Verzeichnis `src/client/` bestimmt nur, welche Dateien `tsconfig.client.json` mit den Typen des Browsers prüft; die DOM-Typen weichen unter `exactOptionalPropertyTypes` von denen aus `@types/bun` ab (etwa `RequestInit.body`), deshalb prüft `tsc` Server und Browser in zwei Läufen.

## Designsystem und die Grenze der UI-Bibliotheken

`@workbench/ui` enthält nur die shadcn/ui-Komponenten, die die Shell braucht (Button, Input, Label auf Radix, Card, ein Link zum Hauptbereich), die Theme-Tokens als CSS-Variablen und `useMessages()`. Die Komponenten sind von Hand nach shadcn/ui übernommen, ohne dessen CLI; `class-variance-authority`, `clsx` und `tailwind-merge` sind die Abhängigkeiten, die diese Komponenten selbst mitbringen. Der Nutzer hat `class-variance-authority`, `clsx`, `tailwind-merge` und `@tailwindcss/cli` am 2026-11-30 ausdrücklich als Teil der Werkzeugkette aus shadcn/ui und Tailwind freigegeben.

Im Client-Teil eines Plugins, also in den Dateien im Verzeichnis der Datei aus `workbench.plugin.client`, gilt eine Allowlist (`foreign_client_import`): eigene Dateien in diesem Verzeichnis über relative Pfade, darunter die Texte als JSON, aber nichts unter `node_modules`, `@workbench/ui`, `@workbench/sdk/client`, `react`, `react/jsx-runtime` und der Contract eines Plugins. Alles andere lehnt der Architekturtest ab, auch ein Stylesheet-Paket ohne React-Abhängigkeit wie `bootstrap/dist/css/bootstrap.css` oder ein Paket, das nicht installiert ist. Ebenso lehnt er einen relativen Import ab, der das Verzeichnis verlässt: Über eine Datei des Plugins daneben, für die nur die schwächere Regel unten gilt, erreichte der Client-Teil sonst jedes Paket, und der Bundler nähme es in seinen Chunk auf. Braucht ein Client-Teil mehr, wächst die Allowlist ausdrücklich.

Für den übrigen Code eines Plugins erkennt der Architekturtest eine UI-Bibliothek daran, dass ihr installiertes Paket `react` in `dependencies` oder `peerDependencies` nennt (`foreign_ui_library`); erlaubt sind `@workbench/ui`, React selbst und Plugin-Pakete. Beide Regeln nehmen Tests aus, die etwa `react-dom/server` nutzen dürfen.

Erwogen wurden:

- eine Liste bekannter UI-Bibliotheken (Radix, MUI, …) als Denylist. Sie wäre nie vollständig.
- nur die Erkennung über die Abhängigkeit von `react`, auch im Client-Teil. Sie übersieht ein CSS-Framework ohne React-Abhängigkeit und jedes Paket, das (noch) nicht installiert ist; die Story verlangt aber, dass jeder Import einer anderen UI-Bibliothek abgelehnt wird.
- die Allowlist für das ganze Plugin. Der Server-Teil braucht Pakete wie `zod`, die keine UI sind; dort bleibt die Erkennung über `react`.

## Texte

Jedes Paket mit Client-Code hält seine Texte in `messages/<locale>.json`, je eine Datei für `en` und `de`; `satisfies Translations<typeof en>` lässt `tsc` scheitern, wenn einer Sprache ein Schlüssel fehlt. `negotiateLocale()` wählt nach der ersten passenden Primärsprache aus `navigator.languages`, sonst `en`, und die Shell setzt `lang` und den Titel der Seite aus ihren Texten; `index.html` enthält keinen Text. Erwogen wurde eine i18n-Bibliothek; sie ist nicht freigegeben, und Platzhalter oder Pluralformen braucht noch kein Text.

## End-to-End-Test

Der End-to-End-Test ist ein `bun test` mit der Bibliothek `playwright` (ohne deren Test-Runner) und axe-core, damit er Teil von `bun run check` ist. Er ruft `bun run build` mit einem eigenen temporären Verzeichnis in `CLIENT_DIRECTORY`, legt mit `create-user` einen Nutzer an, startet `main.ts` als eigenen Prozess gegen eine frische Datenbank und mit demselben `CLIENT_DIRECTORY` und treibt Chromium; `dist/client` bleibt unberührt. Erwogen wurde, die Instanz im Testprozess zusammenzusetzen; dann prüfte der Test nicht, was ein Betreiber startet. Ebenfalls erwogen wurde, in das gemeinsame `dist/client` zu bauen; dann überschriebe jeder Testlauf den Client, den ein lokal gestarteter Server ausliefert, und zwei Läufe zugleich störten einander.

## Consequences

- Nach jeder Änderung am Client-Code braucht ein lokal gestarteter Server ein neues `bun run build`; ohne gebauten Client meldet er `client bundle missing`.
- `bun run check` braucht Chromium in der Version von Playwright; die CI installiert es vor dem Prüfbefehl.
- Ein Plugin kann noch keine Region außer über seine Views beitragen, keine View an eine bestimmte Region binden und kein Layout ersetzen, ohne erstes aktives Layout-Plugin zu sein; das folgt mit dockview, Story 65 und dem Override.
