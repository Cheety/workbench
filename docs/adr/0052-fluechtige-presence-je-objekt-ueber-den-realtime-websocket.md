# Flüchtige Presence je Objekt über den Realtime-WebSocket, ohne Speicherung in Postgres

Stories 71, 74 und 75 (#44) verlangen, dass Nutzer in demselben Objekt einander mit Cursor und Auswahl sehen, dass Presence flüchtig bleibt und dass Nicht-Mitglieder keine Presence-Daten eines Workspace erhalten. Presence nutzt denselben autorisierten WebSocket `/api/realtime` und denselben `RealtimeHub` wie die Kanäle (ADR-0051).

## Protokoll über `enter`, `leave` und `presence`

Ein Client betritt ein Objekt eines Workspace (`{ plugin, type, id }`) mit einem `enter`-Frame, der `workspace`, `object`, `cursor` und `selection` nennt, aktualisiert seinen Stand mit weiteren `enter`-Frames und verlässt das Objekt mit `leave` oder beim Schließen des WebSockets. Der Hub verteilt bei jeder Änderung die aktuelle Liste aller im Objekt anwesenden Verbindungen (`present`, je mit `actor`, `cursor` und `selection`) als `presence`-Frame an alle anderen und den eigenen Client im Objekt. Damit ein Client, der in schneller Folge `enter` sendet, nicht jedem Anwesenden je Frame die ganze Liste schickt, sendet der Hub je Objekt höchstens alle 50 ms ein `presence` mit dem neuesten Stand und lässt höchstens 100 Verbindungen je Objekt zu (`presence_refused` mit `object_full`). Damit ein Akteur mit vielen Verbindungen die übrigen Mitglieder nicht aussperrt, lässt er je Akteur und Objekt höchstens 5 Verbindungen zu und lehnt weitere vor dem Objekt-Limit mit `too_many_presences_of_actor` ab. Weil jedes `presence` den Stand aller Anwesenden trägt, wächst ein großer Stand mit Anwesenden und Empfängern in jedem Intervall; der Hub lehnt deshalb jedes `enter`, dessen `cursor` und `selection` zusammen als JSON mehr als 512 Bytes ergeben, mit `state_too_large` ab, auch eine Aktualisierung, die die Presence des Clients dann beendet. Er prüft das im Hub, nicht erst beim Lesen des Frames, damit jeder Weg zum Hub dieselbe Grenze hat. Ein Client im Browser nutzt dafür `workspace.enter(object, initial, onPresence)` aus `@workbench/ui` und erhält `{ update, leave }`.

Erwogen wurden:

- eine Operation für jedes Bewegen des Cursors oder der Auswahl aufzurufen. Das schriebe bei jeder Bewegung einen Audit-Eintrag und belastete Datenbank und HTTP-Pipeline unnötig, obwohl Cursor und Auswahl flüchtig sind.
- `ctx.realtime.publish()` aus dem Server-Teil der Plugins. Ein Plugin kennt keine offenen Clients eines Objekts, und `pg_notify` würde jede flüchtige Cursor-Bewegung über Postgres tragen.

Überholt durch ADR-0064, was den Weg über `ctx.realtime` betrifft: Eine Operation liest die Presence eines Objekts im Workspace ihres Aufrufs über `ctx.realtime.presence(object)` (ADR-0053); ein Plugin kennt damit die anwesenden Clients. Schreiben bleibt beim Client, weil ein Server-Teil keine Verbindung hat, deren Ende die Presence beendet, und Cursor und Auswahl im Client entstehen. Über `publish` trüge `pg_notify` zudem jede Cursor-Bewegung durch Postgres.

## Flüchtig im Speicher, nicht in Postgres

Der Hub hält die Presence jedes Objekts ausschließlich im Arbeitsspeicher; keine Tabelle in Postgres und kein Log-Eintrag der Daten speichert Cursor oder Auswahl. Sobald ein Client `leave` sendet, seine Verbindung schließt oder sein Zugang endet, entfernt der Hub seine Presence und schickt den übrigen Clients im Objekt den neuen Stand.

Erwogen wurde, Presence in Postgres oder über `pg_notify` über mehrere Prozesse zu verteilen. In v1 läuft die Instanz als ein Prozess (ADR-0001, ADR-0006), und eine Tabelle in Postgres widerspräche der Vorgabe, Presence nicht dauerhaft zu speichern.

## Autorisierung beim Betreten und bei jedem Entzug

Beim ersten `enter` für ein Objekt prüft der Hub wie bei einem Kanal-Abo (`mayAccess` samt `workbench_realtime_revocations` und Token-Scope auf den Workspace, dazu das Objekt-Format `invalid_object` und das Limit von 100 Objekten pro Verbindung). Ist das Betreten einmal zugelassen, aktualisieren weitere `enter`-Frames desselben Clients für dasselbe Objekt seinen Stand direkt im Speicher, ohne die Datenbank erneut zu fragen. Endet der Zugang über `core.revokeMembership`, `core.deleteWorkspace`, `core.deactivateUser` oder `core.deactivateServiceAccount`, beendet der Hub alle betroffenen Presences mit `presence_ended` (`access_revoked`) und aktualisiert die übrigen Mitglieder im Objekt sofort. Reißt die Verbindung der Instanz zu Postgres ab, beendet sie nach der Rückkehr jede Presence mit `presence_ended` (`interrupted`), und die Shell betritt ihre offenen Objekte erneut.

Erwogen wurden:

- die Mitgliedschaft bei jeder Cursor-Aktualisierung erneut in Postgres zu prüfen. Das erzeugte eine Abfrage je Tastendruck oder Klick, obwohl Entzüge bereits über `workbench_realtime_revocations` ankommen.
- die Anwesenheit nur einmal beim Öffnen der WebSocket-Verbindung zu prüfen. Dann träfen Entzüge während einer offenen Verbindung verspätet ein.

## Consequences

- Presence lebt im Speicher des Hauptprozesses; läuft ein zweiter Prozess, teilt er den Stand nicht ohne eigene Weiterleitung.
- Ein Client prüft oder übernimmt Rechte je Rolle weiterhin in den Operationen des Plugins; Presence prüft nur die aktive Mitgliedschaft im Workspace und legt damit nichts über ein fehlendes Objekt offen (`invalid_object` prüft nur die Form, nicht `core.objects`).
