# Der Katalog eines Client-Teils ist ein Datenmodul neben dem Code; die Shell lädt den Code erst bei Bedarf

Die Shell lud beim Start den Client-Teil jedes aktiven Plugins, weil erst sein Code verriet, welche Views, Commands, Region-Beiträge, Texte und Setting-Labels er mitbringt, und der Service Worker cachte jede Datei des Releases vorab (ADR-0032, ADR-0040). Mit hunderten Plugins wächst der Start damit linear, auch mit Plugins, die der Nutzer nie öffnet. #82 verlangt, Deklaration und Code zu trennen: Was ein Plugin beiträgt, liegt als Daten vor, die Instanz liefert diese Daten aller aktiven Plugins in einer Antwort, und die Shell lädt den Chunk eines Plugins erst, wenn sie etwas davon braucht.

## Katalog und Code

Der **Katalog** eines Client-Teils ist ein eigenes Modul, das das Plugin-Paket in `workbench.plugin.catalog` nennt, neben dem Code in `workbench.plugin.client`. Es exportiert `defineClientCatalog()` aus `@workbench/sdk/client` und enthält nur Daten:

- `messages`: die Texte je Locale, wie bisher als JSON importiert;
- `views`: ID, Titel als Schlüssel eines Textes, erlaubte Regionen;
- `commands`: ID, Titel, optional ein Shortcut und die Art; ein Operation-Command nennt zusätzlich seine Operation;
- `contributions`: ID, Region, Platz und Reihenfolge eines Region-Beitrags;
- `settings`: die Setting-Labels wie bisher;
- `layout: true`, wenn der Code ein Layout liefert.

Der **Code** ist der Client-Teil in `workbench.plugin.client`. Er exportiert `defineClientPlugin(catalog, code)`: je View und je Region-Beitrag eine Komponente, je Operation-Command `input`, je Client-Command `run` und, wenn der Katalog es ankündigt, das Layout, jeweils unter der ID aus dem Katalog. TypeScript leitet aus dem Katalog die IDs ab und lässt `tsc` scheitern, wenn dem Code eine fehlt, ein Command die falsche Art Code bekommt oder der Code ein Layout ohne Ankündigung liefert. Der Katalog verweist nur über IDs auf den Code, nie umgekehrt auf Komponenten.

`bun run build` importiert jedes Katalog-Modul, prüft es gegen das Schema aus `packages/core/src/client/client-catalog.ts` und schreibt die Kataloge aller Plugin-Pakete als JSON nach `catalogs.json` neben `index.html`, je Plugin mit dem Pfad des Chunks seines Codes. Texte, die der Katalog nicht nennt, lässt es weg; der Code bringt seine Texte selbst mit. Ein ungültiger Katalog lässt den Build scheitern (`ClientBuildError`). Die Instanz liest `catalogs.json` beim Start mit den übrigen Dateien des Clients und hängt in `GET /api/plugins` an jedes aktive Plugin mit Client-Teil `client: { catalog, chunk }` an; sie führt dafür keinen Code eines Plugins aus. Fehlt die Datei, gilt der Client wie bisher als unvollständig (`client bundle missing`).

Überholt durch ADR-0059: `catalogs.json` entfällt. Der Katalog liegt als `catalog.json` im Artefakt jedes Plugins; die Instanz prüft ihn beim Lesen der eingebauten Quellen und nennt in `GET /api/plugins` Katalog, Chunk und Stylesheet aus dem Artefakt.

Erwogen wurden:

