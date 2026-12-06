# Kollaborations-Dokumente über den Realtime-WebSocket, Yjs-Updates in Postgres, Projektion per Event

Stories 72, 73 und 75 (#45) verlangen, dass zwei Nutzer gleichzeitig dasselbe Kollaborations-Dokument bearbeiten, dass der Stand einen Neustart übersteht, dass das Plugin daraus seine fachliche Projektion pflegt und dass ein Nicht-Mitglied abgewiesen wird. ADR-0005 legt fest: `ctx.collab` bindet ein Dokument an ein Objekt, es erbt dessen Workspace-Rechte, der Core speichert die Yjs-Updates, das Plugin erhält Events. Kollaborations-Dokumente nutzen denselben autorisierten WebSocket `/api/realtime` und denselben `RealtimeHub` wie Kanäle (ADR-0051) und Presence (ADR-0052). Neue Abhängigkeit ist nur `yjs` (freigegeben mit Spec #1); `y-protocols` braucht es nicht, weil der Abgleich über Zustandsvektoren in JSON-Frames geht.

## Binden in einer Mutation, nur für registrierte Objekte

Eine Mutation bindet mit `ctx.collab.bind({ type, id }, { read, edit })` ein Dokument an ein Objekt, das das Plugin im Workspace des Aufrufs im Objekt-Register angemeldet hat (ADR-0042); `core.collab_documents` verweist per Fremdschlüssel auf `core.objects`, und das Abmelden des Objekts löscht Dokument und Updates mit. Ein Client öffnet nur ein gebundenes Dokument (`document_not_found` sonst). So legt kein Client für beliebige Objekt-Schlüssel Speicher an, und welches Objekt ein Dokument hat, entscheidet das Plugin in einer Operation mit seinem Recht.

Erwogen wurde, dass ein Client ein Dokument zu jedem Objekt-Schlüssel öffnet und der Core es beim ersten Update anlegt. Dann könnte jedes Mitglied für erfundene Objekte unbegrenzt Daten speichern, und kein Plugin wüsste von diesen Dokumenten.

## Bearbeiten über den WebSocket, nicht über Operationen

Ein Client öffnet ein Dokument mit `open_document` und seinem Zustandsvektor; der Hub antwortet mit `document_opened`, das genau das enthält, was dem Client fehlt, und mit dem Zustandsvektor des gespeicherten Dokuments, sodass der Client seinerseits nachschickt, was dem Server fehlt (etwa nach einem Verbindungsabbruch). Jede Änderung schickt der Client als `edit_document` mit dem Yjs-Update; der Hub speichert es in einer Transaktion zusammen mit dem Event und schickt es danach als `document_edited` an die übrigen Clients, die das Dokument geöffnet haben. Updates sind kommutativ und idempotent, deshalb konvergieren alle Clients unabhängig von Reihenfolge und Wiederholung.

Das weicht bewusst von ADR-0051 ab, nach der Clients nur über Operationen schreiben. Eine Operation je Tastendruck schriebe je Update einen Audit-Eintrag und ginge durch die HTTP-Pipeline; Recht und Audit hängen hier am Öffnen, das der Hub wie ein Kanal-Abo prüft.

Erwogen wurden:

- eine Operation je Update oder je gesammeltem Update. Das brächte Audit und Idempotency-Key, aber einen Audit-Eintrag je Tastendruck oder eine spürbare Verzögerung zwischen Nutzern.
- die Updates per `pg_notify` an die Clients zu verteilen. Ein Update kann größer sein als die 7999 Bytes einer Notification, und in v1 läuft die Instanz als ein Prozess (ADR-0001, ADR-0006).
- `y-protocols` mit binären Frames. Die Frames des WebSocket sind JSON (ADR-0051); die Nachrichten `sync step 1/2` lassen sich mit `Y.encodeStateVector` und `Y.diffUpdate` ohne weitere Abhängigkeit abbilden.

## Updates in Postgres, zustandslos im Hub

Der Core speichert jedes Update als Zeile in `core.collab_updates`, die nur ihr Dokument nennt (`document_id`); der Workspace steht allein in `core.collab_documents` und kann deshalb nicht auseinanderlaufen. Der Hub hält keinen Stand eines Dokuments im Speicher: Beim Öffnen liest er alle Updates und fügt sie mit `Y.mergeUpdates` zusammen. Nach einem Neustart ist der Stand deshalb ohne Wiederherstellung wieder da. Damit Speicher, Öffnen und jede Zustellung des Events nicht mit der Zahl der Bearbeitungen wachsen, fügt das Speichern eines Updates alle Updates des Dokuments in derselben Transaktion zu einem zusammen, sobald es sonst mehr als 50 Updates oder mehr als 8 MiB wären; das Zusammenfügen spielt sie in ein `Y.Doc` ein, sodass gelöschter Text keinen Platz mehr belegt. Ein Dokument ist erst voll (`document_full`), wenn auch sein zusammengefügter Stand mit dem neuen Update mehr als 8 MiB hätte; dann speichert der Core das Update nicht, und die Shell meldet der View `full`. Ein Frame des Clients hat höchstens 512 KiB. Das Speichern sperrt dafür die Zeile des Dokuments.

Erwogen wurde, nur beim Öffnen zusammenzufügen. Dann erreichte ein Dokument, das niemand neu öffnet, die Grenze schon mit gespeicherten Updates, deren Stand viel kleiner ist, und bliebe für immer voll; jede Zustellung des Events läse zudem alle Updates seit dem letzten Öffnen.

Erwogen wurde, jedes geöffnete Dokument als `Y.Doc` im Speicher zu halten. Das spart Lesen beim Öffnen, aber der Stand müsste nach einem Neustart erst geladen, bei mehreren Prozessen abgeglichen und für selten geöffnete Dokumente wieder entladen werden.

## Projektion per Event an das bindende Plugin

Jedes gespeicherte Update schreibt in derselben Transaktion das Event `core.CollabDocumentChanged` (Version 1, Payload `{ type, id }`) in die Outbox, zugestellt nur an das Plugin, das das Dokument gebunden hat, wenn es das Event abonniert. Der Event-Handler liest mit `ctx.collab.findDocument({ type, id })` den aktuellen Stand als eigenes `Y.Doc` und schreibt daraus seine Projektion ins eigene Schema. Weil der Handler immer den ganzen aktuellen Stand liest, ist jede Zustellung idempotent, und eine verspätete Zustellung überschreibt keine neuere Projektion mit älterem Stand.

Erwogen wurden:

- das Update selbst in der Payload. Ein Handler müsste dann alle Updates in Reihenfolge anwenden und hätte nicht den Stand, aus dem eine Projektion entsteht; die Payload wäre zudem beliebig groß.
- das Event an jedes Plugin zuzustellen, das es abonniert. Ein Plugin erführe dann von den Dokumenten anderer Plugins, ohne sie lesen zu dürfen.

## Autorisierung über die Rechte des Plugins, wie bei Operationen

Beim Öffnen prüft der Hub wie bei einem Kanal-Abo die aktive Mitgliedschaft im Workspace, den Workspace-Scope eines Tokens und den Papierkorb (`mayAccess`, `workbench_realtime_revocations`); ein Entzug beendet jedes geöffnete Dokument mit `document_ended` (`access_revoked`), ein Abriss der Verbindung zu Postgres mit `interrupted`. Ein Update ohne geöffnetes Dokument lehnt der Hub mit `document_not_open` ab.

„Erbt dessen Workspace-Rechte“ heißt: Wer das Dokument lesen und bearbeiten darf, entscheidet die Rolle im Workspace wie bei einer Operation. `bind` nennt dafür ein Recht zum Lesen und eines zum Bearbeiten, beide Rechte des Plugins, die eine seiner Operationen verlangt; `core.collab_documents` hält sie fest. Beim Öffnen prüft der Core das Recht zum Lesen (`missing_right` sonst) und sagt dem Client in `document_opened`, ob er bearbeiten darf (`editable`); das Recht zum Bearbeiten prüft er bei jedem Update in dessen Transaktion, sodass eine geänderte Rolle sofort gilt, und speichert ein abgelehntes Update nicht. Für eine Standardrolle gilt, was das Plugin für das Recht deklariert, für eine eigene Rolle `core.role_rights`, wie in der Pipeline.

Erwogen wurden:

- nur die Mitgliedschaft zu prüfen, wie bei Kanälen und Presence. Dann bearbeitete ein Betrachter, was ihm die Operationen des Plugins verwehren.
- die Rechte je Objekttyp in der Plugin-Definition zu deklarieren statt bei `bind`. Das prüfte der Kernel schon beim Laden, bräuchte aber eine weitere Registrierung samt Ladefehlern; `bind` prüft die Rechte beim ersten Aufruf und erlaubt einem Plugin, verschiedene Objekte desselben Typs verschieden zu schützen. Die Deklaration lässt sich additiv ergänzen.
- das Recht zum Bearbeiten nur beim Öffnen zu prüfen. Das spart eine Abfrage je Update, aber eine herabgestufte Rolle bearbeitete weiter, bis der Client das Dokument neu öffnet; eine Rollenänderung schickt keinen Entzug.

## Consequences

- Den Besitzer eines Objekts (`ctx.auth`) und den Scope eines API-Tokens auf Operationen prüft der Core bei Dokumenten nicht; ein Token mit Workspace-Scope liest und bearbeitet jedes Dokument, das seine Rolle erlaubt.
- Eine Rolle, die das Lesen verliert, liest ein offenes Dokument weiter, bis der Client es neu öffnet; nur Entzüge der Mitgliedschaft beenden es sofort.
- Jedes Update erzeugt ein Event und eine Zustellung; ein schnell tippender Nutzer füllt die Outbox entsprechend, bis die Aufbewahrungsfrist sie leert (ADR-0015).
- Der Hub prüft ein Update nur darauf, dass Yjs es lesen kann; ein Mitglied kann den Inhalt beliebig ändern.
- Das SDK hängt für die Typen von `ctx.collab` und `workspace.openDocument` an `yjs`; Plugins importieren `yjs` nicht selbst, sondern erhalten `Y.Doc`-Instanzen vom Core, damit es im Bundle der Shell nur eine Yjs-Instanz gibt.
