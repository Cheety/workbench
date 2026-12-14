# Das Objekt-Register ist eine Tabelle des Cores hinter `ctx.objects`, die Titelsuche ein Präfix über einen B-Tree-Index

Story 45 verlangt (#35), dass Plugins ihre Objekte mit Typ, Plugin, ID, Workspace und Titel über einen Service des Cores an- und abmelden, damit Suche, Backlinks und Graph ohne Kopplung an die Plugins funktionieren; Story 11, dass ein Akteur ohne Mitgliedschaft nichts davon sieht, auch nicht indirekt. Die Suche nach Titel soll einen Index nutzen und das Register nie ganz lesen; eine Postgres-Erweiterung wie `pg_trgm` braucht eine eigene Freigabe, ebenso jede neue Abhängigkeit.

## Register als Tabelle `core.objects`, An- und Abmelden über `ctx.objects`

Der Core führt das Register in `core.objects` mit den Spalten `plugin`, `type`, `id`, `workspace_id` und `title`, sonst nichts. Der Primärschlüssel `(plugin, type, id)` ist der eindeutige Index, über den An- und Abmelden ein Objekt finden. Eine Operation erreicht das Register über `ctx.objects.register(objects)` und `ctx.objects.unregister(objects)`; Plugin und Workspace nimmt der Core aus dem Aufruf, nie aus den Argumenten. Damit meldet ein Plugin nur eigene Objekte an und ab und nur im Workspace der Mutation, ohne dass der Core etwas prüfen muss. Beide schreiben mit der Verbindung der Transaktion der Mutation, wie `publish` und `enqueue` (ADR-0014, ADR-0015): Ein Rollback nimmt das An- und Abmelden mit zurück. Eine Query, deren Transaktion nur liest, erhält einen eigenen Fehler statt einer Meldung von Postgres.

Beide nehmen eine Liste, höchstens 1000 Objekte je Aufruf; ein einzelnes Objekt ist eine Liste mit einem Eintrag. Erneutes Anmelden ersetzt den Titel (`ON CONFLICT … DO UPDATE`), aber nur im selben Workspace: Ein Objekt, das das Plugin in einem anderen Workspace angemeldet hat, ist ein Fehler, damit kein Aufruf ein Objekt still in einen Workspace zieht, den der Akteur vielleicht gar nicht sieht.

Erwogen wurden:

- Register-Tabellen in den Schemas der Plugins, die der Core zusammenliest. Das verletzt ADR-0003 von der anderen Seite und machte jede Suche zu einer Abfrage über alle Plugin-Schemas.
- An- und Abmelden über Events, die der Core konsumiert. Das Register hinkte der Mutation hinterher, und ein Rollback ließe sich nicht mehr einfach zurücknehmen; die Akzeptanzkriterien verlangen die Transaktion der Mutation.
- getrennte Methoden für ein Objekt und für viele. Eine Liste deckt beides ab, mit einer einzigen Anweisung je Aufruf statt einer je Objekt.

## Suche als Operation des Cores auf dem Workspace

`core.searchObjects` ist eine `query` auf dem Workspace mit dem Recht `core.object.search`, das alle drei Startrollen haben. Die Pipeline prüft Mitgliedschaft, Token-Scope und Recht, bevor die Suche läuft; ohne Mitgliedschaft antwortet sie wie für einen Workspace, den es nicht gibt. Die Suche liest nur Zeilen mit `workspace_id` des Aufrufs, nennt keine Anzahl, und ihr Cursor enthält nur Titel, ID, Plugin und Typ des letzten Treffers derselben Suche; über einen fremden Workspace verrät sie so nichts.

Erwogen wurde eine Operation auf der Instanz, die über alle Workspaces des Akteurs sucht. Sie umginge Recht und Token-Scope je Workspace, die die Pipeline nur für Operationen auf einem Workspace prüft, und müsste beide selbst nachbauen.

## Titelsuche als Präfix über einen B-Tree-Index mit `text_pattern_ops`

Der Index `objects_workspace_title_idx` liegt auf `(workspace_id, lower(title) text_pattern_ops)`. Die Suche filtert mit `lower(title) LIKE lower(<Präfix>) || '%'`, nachdem sie `%`, `_` und `\` im Präfix maskiert hat; Postgres macht daraus eine Bereichsbedingung auf dem Index (`~>=~` und `~<~`), unabhängig von der Collation der Datenbank. Gelesen werden nur die Einträge des Workspace mit passendem Titelanfang; sortiert werden nur diese, nach `title, id, plugin, type`. `title, id` verlangt das Ticket; weil zwei Plugins dieselbe ID vergeben dürfen, machen Plugin und Typ die Reihenfolge eindeutig. Ein Test prüft mit `EXPLAIN` auf einem Register mit 20 000 Objekten, dass der Plan diesen Index mit der Bereichsbedingung nutzt und keinen Seq Scan enthält.

Die Bereichsbedingung leitet der Planer nur aus einem bekannten Muster ab. Ein generischer Plan einer vorbereiteten Anweisung kennt den Parameter nicht und läse alle Objekte des Workspace. Die Suche setzt deshalb in ihrer Transaktion `SET LOCAL plan_cache_mode = force_custom_plan`.

Erwogen wurden:

- `pg_trgm` mit einem GIN-Index. Es fände Teilstrings an jeder Stelle des Titels und tolerierte Tippfehler, ist aber eine Erweiterung, die eine eigene Freigabe braucht (#35). Wird sie freigegeben, kann ein weiterer Index dazukommen, ohne dass sich `ctx.objects` oder die Eingabe der Suche ändern.
- Volltextsuche mit `tsvector` und einem GIN-Index, eingebaut in Postgres. Sie findet Wörter an jeder Stelle, aber nur ganze Wörter oder Wortanfänge nach den Regeln einer Textsuche-Konfiguration, verlangt eine zusätzliche Spalte oder einen Ausdrucksindex je Konfiguration und liefert Treffer nach Rang statt nach Titel; die Sortierung nach `title, id` müsste dann alle Treffer sortieren, wie beim Präfix, ohne dessen enge Bereichsbedingung.
- `ILIKE '%…%'` ohne passenden Index. Das liest alle Objekte des Workspace und erfüllt das Akzeptanzkriterium nicht.
- obere Schranke des Präfixes in der Anwendung berechnen und als Bereich übergeben. Das funktionierte auch mit generischen Plänen, verlangte aber, dass die Anwendung genau wie `lower()` von Postgres kleinschreibt und das Zeichen nach dem letzten berechnet; `LIKE` mit erzwungenem individuellem Plan überlässt beides Postgres.

## Consequences

- Die Suche findet einen Titel nur über seinen Anfang, nicht über ein Wort in der Mitte. Eine Suche nach Wörtern oder Teilstrings braucht einen weiteren Index und, für `pg_trgm`, eine Freigabe.
- Ein kurzes Präfix in einem großen Workspace trifft viele Objekte, die Postgres alle sortiert, bevor es die Seite abschneidet. Die Menge ist auf einen Workspace und einen Titelanfang begrenzt, nicht auf die Seite.
- Der Titel im Register ist eine Kopie des Titels im Schema des Plugins, die der Core nicht selbst abgleichen kann. Der Vertrag von `ctx.objects.register` (`packages/sdk/src/object.ts`) verpflichtet ein Plugin, ihn in jeder Mutation aufzurufen, die den Titel eines angemeldeten Objekts ändert (ADR-0083).
- Notizen, die das Referenz-Plugin vor dieser Änderung angelegt hat, stehen erst nach dem nächsten Umbenennen im Register; eine Migration eines Plugins kann nicht in `core` schreiben.
- Die Objekte eines Plugins, das die Instanz nicht mehr aktiviert, bleiben im Register und in der Suche, bis eine Abmeldung beim Entfernen eines Plugins oder Löschen eines Workspace sie entfernt.
- Weil der Primärschlüssel über alle Workspaces gilt, muss die ID eines Objekts je Plugin und Typ in der ganzen Instanz eindeutig sein und darf nicht aus Eingaben eines Nutzers abgeleitet sein; ein Plugin vergibt sie mit `ctx.newId()`. Sonst verriete der Fehler beim Anmelden einem Mitglied eines Workspace, dass es ein Objekt mit dieser ID in einem anderen Workspace gibt, in dem es nicht Mitglied ist.
