# Presence ist über `ctx.realtime` an die Workspace-Rechte gebunden: Clients schreiben, Operationen lesen

Spec #44 verlangt, dass Presence „flüchtig und über `ctx.realtime` an die Workspace-Rechte gebunden“ ist. ADR-0052 band Presence nur an den WebSocket `/api/realtime`. Den Weg über `ctx.realtime` verwarf sie, weil ein Plugin keine offenen Clients eines Objekts kenne. PR #109 nannte das als Abweichung (Review-Befund F1). Mit #111 (PR #112) liest eine Operation die Presence eines Objekts über `ctx.realtime.presence(object)` (ADR-0053). Damit trifft die Begründung von ADR-0052 nicht mehr zu. ADR-0053 versteht sich aber nur als Ergänzung und lässt ADR-0052 unverändert gelten (#124). Diese Entscheidung löst ADR-0052 in diesem Punkt ab.

## Presence hat zwei Wege, und beide prüfen die Rechte des Workspace

Presence ist Teil der Echtzeit-Schnittstelle des Cores. Sie hat einen schreibenden und einen lesenden Weg.

- **Schreiben** ist nur über einen Client möglich: Er betritt, aktualisiert und verlässt ein Objekt über `enter` und `leave` auf dem WebSocket (`workspace.enter` aus `@workbench/ui`). Der Hub prüft das erste Betreten wie ein Kanal-Abo und beendet die Presence bei jedem Entzug. Protokoll, Grenzen, Speicherung und Autorisierung stehen in ADR-0052 und gelten unverändert.
- **Lesen** geht über `ctx.realtime.presence(object)` in einer Operation. Den Workspace setzt der Core aus dem Aufruf, für den die Pipeline Mitgliedschaft und Recht des Akteurs schon geprüft hat (ADR-0053).

Der Server-Teil eines Plugins schreibt keine Presence. Begründet wird das aber nicht mehr damit, dass ein Plugin keine Clients eines Objekts kennt. Über `ctx.realtime.presence` kennt es sie. Es gibt zwei andere Gründe (ADR-0053):

- Ein Server-Teil hat keine offene Verbindung, deren Ende die Presence beenden könnte.
- Cursor und Auswahl entstehen im Client.

Presence über `publish` auf einem Kanal des Plugins zu verteilen, scheitert zusätzlich daran, dass `pg_notify` jede Cursor-Bewegung durch Postgres tragen würde.

Erwogen wurden:

- ADR-0052 und ADR-0053 nebeneinander gelten zu lassen, ADR-0053 als Ergänzung. Dann bliebe in ADR-0052 eine Begründung stehen, die ADR-0053 widerlegt. Wer nur ADR-0052 liest, hielte `ctx.realtime` für frei von Presence und die Abweichung von #44 für gewollt.
- ADR-0052 umzuschreiben. Eine ADR hält fest, was zu ihrer Zeit entschieden wurde. Ändert eine neue ADR eine alte nur in einem Punkt, steht in der alten ein Vermerk „Überholt durch“ (wie in ADR-0040 und ADR-0056); „Abgelöst durch“ steht nur, wenn die neue sie ganz ersetzt (wie in ADR-0007).
- Spec #44 an ADR-0052 anzupassen und `ctx.realtime` dort zu streichen. Der lesende Weg besteht mit #112 schon, und eine Operation braucht ihn, um zu erkennen, wer im Objekt arbeitet.
- Auch das Schreiben über `ctx.realtime` anzubieten (`enter` und `leave` im Server), damit Presence ganz über `ctx.realtime` liefe. Das verwirft ADR-0053 aus denselben beiden Gründen wie oben: keine offene Verbindung, und Cursor und Auswahl entstehen im Client.

## Consequences

- Für den Weg über `ctx.realtime` gilt diese ADR, nicht ADR-0052. Für Protokoll, Grenzen, flüchtige Speicherung und Autorisierung des Clients gilt ADR-0052 weiter, für die Form von `ctx.realtime.presence` ADR-0053.
- Spec #44 ist ohne Abweichung umgesetzt. „Über `ctx.realtime` gebunden“ heißt: Eine Operation liest Presence nur im Workspace ihres Aufrufs, und Clients schreiben sie nur nach der Prüfung der Mitgliedschaft im Hub.
- Am Code ändert sich nichts. Diese ADR klärt nur, welche Begründung gilt.
