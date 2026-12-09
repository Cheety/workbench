# Deinstallieren löscht die Daten eines Plugins erst beim nächsten Start

#92 verlangt, dass der Instanz-Admin ein Plugin deinstalliert und wählt, ob seine Daten bleiben oder verschwinden: Schema, Einträge im Objekt-Register, Links, Settings, Jobs und Snapshots. Nach ADR-0062 wirkt jede Plugin-Verwaltung erst nach einem Neustart; das deinstallierte Plugin läuft bis dahin weiter und schreibt womöglich in genau die Daten, die verschwinden sollen.

## Entscheidung

**Die Installation verschwindet sofort, die Daten beim nächsten Start.** `core.uninstallPlugin` löscht die Zeile in `core.plugins` und, bei `data: "delete"`, merkt die Löschung in der neuen Tabelle `core.plugin_data_deletions` vor (Migration `0069`). Der Start löscht die vorgemerkten Daten, bevor er eingebaute Plugins installiert und Plugins lädt; je Plugin in einer Transaktion, die zuerst die Vormerkung entfernt. So schreibt kein laufendes Plugin mehr in die Daten, und eine Löschung, die scheitert, bleibt vorgemerkt und lässt den Start scheitern, statt halb gelöscht weiterzulaufen.

**Was zu den Daten eines Plugins gehört.** Sein Schema samt Migrationsstand in `core.migrations`, seine Objekte im Objekt-Register mit ihren Links und Dokumenten (per Fremdschlüssel), die Links seiner Link-Typen, Werte und Sperren seiner Settings, seine Jobs, die Zustellungen an seine Event-Handler, die Freigaben seiner Overrides und die persönlichen Tastenkürzel seiner Commands. Die Zuordnung folgt den Namen, die der Core ohnehin vergibt: Schema `plugin_<publisher>__<name>`, `plugin` im Objekt-Register und in den Override-Freigaben, die Plugin-ID als `subscriber` einer Zustellung und Präfix `<plugin>.` bei Link-Typen, Settings, Jobs und Tastenkürzeln (`core.shortcuts`). Eine Freigabe, mit der ein anderes Plugin eine View oder einen Command dieses Plugins überschreibt, gehört dem anderen Plugin und bleibt.

**Nur die eigenen Daten.** `DROP SCHEMA … CASCADE` nähme auch Objekte außerhalb des Schemas mit, die davon abhängen: eine View, eine Spalte eines seiner Typen samt Werten, einen Fremdschlüssel im Schema eines anderen Plugins. Deshalb sucht die Löschung vorher im Katalog (`pg_depend`) alles, was das Löschen des Schemas mitnähme, und scheitert mit `PluginSchemaDependedOnError`, sobald etwas davon außerhalb des Schemas liegt; Teile eines Objekts im Schema (TOAST, Regeln, Trigger eines Fremdschlüssels) zählen zum Schema. Auch einen Fremdschlüssel lehnt sie ab, obwohl `CASCADE` nur die Constraint und keine Zeilen löschte: Er gehört einem anderen Plugin, und sein Besitzer soll entscheiden, nicht die Löschung.

**Die letzte Wahl gilt.** Wird dieselbe ID erneut installiert und wieder deinstalliert, zieht `data: "keep"` eine noch ausstehende Löschung zurück. Eine Installation zwischen Deinstallieren und Neustart zieht sie nicht zurück: Die neue Installation startet ohne die alten Daten.

**Abhängige Plugins.** Deinstallieren scheitert wie Deaktivieren mit `core.plugin_required` (409), solange ein als aktiv markiertes Plugin das Ziel per `requires` voraussetzt; `detail` nennt diese Plugins. Ein eigener Code für dieselbe Lage brächte Aufrufern nichts, sie reagieren gleich: die abhängigen Plugins zuerst deaktivieren.

**Vorschau.** `core.previewPluginUninstallation` nennt in `foreignLinks` die Zahl der Links anderer Plugins, also mit einem Link-Typ eines anderen Plugins, auf oder von einem Objekt des Plugins, die das Löschen der Daten mitnimmt, und in `requiredBy` die abhängigen Plugins.

**Audit.** Der Eintrag nennt Plugin, Version, Digest, Quelle (bei einem eingebauten oder einem Plugin, dessen Quelle entfernt ist, keine) und in der neuen Spalte `subject_plugin_data` die Wahl, `kept` oder `deleted`.

## Erwogen und verworfen

- **Sofort löschen, in der Operation.** Das laufende Plugin hielte Verbindungen, Jobs und Event-Handler, die nach dem Commit wieder in sein gelöschtes Schema schreiben oder an fehlenden Tabellen scheitern; ein `DROP SCHEMA` wartet außerdem auf Sperren laufender Abfragen. Das widerspricht ADR-0062.
- **Die Daten als Teil des Plugins aufbewahren und nur ausblenden.** Behielte Speicher und personenbezogene Daten auf unbestimmte Zeit, obwohl der Instanz-Admin ihr Löschen gewählt hat.

## Folgen

- Hängt ein Objekt eines anderen Schemas vom Schema des Plugins ab, scheitert der Start, bis der Betreiber die Abhängigkeit entfernt; die Instanz bleibt so lange „nicht bereit“.
- Bis zum nächsten Start bleiben die Daten lesbar, auch für andere Plugins. `core.getRestartStatus` und `core.listInstalledPlugins` melden einen ausstehenden Neustart, solange ein deinstalliertes Plugin noch läuft oder eine Löschung vorgemerkt ist.
- Die Daten eines Plugins löscht je Tabelle eine Anweisung in einer Transaktion. Bei sehr vielen Objekten, Links oder Jobs kann das den Start verlängern und an die 60-Sekunden-Grenze für Anweisungen aus `docs/coding_standards.md` stoßen; dann gehört das Löschen in Batches. Folgearbeit, sobald ein Plugin so viele Daten hat.
- Snapshots (siehe `GLOSSARY.md`) gibt es noch nicht; sobald es sie gibt, löscht derselbe Schritt sie mit. Folgearbeit.
- Sein Service-Account, Layouts, Secrets und seine Rechte in eigenen Rollen (`core.role_rights` mit `right_name` unter `<plugin>.`) bleiben vorerst stehen; die Rechte sind Konfiguration der Autorisierung und brauchen eine eigene Entscheidung. Folgearbeit.
- Deinstalliert der Instanz-Admin alle Plugins, installiert der nächste Start die eingebauten wieder, wie bei einer frischen Instanz. Im Entwicklungsmodus (`bun dev`) übernimmt jeder Start die gebauten eingebauten Plugins nach `core.plugins`, ein deinstalliertes eingebautes Plugin ist nach jedem Neustart also wieder installiert, aktiv nur mit `essential`. Eine vorgemerkte Löschung läuft in beiden Fällen vorher; es kommt ohne seine Daten zurück.
