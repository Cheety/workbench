# Snapshots je Plugin vor Updates

#93 verlangt, dass der Instanz-Admin Updates findet und bestätigt installiert und dass vor der Migration auf die neue Version ein Snapshot entsteht, aus dem ein Downgrade (#94) die Daten des Plugins zurückholen kann. Nach ADR-0062 wirkt jede Plugin-Verwaltung erst nach einem Neustart, und nach ADR-0070 vertraut die Instanz nur, was der Instanz-Admin je Version und Digest bestätigt hat. Migrationen laufen beim Start, mehrere Prozesse können gleichzeitig starten, und eine Migration eines Plugins ist nicht umkehrbar.

## Entscheidung

**Updates finden.** `core.checkForUpdates` holt jede Quelle erneut und speichert ihr Angebot; dieselbe Suche läuft täglich als Cron-Job `core.checkForUpdates` (`0 4 * * *`). Verfügbar ist je Plugin aus einer Quelle die neueste angebotene Version mit Digest, die nach SemVer neuer ist als die installierte; `core.listInstalledPlugins` nennt sie in `availableUpdate`. Eine Quelle, die nicht antwortet, behält ihr letztes Angebot und verhindert die Suche bei den anderen nicht. Eingebaute Plugins kommen mit dem Image und bekommen keine Updates über Quellen.

**Ein Update ist eine bestätigte Installation.** `core.updatePlugin` nimmt dieselbe Eingabe wie `core.installPlugin` (`version`, `digest`, `isFullAccessAcknowledged`) und durchläuft dieselben Prüfungen mit denselben Codes; der Code dafür ist derselbe, nicht kopiert. Neu sind `core.plugin_update_not_newer` (409), wenn die bestätigte Version nicht neuer ist, und `core.plugin_installation_changed` (409), wenn ein bedingtes `UPDATE … WHERE version = <geprüfte Version>` keine Zeile trifft, weil jemand das Plugin während der Prüfung aktualisiert oder deinstalliert hat. Wie Deaktivieren und Deinstallieren (ADR-0062, ADR-0071) scheitert ein Update mit `core.plugin_required` (409), solange ein als aktiv markiertes Plugin das Ziel in einer Range voraussetzt, die die neue Version nicht erfüllt; es nimmt dafür dieselbe Tabellensperre auf `core.plugins` wie Aktivieren und Deaktivieren, damit kein gleichzeitiges Aktivieren ein solches Plugin dazwischen markiert. Ein Downgrade über diese Operation gibt es nicht; das ist #94.

**Die ersetzte Version merken, nicht den Snapshot sofort nehmen.** Das Update schreibt die neue Version in `core.plugins` und merkt die ersetzte in `replaced_version`, `replaced_digest` und `replaced_artifact` (Migration `0070`, ein `CHECK` verlangt alle drei oder keine). Ein zweites Update vor dem Neustart behält die zuerst ersetzte Version (`COALESCE`): Sie ist die, deren Daten in der Datenbank stehen. Solange ein als aktiv markiertes Plugin eine ersetzte Version hat, steht ein Neustart aus.

**Den Snapshot nimmt der Start, unter der Sperre der Migrationen.** Vor dem Laden der Plugins nimmt der Start dieselbe Advisory-Sperre wie die Migrationen und hält je als aktiv markiertem Plugin mit ersetzter Version in einer Transaktion einen Snapshot fest: Er sperrt die Zeile, prüft die ersetzte Version erneut, kopiert das Schema des Plugins (Tabellen als `jsonb` je Zeile, Sequenzen mit `last_value` und `is_called`) und seine Zeilen in den Tabellen des Cores (`core.migrations`, Objekt-Register, Links seiner Link-Typen, Werte und Sperren seiner Settings, Jobs) nach `core.plugin_snapshots` und `core.plugin_snapshot_rows`, löscht alle bis auf die letzten drei Snapshots des Plugins und leert die ersetzte Version. Ein zweiter, gleichzeitiger Start wartet auf die Sperre, findet danach keine ersetzte Version mehr und nimmt keinen. Scheitert der Snapshot, scheitert der Start, bevor das Plugin migriert.

**In derselben Datenbank.** Snapshot und Daten liegen in Postgres; was das Backup der Datenbank sichert, sichert auch die Snapshots (ADR-0002). Das Artefakt der ersetzten Version bleibt im Snapshot, damit ein Downgrade es nicht erneut aus einer Quelle holen muss.

## Erwogen und verworfen

- **Den Snapshot in `core.updatePlugin` nehmen.** Bis zum Neustart läuft die alte Version weiter und schreibt; der Snapshot wäre beim Migrieren veraltet. Erst der Start, vor dem Laden, sieht den Stand, den die Migration ändert.
- **Ein Schema-Klon (`CREATE TABLE … AS`) je Snapshot.** Bewahrte Spaltentypen genau, legte aber je Snapshot neue Schemas an, die Migrationen, Deinstallation (ADR-0071) und Rechte berücksichtigen müssten. `jsonb` je Zeile hält Snapshots in zwei Tabellen des Cores, die der Core allein besitzt.
- **`pg_dump` aus der Instanz.** Bräuchte ein Binary im Image und eine zweite Verbindung außerhalb der Transaktion; Sperre und Prüfung der ersetzten Version liefen nicht mehr atomar zusammen.

## Folgen

- Ein Snapshot kopiert alle Zeilen eines Plugins in einer Transaktion. Bei sehr großen Plugins verlängert das den Start und stößt an die Grenze für Anweisungen aus `docs/coding_standards.md`; dann gehört das Kopieren in Batches. Folgearbeit, sobald ein Plugin so viele Daten hat.
- Ein inaktives Plugin bekommt seinen Snapshot erst beim ersten Start, der es lädt; bis dahin migriert es auch nicht.
- Der Cron-Job holt die Quellen innerhalb seiner Transaktion, weil Jobs keine Vorbereitung außerhalb kennen. Damit begrenzt die Frist eines Versuchs (`PLUGIN_HOOK_TIMEOUT_MS`, Standard 10 s) die Suche, nicht die 15 s je Quelle: Antwortet eine Quelle langsamer, scheitert der Versuch, ohne etwas zu speichern, und die Wiederholungen der Queue greifen. Hält eine Quelle das dauerhaft, braucht der Job eine Vorbereitung außerhalb der Transaktion. Folgearbeit.
- Zurückspielen kann die Instanz einen Snapshot noch nicht; das ist #94.
- Mit `data: "delete"` löscht der nächste Start mit den Daten auch die Snapshots des Plugins (ADR-0071).
