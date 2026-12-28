# Der Downgrade prüft abhängige Objekte und neue Pflichtspalten vorab

ADR-0073 ließ den Downgrade nur prüfen, ob das Artefakt des Snapshots alle Migrationen seiner Zeilen in `core.migrations` hat; Abhängigkeiten von Objekten außerhalb des Schemas prüfte er nicht vorab, weil sie sich bis zum Neustart ändern können. Zwei Fälle ließen deshalb erst den nächsten Start scheitern, und der Instanz-Admin erfuhr es nicht beim Auslösen, sondern beim Neustart (#223):

- Ein Objekt außerhalb des Schemas hängt daran, etwa eine View eines anderen Plugins. `DROP SCHEMA … CASCADE` nähme sie mit; das Zurückspielen lehnt deshalb ab.
- Eine Core-Tabelle, aus der der Snapshot Zeilen zurückspielt, hat seit dem Snapshot eine `NOT NULL`-Spalte bekommen. Fügt das Zurückspielen ganze Zeilen des Snapshots ein (`restored.*`), setzt `jsonb_populate_record` jede Spalte, die eine Zeile des Snapshots nicht nennt, auf `NULL`, auch wenn die Spalte einen Default hat, und das Einfügen verletzt die Spalte. Die Kollaborations-Dokumente und ihre Updates fügt es mit benannten Spalten ein; dort bekommt eine neue Spalte ihren Default, scheitert also nur ohne Default.

## Entscheidung

**Eine Regel, zwei Aufrufer.** `findRestoreObstacles` in `plugin-snapshot-restores.ts` nennt beides: die Objekte außerhalb des Schemas, die davon abhängen (wie bisher `findDependentsOutside`), und jede `NOT NULL`-Spalte einer Core-Tabelle, aus der der Snapshot mindestens eine Zeile hält und die beim Zurückspielen keinen Wert bekäme: Füllt das Zurückspielen die Spalte aus dem Snapshot, ist sie ein Hindernis, sobald eine Zeile des Snapshots sie nicht kennt oder dort `null` hält (eine Spalte, die erst seit dem Snapshot `NOT NULL` ist, wie es Core-Migrationen mit `SET NOT NULL` tun); füllt es sie nicht, nur ohne Default und Identity. Welche Tabellen es ganz und welche es mit welchen Spalten einfügt, steht an einer Stelle (`WHOLE_ROW_CORE_TABLES`, `NAMED_COLUMN_CORE_TABLES`), aus der Einfügen und Prüfung lesen. `core.downgradePlugin` lehnt einen solchen Snapshot mit dem neuen Code `core.plugin_snapshot_restore_blocked` (409) ab und nennt Objekte und Spalten in `detail`; der Start prüft dieselbe Regel weiter, bevor er das Schema löscht, denn bis zum Neustart kann eine View oder eine Core-Migration hinzukommen. Das Zurücknehmen eines eingereihten Updates spielt keinen Snapshot zurück und wird nicht geprüft.

**Ein eigener Code statt `core.plugin_snapshot_not_restorable`.** Dieser sagt, dass dem Artefakt Migrationen fehlen, und die Shell zeigt genau das; der Snapshot selbst ist dort kaputt. Bei `core.plugin_snapshot_restore_blocked` ist der Snapshot heil, und der Instanz-Admin kann das Hindernis entfernen. Der Code ist eine additive Änderung der Operation.

## Erwogen und verworfen

- **Mit dem Default zurückspielen.** Das Einfügen nennte nur die Spalten des Snapshots, eine neue Spalte bekäme ihren Default. Eine Pflichtspalte ohne Default (befüllt per Backfill) bliebe trotzdem nicht zurückspielbar, die Regel bräuchte also ohnehin die Vorabprüfung, und jede Einfüge-Anweisung des Zurückspielens müsste ihre Spaltenliste zur Laufzeit aus dem Snapshot bilden. Für die seltene Lage, dass ein Core-Update zwischen Snapshot und Downgrade eine Pflichtspalte bringt, ist die Ablehnung beim Auslösen die kleinere Änderung.
- **Das Zurückspielen probeweise im Downgrade ausführen** (in einem Savepoint, danach zurückrollen). Es sperrte das Schema des laufenden Plugins exklusiv und führte Migrationen des Plugins in einer Anfrage des Instanz-Admins aus.
- **Nur beim Start prüfen** (ADR-0073). Der Admin erführe vom Hindernis erst, wenn die Instanz nicht mehr startet.

## Folgen

- Ein Snapshot ist nach einem Core-Update, das eine Pflichtspalte in eine der Tabellen bringt, deren Zeilen er ganz zurückspielt, nicht mehr zurückspielbar, auch wenn die Spalte einen Default hat; in den Tabellen der Kollaborations-Dokumente nur, wenn sie keinen Default hat.
- Entsteht ein Hindernis zwischen Downgrade und Neustart, scheitert der Start wie bisher, nichts ist geändert, der Snapshot bleibt vorgemerkt, und der Fehler nennt das Hindernis.
- `core.listInstalledPlugins` bietet einen solchen Snapshot weiter an; erst der Downgrade lehnt ihn ab.
