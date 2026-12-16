# Ein Snapshot entsteht nur unter einer Version, die gestartet ist

Der Start nannte einen Snapshot nach der ersetzten Version (ADR-0072). Scheitert Version 4 beim Laden und aktualisiert der Admin vor einem erfolgreichen Start auf 5, ist 4 die ersetzte Version: Der nächste Start hielt einen Snapshot unter 4 fest, der die Daten von 3 enthält, und die Downgrade-Liste bot 4 an, eine Version, die nie lief (#222). Ob eine Version gestartet ist, hielt bisher nichts fest: `core.started_plugins` nennt jedes Plugin, das der Start zu laden versucht hat, auch eines, das danach scheitert.

## Entscheidung

**Der Start merkt den Digest jeder Version, die er geladen und aktiviert hat,** in der neuen Spalte `core.plugins.started_digest` (Migration `0076`), bevor er die Instanz als gestartet meldet. Ein Downgrade setzt sie beim Zurückspielen auf den Digest des Snapshots, denn dessen Daten stehen danach im Schema.

**Ist die ersetzte Version nicht die zuletzt gestartete, nimmt der Start keinen Snapshot** und leert nur die ersetzte Version. Die Daten im Schema stammen dann von der zuletzt gestarteten Version, und die hält schon der neueste Snapshot des Plugins, unter ihrer eigenen Version. Ein Plugin, das nie gestartet ist, bekommt keinen.

**Bestand.** Welche Version zuletzt lief, ist für bestehende Instanzen unbekannt. Die Migration setzt `started_digest` nur bei einem ausstehenden Update, auf den Digest der ersetzten Version; so bekommt es den Snapshot, den es vor dieser Änderung bekommen hätte. Bei jedem anderen Plugin bleibt die Spalte leer: Seine installierte Version kann gescheitert sein (`activation_failed`), und als gestartet markiert bekäme sie beim nächsten Update einen Snapshot mit den Daten einer früheren Version. Ein aktives Plugin, das läuft, merkt der erste Start nach der Migration. Ein inaktives, das vor der Migration lief, bekommt dagegen keinen Snapshot, wenn es aktualisiert wird, bevor ein Start es geladen hat; ein fehlender Snapshot nimmt nur einen Rückweg, ein falsch benannter böte eine Version an, die nie lief. Snapshots, die schon unter einer nie gestarteten Version stehen, bleiben, wie sie sind: Sie sind nicht zu erkennen, und ihre Daten sind die einer früheren Version, die ein Downgrade stimmig zurückspielt (ADR-0073).

## Erwogen und verworfen

- **Den Snapshot nach dem Artefakt des vorigen Snapshots benennen.** Setzt voraus, dass der vorige Snapshot die Daten hält, und weiß nicht, ob seither eine Version lief; ohne Snapshot (erste Installation gescheitert) gibt es keinen Namen.
- **`core.started_plugins` lesen.** Nennt Versuche, nicht Erfolge, und gehört der Ankündigung an andere Prozesse.
- **Die ersetzte Version bis zu einem erfolgreichen Start behalten.** Das Plugin bliebe nach einem gescheiterten Start in „Neustart ausstehend“, und `COALESCE` in `core.updatePlugin` hielte weiter fest, was nie lief.

## Folgen

- Eine Version, deren Migrationen liefen, deren `activate` aber scheiterte, gilt als nicht gestartet; ihre Migrationen sind trotzdem im Schema. Ein Downgrade auf den neuesten Snapshot spielt den Stand davor zurück.
- `core.plugins` hat eine Spalte mehr; die öffentliche API ändert sich nicht.