- **(a) den Katalog beim Build aus `defineClientPlugin` zu ziehen**, Komponenten weiter in derselben Definition. Der Build müsste dann den ganzen Code des Client-Teils unter Bun ausführen, mit React, `@workbench/ui` und allem, was ein Modul beim Import tut; ein Zugriff auf `window` oder `document` auf oberster Ebene ließe den Build scheitern. Der Katalog wäre ein Nebenprodukt des Codes, und ein Herausgeber, der später sein Artefakt selbst baut (#81), müsste denselben Extraktor mitbringen.
- **(b) den Katalog als eigene Datei je Plugin neben dem Code**, gewählt. Als JSON-Datei verlöre er die Prüfung durch `tsc`, dass Titel und Labels Schlüssel der Texte sind und der Code jede ID bedient; deshalb ist er ein TypeScript-Modul, das nur Daten exportiert. Der Build führt nur dieses Modul aus, nicht den Code mit den Komponenten.
- den Katalog als Teil der Server-Definition (`definePlugin`). Die Instanz hätte ihn dann ohne Build, aber Texte und Regionen sind Sache des Clients, und der Server-Teil müsste die Texte des Clients importieren.

Damit ändert sich `defineClientPlugin`, die öffentliche API des SDK, mit Bruch: Die bestehenden Client-Teile, der Generator von `bun run create-plugin` und die Test-Plugins sind im selben Change umgestellt. Es gibt keine Plugins außerhalb des Repositorys, die eine Übergangszeit bräuchten.

## Laden bei Bedarf

Die Shell fragt nach der Anmeldung `GET /api/plugins` und baut Navigation, Command-Palette, Shortcuts, Setting-Labels und die Plätze der Region-Beiträge allein aus den Katalogen. Das Layout stellt wie bisher das erste aktive Plugin, dessen Katalog `layout: true` sagt (ADR-0032, ADR-0048); nur dessen Chunk lädt sie beim Start. Jeden anderen Chunk lädt sie mit `import()` über den Pfad aus dem Katalog, wenn sie

- eine View rendert, also beim Öffnen oder wenn sie als sichtbarer Tab einer Region erscheint,
- einen Region-Beitrag rendert, oder
- einen Command ausführt; ein Operation-Command braucht den Code für `input`.

Jeder Chunk wird höchstens einmal zugleich geladen; scheitert das Laden, versucht die Shell es beim nächsten Bedarf erneut. Scheitert der Chunk oder fehlt ihm die Komponente zu einer ID, zeigt nur die betroffene View oder der betroffene Beitrag den Hinweis, dass das Plugin nicht geladen werden konnte, und ein Command meldet den Fehler wie eine gescheiterte Operation; Shell und andere Plugins laufen weiter. Scheitert der Chunk des Layouts, zeigt die Shell statt des Layouts diesen Hinweis.

Overrides (ADR-0048) ersetzen eine View oder einen Command weiter über die ID; die Shell lädt dann den Chunk des ersetzenden Plugins.

## Bündeln

`bun run build` bündelt Shell und den Code jedes Client-Teils in einem `Bun.build` mit `splitting` als je eigenen Einstieg; die Shell nennt keinen Client-Teil mehr. Gemeinsamer Code wie React und `@workbench/ui` liegt in Chunks, die der Einstieg der Shell statisch importiert, damit Shell und Plugins dieselben Module und Kontexte teilen. Aus der Metadatei des Builds (`metafile`) ergibt sich, welche Dateien die Shell braucht: ihr Einstieg und alles, was er statisch importiert, dazu Stylesheet, Theme-Hinweis und Icons. Alle übrigen Dateien unter `assets/` sind Plugin-Chunks.

## Service Worker

Der Service Worker cacht beim Installieren nur noch die Seiten und die Dateien der Shell. Plugin-Chunks des Releases, die die Liste des Builds getrennt nennt, cacht er beim ersten Abruf in denselben Cache und liefert sie danach aus ihm; eine Datei außerhalb beider Listen reicht er wie bisher nicht durch `respondWith`. Der Cache heißt weiter `workbench-shell-<hash>`, der Hash über alle Dateien des Releases, Plugin-Chunks eingeschlossen; ein neues Release ersetzt damit Shell und Plugin-Chunks.

Erwogen wurde, Plugin-Chunks gar nicht zu cachen. Dann zeigte eine offline geöffnete Shell zwar Navigation und Commands, aber keine View, die der Nutzer schon einmal geöffnet hatte.

## Weiterentwicklung zum Artefakt

Der Katalog ist Daten und der Code je Plugin ein eigener Einstieg; die Shell kennt Plugins nur über `GET /api/plugins` und lädt ihren Code über den Pfad aus dem Katalog. Baut später der Herausgeber das Artefakt (#81), legt er Katalog und Chunks hinein, und die Instanz liefert dieselbe Antwort aus dem Artefakt statt aus `catalogs.json`. Was dann fehlt, ist, dass ein getrennt gebauter Chunk React und `@workbench/ui` aus der Shell bekommt, statt sie selbst zu bündeln; das entscheidet #81.

Beiträge zu Extension Points (#37) stehen heute nur in der Server-Definition und haben keine Komponente im Client. Bekommen sie eine, kommen sie als weitere Liste mit IDs in den Katalog und als Komponenten je ID in den Code, nach demselben Muster wie Region-Beiträge.

## Consequences

- Ein Plugin-Paket mit Client-Teil nennt in `workbench.plugin` neben `client` auch `catalog`; fehlt eines von beiden, lehnt die Entdeckung das Paket ab.
- Der Start der Shell lädt außer der Shell nur den Chunk des Layouts. Ein Test in `bun run check` misst das mit etwa 200 erzeugten Plugins und hält die Zahl und Größe der Anfragen in einem Budget.
- Eine View, ein Beitrag oder ein Command eines Plugins zeigt beim ersten Gebrauch kurz einen Ladezustand.
- Ohne Netz zeigt eine Shell nur die Views, deren Chunk sie in diesem Release schon einmal geladen hat.
