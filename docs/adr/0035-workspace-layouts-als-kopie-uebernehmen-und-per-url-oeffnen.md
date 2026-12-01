# Ein Workspace-Layout ist eine eigene Zeile, die ein Mitglied als Kopie übernimmt und über eine URL mit Workspace und ID öffnet

Stories 59 und 60 verlangen (#28), dass ein Nutzer sein Layout als Workspace-Layout veröffentlicht, dass andere Mitglieder es als Kopie übernehmen, ohne dass Änderungen an der Kopie das Original ändern, und dass die URL eines Workspace-Layouts es für Mitglieder öffnet, für Nicht-Mitglieder aber wie ein nicht existierendes Layout wirkt. Veröffentlichen verlangt ein Recht. ADR-0034 hält das Layout je Akteur und Workspace in `core.layouts` und vermerkt, dass `?workspace=` einen Workspace adressiert, kein Workspace-Layout.

## Eigene Tabelle, Kopie beim Veröffentlichen und beim Übernehmen

Ein Workspace-Layout ist eine Zeile in `core.workspace_layouts` mit eigener ID, Workspace, Name, `layoutPlugin` und `regions`, angelegt von `core.publishLayout`. Es ist eine Kopie der Anordnung, die der Nutzer beim Veröffentlichen sieht; `core.layouts` bleibt unverändert. `core.adoptWorkspaceLayout` kopiert `layoutPlugin` und `regions` in die Zeile des aufrufenden Akteurs in `core.layouts`. Danach teilen Original und Kopie nichts mehr: `core.saveLayout` schreibt nur `core.layouts`, und keine Operation ändert ein Workspace-Layout.

Erwogen wurden:

- eine Spalte in `core.layouts`, die eine Zeile als veröffentlicht markiert. Dann wäre das Original das Layout seines Nutzers, und jede seiner Änderungen änderte, was andere übernehmen; außerdem hinge das Workspace-Layout an der Löschung dieses Nutzers.
- ein Verweis vom Layout des Mitglieds auf das Workspace-Layout statt einer Kopie. Die Story verlangt die Kopie, und ein Verweis machte jede Änderung zur Frage, wessen Zeile sie trifft.
- `core.publishLayout` ohne Inhalt, das die gespeicherte Zeile des Akteurs kopiert. Die Shell speichert nach jeder Änderung höchstens ein Speichern zugleich (ADR-0034); ein Veröffentlichen während eines Speicherns kopierte einen älteren Stand als den gezeigten. Die Eingabe nennt deshalb `layoutPlugin` und `regions` wie `core.saveLayout`.

Das Workspace-Layout nennt nicht, wer es veröffentlicht hat; das steht im Audit. So bleibt es nach der Löschung dieses Nutzers stehen, ohne personenbezogene Daten zu tragen.

## Recht

`core.publishLayout` verweist auf das neue Recht `core.layout.publish`, das `owner` und `editor` haben, `viewer` nicht: Ein Workspace-Layout sehen alle Mitglieder, es anzulegen ist ein Beitrag zum Workspace wie eine Notiz. Listen, Öffnen und Übernehmen verweisen auf `core.layout.arrange` wie `core.findLayout` und `core.saveLayout`, weil sie nur das eigene Layout betreffen. Erwogen wurde, Veröffentlichen an `core.layout.arrange` zu hängen; dann könnte jeder Viewer allen Mitgliedern Workspace-Layouts vorsetzen.

## Öffnen und Übernehmen als Operationen auf einem Objekt

`core.getWorkspaceLayout` und `core.adoptWorkspaceLayout` laufen auf dem Workspace der URL und prüfen das Workspace-Layout mit `ctx.auth.requireAccess` wie ein Plugin seine Objekte. Daraus folgt, was die Story für Nicht-Mitglieder verlangt:

- Ohne Mitgliedschaft im Workspace antwortet die Pipeline vor der Ausführung mit `workspace_not_found`, für ein existierendes Workspace-Layout genauso wie für eine erfundene ID.
- Ein Mitglied eines anderen Workspace, das die ID über seinen eigenen Workspace nennt, erhält `object_not_found` wie für eine ID, die es nicht gibt.

Erwogen wurde eine Operation auf der Instanz, die nur die ID nimmt und die Mitgliedschaft selbst prüft. Sie umginge den Token-Scope je Workspace und die Rechte-Prüfung der Pipeline und bräuchte eigene Antworten für beide Fälle.

## URL in der Shell

Die URL eines Workspace-Layouts ist `?workspace=<Workspace>&layout=<Workspace-Layout>`; der Workspace steht darin, weil jede Operation auf einem Workspace ihn braucht. Die Leiste unter dem Layout verlinkt jedes Workspace-Layout des gewählten Workspace unter dieser URL. Die Shell öffnet es mit `core.getWorkspaceLayout`, zeigt es, speichert aber keine Änderung daran, bis der Nutzer es mit „Als Kopie übernehmen“ übernimmt; dann speichert sie, was er inzwischen geändert hat, und entfernt `layout` aus der Adresse. So überschreibt ein Link, den jemand nur öffnet, nicht sein eigenes Layout. Antwortet die Instanz mit 404, zeigt die Shell den Workspace wie ohne `layout` (ohne Mitgliedschaft den ersten eigenen) und meldet, dass es das Workspace-Layout aus der Adresse nicht gibt, gleich ob der Nutzer kein Mitglied ist oder die ID nicht existiert.

Erwogen wurden:

- das Workspace-Layout beim Öffnen sofort zu übernehmen. Ein Aufruf eines Links wäre dann eine Mutation, die das eigene Layout ersetzt.
- Änderungen am geöffneten Workspace-Layout sofort als eigenes Layout zu speichern. Ein versehentliches Ziehen ersetzte dann das eigene Layout ohne Entscheidung des Nutzers.
- eine URL nur mit der ID des Workspace-Layouts. Die Shell kennt den Workspace dann nicht und bräuchte die Operation auf der Instanz, die oben verworfen ist.

## Consequences

- Ein Workspace-Layout bleibt stehen; es gibt noch keine Operation, die es zurückzieht oder umbenennt. Die Tabelle wächst nur mit Veröffentlichungen.
- Wer seine Mitgliedschaft verliert, erreicht die Workspace-Layouts des Workspace nicht mehr; seine Kopie in `core.layouts` bleibt wie nach ADR-0034.
- Die Antwort für ein Nicht-Mitglied gleicht der für eine erfundene ID bis auf die Korrelations-ID, die jede Antwort neu erhält.
- Ein Mitglied unterscheidet `object_not_found` von `workspace_not_found`; es weiß ohnehin, dass es Mitglied ist. Die Shell zeigt für beide denselben Hinweis.
- Die Leiste nennt die ersten 100 Workspace-Layouts eines Workspace, die neuesten zuerst.
- `core.publishLayout` legt bei jedem Aufruf ein neues Workspace-Layout an. Die Shell sendet keinen Idempotency-Key (ADR-0017): Sie wiederholt keinen Aufruf, und ein Key je Klick hielte einen Doppelklick nicht auf. Stattdessen sperrt sie „Layout veröffentlichen“, solange eine Veröffentlichung läuft und solange noch keine Anordnung angezeigt ist. Ein Client, der wiederholt, schickt einen Key wie bei jeder Mutation.
- Was der Nutzer am geöffneten Workspace-Layout ändert, geht verloren, wenn er es nicht übernimmt.
