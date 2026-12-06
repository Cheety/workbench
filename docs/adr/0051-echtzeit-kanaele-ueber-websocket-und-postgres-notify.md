# Echtzeit-Kanäle über einen WebSocket je Client, zugestellt per Postgres-NOTIFY, autorisiert über die Mitgliedschaft

Stories 70, 74 und 75 (#43) verlangen, dass Nutzer Live-Updates aus Plugins ohne Neuladen sehen, dass ein Plugin darüber statt Yjs eine eigene Sync-Lösung bauen kann und dass ein Nutzer ohne Mitgliedschaft keinen Kanal eines Workspace erreicht. Die Spec legt `ctx.realtime` über WebSocket mit autorisierten Kanälen fest. Bun bringt einen WebSocket-Server und ab 1.4 `sql.listen()` und `pg_notify` mit; eine neue Abhängigkeit braucht es nicht.

## Kanäle gehören einem Plugin, ohne Deklaration

Ein Kanal heißt `<plugin>.<name>` und gilt in einem Workspace. Eine Mutation publiziert mit `ctx.realtime.publish(name, payload)`; der Core setzt die Plugin-ID und den Workspace des Aufrufs davor. So publiziert ein Plugin nur auf eigenen Kanälen, und ein Name kann eine ID tragen (`notes.4f1c…`), sodass ein Plugin je Objekt einen Kanal führen kann. Clients schreiben nicht über den WebSocket, sondern rufen Operationen auf; Autorisierung, Audit, Idempotenz und Events gelten damit auch für eine Sync-Lösung eines Plugins, und der WebSocket bleibt ein reiner Lesekanal.

Erwogen wurden:

- Kanäle wie Events in der Plugin-Definition mit Payload-Schema zu deklarieren. Ein Kanal je Objekt ließe sich so nicht deklarieren, und die Prüfung der Payload brächte dem Empfänger wenig, weil er sie ohnehin nur als Anlass zum Neuladen nimmt. Die Deklaration lässt sich additiv ergänzen.
- Nachrichten von Clients über den WebSocket an andere Clients weiterzureichen. Das wäre ein zweiter Schreibweg neben den Operationen, ohne Recht, Audit und Idempotency-Key.

## Zustellung per Postgres-NOTIFY in der Transaktion der Mutation

`publish` ruft `pg_notify('workbench_realtime_messages', …)` in der Transaktion der Mutation auf. Postgres stellt die Notification erst nach dem Festschreiben zu und verwirft sie beim Zurückrollen, auch beim Zurückrollen nur eines Savepoints, wie bei einem gescheiterten `ctx.invoke()` aus einem Event-Handler. Die Instanz lauscht mit `sql.listen()` auf einer eigenen Verbindung und verteilt jede Notification an die Abos des Kanals. Mehrere Prozesse einer Instanz erhielten so jede Nachricht jeweils für ihre eigenen Verbindungen. Eine Nachricht hat höchstens 7999 Bytes, die Grenze einer Notification; die Payload nennt IDs, der Client lädt den Stand über eine Operation. Der Core speichert keine Nachricht: Wer gerade nicht verbunden ist, verpasst sie und lädt nach dem nächsten `subscribed` neu.

Erwogen wurden:

- die Nachrichten im Prozess zu sammeln und nach dem Commit der Pipeline zuzustellen. Für Aufrufe aus Event-Handlern und Jobs, die in einem Savepoint einer äußeren Transaktion laufen, wüsste die Pipeline nicht, ob die äußere Transaktion festschreibt; eine Nachricht für nie festgeschriebene Daten wäre möglich.
- die Outbox (ADR-0015) mit Abfrage im Sekundentakt. Sie sichert Zustellung an Plugins zu, ist für flüchtige Nachrichten an Clients aber zu träge und schriebe jede Nachricht auf die Platte.
- Server-Sent Events statt WebSocket. Sie reichten für die Richtung Server → Client, aber Abos ließen sich nur über die URL oder zusätzliche Anfragen ändern; ein WebSocket trägt beliebig viele Abos über eine Verbindung.

## Ein WebSocket je Client, Abos über Frames

`GET /api/realtime` öffnet den WebSocket. Er authentifiziert wie jede andere Anfrage mit API-Token oder Session-Cookie (ADR-0025), ohne eigenes Verfahren. Weil ein WebSocket keinen CSRF-Header trägt und die Instanzen eines Betreibers Subdomains derselben Site sind (ADR-0001), für die `SameSite=Strict` das Cookie mitsendet, muss eine Anfrage mit Cookie aus dem eigenen Origin kommen (`Origin` gleich `Host`). Über die Verbindung abonniert der Client Kanäle beliebiger Workspaces mit `subscribe`-Frames; die Shell braucht so eine Verbindung für alle Views.

Erwogen wurde ein WebSocket je Workspace (`/api/workspaces/{workspace}/realtime`), autorisiert beim Upgrade. Die Shell bräuchte dann eine Verbindung je Workspace, und das Ende eines Zugangs schlösse die ganze Verbindung statt einzelne Abos.

## Autorisierung im Core: beim Abo und bei jedem Entzug

Der Core prüft beim Abo, ob der Akteur aktiv und Mitglied des Workspace ist und der Workspace nicht im Papierkorb liegt, mit `findMembership` wie eine Query der Pipeline (ADR-0021, ADR-0050), dazu den Workspace-Scope eines Tokens. Die Rolle entscheidet nicht: Eine Nachricht ist ein Anlass zum Neuladen, und was der Nutzer dann liest, prüft die Operation mit ihrem Recht. Die Mutationen des Cores, die Zugang nehmen (`core.revokeMembership`, `core.deleteWorkspace`, `core.deactivateUser`, `core.deactivateServiceAccount`), schreiben in ihrer Transaktion eine Notification auf `workbench_realtime_revocations`, die Workspace und/oder Akteur nennt; nach dem Festschreiben beendet die Instanz jedes betroffene Abo mit `access_revoked`. Kommt ein Entzug an, während eine Prüfung läuft, prüft der Core erneut, damit kein Abo einen Entzug überlebt, der nach dem Lesen der Mitgliedschaft festgeschrieben wurde; nach drei so überholten Prüfungen lehnt er das Abo ab (`access_check_overtaken`), statt unter einem Strom von Entzügen unbegrenzt weiterzuprüfen. Reißt die Verbindung zu Postgres ab, kann ein Entzug verloren sein; sobald sie wieder steht, beendet die Instanz deshalb jedes Abo mit `interrupted`, und die Clients abonnieren neu.

Erwogen wurden:

- die Mitgliedschaft bei jeder Nachricht erneut zu prüfen. Das kostete eine Abfrage je Nachricht und Abo und beendete ein Abo erst mit der nächsten Nachricht.
- alle Abos nach jeder Mutation des Cores erneut zu prüfen. Häufige Mutationen wie das Speichern eines Layouts lösten dann jedes Mal Abfragen für alle Abos aus.
- die Prüfung im WebSocket-Adapter. Dann hinge sie am Transport; im Core gilt sie für jeden künftigen Weg zu einem Kanal.

## Consequences

- Eine neue Mutation des Cores, die Zugang zu einem Workspace nimmt, muss `revokeChannelAccess` aufrufen; sonst bleiben Abos bis zum Schließen des WebSockets bestehen.
- Abmelden, der Ablauf einer Session und der Widerruf eines API-Tokens beenden einen offenen WebSocket nicht; der Akteur bleibt Mitglied, und seine Nachrichten nennen nur IDs. Das lässt sich nachziehen, indem die Instanz die Anmeldung der Verbindung bei einem Entzug erneut prüft.
- Presence (Story 71, #44) ergänzt denselben WebSocket und Hub um flüchtige Anwesenheit je Objekt in ADR-0052. Das Test-Harness verbindet Clients mit dem echten Hub, ohne WebSocket (`harness.connectClient`).
- Der WebSocket steht nicht in `docs/openapi.json`; sein Protokoll beschreibt die README.
