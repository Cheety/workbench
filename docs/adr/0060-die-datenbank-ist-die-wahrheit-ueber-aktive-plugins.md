# Die Datenbank ist die Wahrheit über aktive Plugins

Bisher entdeckte der Kernel bei jedem Start die angebotenen Plugin-Pakete (ADR-0007, seit ADR-0059 die Artefakte der eingebauten Quellen), und die Instanz-Config `PLUGINS` bestimmte, welche davon er aktiviert. Spec #81 will, dass der Instanz-Admin Plugins installiert, aktiviert und deaktiviert, ohne dass der Betreiber die Umgebung oder das Image ändert (Stories 21, 22, 27). Welche Plugins installiert und aktiv sind, ist damit Zustand der Instanz, kein Teil ihrer Konfiguration (#87).

## Entscheidung

Die Tabelle `core.plugins` nennt je installiertem Plugin Herausgeber, Name, Version, Digest, Quelle (`built_in`), ob es aktiv ist (`active`), das Artefakt und den Zeitpunkt der Installation. Der Kernel aktiviert genau die Plugins, die dort als aktiv markiert sind; welche Artefakte eine Quelle sonst anbietet, spielt für den Start keine Rolle. `PLUGINS` entfällt ohne Übergang, denn es gibt noch kein Deployment, dessen Auswahl zu übernehmen wäre; eine gesetzte Variable ignoriert die Instanz.

**Erster Start.** Ist `core.plugins` leer, installiert die Instanz alle Artefakte der eingebauten Quellen und markiert genau die als aktiv, deren Manifest sie `essential` nennt. Das Flag steht im Manifest (`essential: true`, ohne Angabe `false`), der Build übernimmt es in die `artifact.json`, und die Instanz liest es von dort, ohne Code des Plugins auszuführen. Es wirkt nur bei dieser ersten Installation eingebauter Plugins; danach entscheidet allein die Markierung in der Datenbank. Mit der Workbench kommt nur `workbench/default-layout` als essentiell, damit eine frische Instanz eine Shell zeigt, ohne dass etwas läuft, was niemand gewählt hat.

Starten mehrere Instanzen gegen dieselbe leere Datenbank, installiert genau eine: Die Installation sperrt `core.plugins` in `SHARE ROW EXCLUSIVE` und prüft unter der Sperre erneut, ob die Tabelle leer ist. Ist schon ein Plugin installiert, liest ein Start die eingebauten Quellen gar nicht; ein Neustart hängt damit nicht von ihnen ab. Fehlt das Verzeichnis der Quellen beim ersten Start, installiert die Instanz nichts, warnt `built-in sources missing` und holt die Installation beim ersten Start nach, der es findet. Kann sie eine Quelle nicht lesen oder lehnt sie ein angebotenes Artefakt ab, installiert sie ebenso keines; sonst wäre die Tabelle nicht mehr leer, kein späterer Start läse die Quellen, und das fehlende Plugin, vielleicht das einzige essentielle, käme nie dazu.

**Entwicklungsmodus.** `bun dev` baut die eingebaute Quelle nach jeder Änderung neu. Damit die Instanz danach den neuen Code lädt, ersetzt ein Start im Entwicklungsmodus Version, Digest und Artefakt jedes eingebauten Plugins durch das, was die Quelle gerade anbietet, behält dabei, ob es aktiv ist, und installiert neue Plugins nach ihrem Flag `essential`. Eine laufende Instanz tut das nie.

**Laden.** Der Kernel erhält die aktiven Plugins als Entdeckung und ihre IDs als Auswahl; die Regeln für `requires`, Migrationen und Ladefehler bleiben, wie sie sind. Ein Ladefehler gehört jetzt zu einem als aktiv markierten Plugin; die Meldungen sagen „is marked active“ statt „is enabled in the instance config“.

## Erwogen und verworfen

- **`PLUGINS` als Startwert für eine leere Datenbank behalten.** Zwei Orte für dieselbe Frage; nach dem ersten Start wirkte eine geänderte Variable nicht mehr, ohne dass der Betreiber es merkt.
- **Alle eingebauten Plugins beim ersten Start aktivieren.** Story 27 verlangt, dass nichts läuft, was niemand gewählt hat; Referenz- und Tasks-Plugin wären in jeder Instanz aktiv.
- **Eine Liste essentieller Plugins im Core.** Der Core hinge von den Namen der Plugin-Pakete ab (vgl. ADR-0007); ein Herausgeber des Repositorys könnte ein eigenes Layout-Plugin nicht essentiell machen, ohne den Core zu ändern.
- **Bei jedem Start die eingebauten Quellen abgleichen** (fehlende installieren, neue Versionen übernehmen). Ein Image-Update änderte installierte Plugins ohne Bestätigung des Instanz-Admins, was Story 30 ausschließt; Updates kommen mit der Plugin-Verwaltung von #81. Nur der Entwicklungsmodus gleicht ab.
- **Advisory Lock statt Tabellensperre für den ersten Start.** Funktioniert ebenso, braucht aber einen eigenen Schlüssel neben dem der Migrationen; die Tabellensperre gilt nur für die Transaktion der Installation und betrifft eine Tabelle, die sonst niemand gleichzeitig schreibt.
- **Den Primärschlüssel allein den doppelten Einfügeversuch abwehren lassen.** Die zweite Instanz bräche mit einem Konflikt ab, statt die Installation der ersten zu übernehmen.

## Folgen

- ADR-0007 ist für das Aktivieren abgelöst: Der Kernel entdeckt keine Plugin-Pakete mehr, sondern lädt die Artefakte der als aktiv markierten Plugins aus der Datenbank (ADR-0061). Seine Regeln für Manifest, doppelte Plugin-IDs und Ladefehler gelten weiter.
- Ein Plugin wird bis zur Plugin-Verwaltung von #81 per SQL aktiviert oder deaktiviert (`UPDATE core.plugins SET active = … WHERE publisher = … AND name = …`); es wirkt mit dem nächsten Start.
- Neue Log-Einträge: `plugins installed` mit `plugins` und `active` nach dem ersten Start, `plugin not installed` für ein Artefakt, das die eingebaute Quelle anbietet, aber nicht besteht.
- Ein eingebautes Plugin, das ein späteres Image neu mitbringt, wird in einer bestehenden Instanz nicht installiert; das übernimmt die Plugin-Verwaltung.
