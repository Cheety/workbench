# Presence lesen Operationen über `ctx.realtime`, schreiben nur Clients

Spec #44 bindet Presence „über `ctx.realtime` an die Workspace-Rechte“. ADR-0052 hat Presence nur für Clients umgesetzt (`workspace.enter` über den WebSocket), sodass ein Plugin im Server-Teil nicht erfährt, wer in einem Objekt arbeitet (#111). Diese Entscheidung ergänzt ADR-0052 und ersetzt sie nicht.

Überholt durch ADR-0063: Für den Weg über `ctx.realtime` löst ADR-0063 ADR-0052 ab, weil deren Begründung, ein Plugin kenne keine offenen Clients eines Objekts, mit `ctx.realtime.presence` nicht mehr zutrifft. Diese ADR gilt für die Form von `ctx.realtime.presence` weiter.

## `ctx.realtime.presence(object)` liest den Stand des Hubs

Eine Operation liest mit `await ctx.realtime.presence(object)` die Verbindungen, die das Objekt im Workspace des Aufrufs gerade betreten haben, je mit `actor`, `cursor` und `selection`, in der Reihenfolge ihres Betretens. Die Liste ist leer, wenn niemand im Objekt ist. Der Core liest dafür den `RealtimeHub` im Speicher desselben Prozesses (ADR-0001), ohne Postgres und ohne die Bündelung der `presence`-Frames auf 50 ms. Die Operation sieht also den neuesten Stand. Den Workspace setzt der Core aus dem Aufruf, wie bei `publish`: Eine Operation sieht nur Presence des Workspace, auf dem sie läuft und für den die Pipeline Mitgliedschaft und Recht des Akteurs schon geprüft hat. Für dasselbe Objekt in einem anderen Workspace liefert sie eine leere Liste. Ein Objekt in einer Form, die kein Client betreten kann (`invalid_object` in ADR-0052), lässt die Operation mit `InvalidPresenceObjectError` scheitern, weil eine leere Liste dort einen Fehler des Plugins verdecken würde. Lesen dürfen Queries und Mutationen gleichermaßen; das Lesen hat keine Seiteneffekte.

`presence` gibt ein Promise zurück, obwohl der Hub synchron antwortet. Teilen später mehrere Prozesse die Presence (Consequences in ADR-0052), bleibt die Signatur gleich.

Erwogen wurden:

- `ctx.realtime.enter()` und `leave()`, damit ein Plugin Presence im Server setzt. Ein Server-Teil hat keine offene Verbindung, deren Ende die Presence beenden könnte, und Cursor und Auswahl entstehen im Client. Das bleibt bei ADR-0052.
- Presence über `publish` auf einem Kanal des Plugins zu verteilen. Das verwirft schon ADR-0052, weil `pg_notify` dann jede Cursor-Bewegung trüge.
- eine Operation des Cores, etwa `core.listPresence`. Damit wäre Presence auch über HTTP und MCP lesbar, aber ein Plugin müsste sich selbst per `ctx.invoke()` aufrufen und bräuchte dafür ein eigenes Recht. Clients erhalten Presence ohnehin über den WebSocket.
- die Liste auf die Objekte des eigenen Plugins zu beschränken. Ein Plugin, das ein fremdes Objekt anzeigt (Objekt-Register), soll sehen, wer darin arbeitet. Die Rechte gelten je Workspace, nicht je Objekt (ADR-0052).

## Consequences

- Die Pipeline braucht den Hub. Die Instanz legt ihn deshalb vor der Pipeline an, und Operation-Harness und Test-Instanz verbinden beide ebenso.
- Ein Plugin kann Cursor und Auswahl anderer Mitglieder in eine Antwort oder in seine Daten übernehmen. Ob es sie speichert, entscheidet das Plugin; der Core speichert weiterhin nichts davon.
