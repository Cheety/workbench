# Quellen holt ein Quellen-Client in der Operation

#90 verlangt, dass der Instanz-Admin öffentliche Quellen hinzufügt, ihre URL ändert und sie entfernt, dass ein schon vorhandener Herausgeber und der Herausgeber `workbench` abgelehnt werden und dass Zeitüberschreitung, Serverfehler und eine zu große `workbench-source.json` je einen eigenen Code bekommen. Der Abruf soll hinter einem Contract liegen und `fetch` mit Verbindungs-Timeout, Gesamt-Timeout und Größenlimit nutzen, ohne neue Abhängigkeit.

## Entscheidung

**Der Quellen-Client.** `SourcesClient.fetchSource(url)` (in `sources-client.ts`) holt und prüft eine `workbench-source.json` und meldet entweder die angebotenen Plugins oder einen Grund: `timed_out`, `server_error` (5xx), `not_served` (anderer Status), `too_large`, `unreachable` oder `invalid`. Er wirft nie für einen gescheiterten Abruf. `sourcesClientOf` baut ihn aus einem `fetch` und der injizierbaren Uhr (`SetTimer`); die Instanz reicht ihn über den Vorbereitungskontext an die Operationen. Grenzen: 5 s bis Status und Header (`fetch` kennt keine eigene Verbindungsphase; die Zeit bis zu den Headern schließt sie ein), 15 s für das ganze Dokument, 1 MiB, geprüft an `Content-Length` und beim Lesen des Streams.

**Abruf in der Vorbereitung der Operation.** Eine Instanz-Operation kann neben `execute` ein `prepare` erklären. Die Pipeline autorisiert eine Instanz-Operation ohne Datenbank; deshalb autorisiert sie, prüft die Eingabe und ruft `prepare` auf, bevor sie die Transaktion öffnet, und reicht dessen Ergebnis an `execute`. Der Vorbereitungskontext bietet nur den Quellen-Client und lesende Abfragen außerhalb der Transaktion; der Quellen-Client fehlt im Instanz-Kontext. `core.addSource` und `core.changeSourceUrl` holen die Quelle in `prepare` und speichern die angebotenen Plugins in `execute` in `core.plugin_sources`; was `prepare` gelesen hat, prüft `execute` erneut (`core.changeSourceUrl` scheitert mit `source_not_found`, wenn die Quelle inzwischen entfernt wurde). HTTP, MCP und CLI teilen diesen einen Weg durch die Pipeline. `core.listSources` liest nur die Tabelle. Ein gescheiterter Abruf ändert nichts.

**Eindeutiger Herausgeber.** `core.plugin_sources.publisher` ist `UNIQUE`; ein Herausgeber gilt auch als vergeben, wenn ein eingebautes Plugin von ihm installiert ist. `workbench` ist reserviert, per `CHECK` und in der Operation mit eigenem Code. Eine neue Adresse derselben Quelle setzt `core.changeSourceUrl`, das ablehnt, wenn das Dokument unter der neuen URL einen anderen Herausgeber nennt.

**Entfernen.** `core.plugins.source_id` verweist mit `ON DELETE SET NULL` auf die Quelle. Ein aus ihr installiertes Plugin bleibt installiert; `source = 'added'` ohne `source_id` heißt „keine Updates mehr“. Fügt der Instanz-Admin später wieder eine Quelle desselben Herausgebers hinzu, setzt `core.addSource` bei diesen Plugins `source_id` auf die neue Quelle; der Herausgeber ist in der Instanz eindeutig, also sind es seine Plugins. `core.changeSourceUrl` muss das nicht: Solange die Quelle besteht, gibt es kein Plugin ihres Herausgebers ohne `source_id`.

## Erwogen und verworfen

- **Abruf in der Transaktion der Operation.** Einfacher, aber eine langsame Quelle hielte bis zu 15 s eine Verbindung aus dem Pool und `core.changeSourceUrl` eine Zeilensperre; externe Aufrufe gehören nicht in offene Transaktionen.
- **Abruf im Einstiegspunkt.** Der Einstiegspunkt müsste selbst autorisieren, sonst könnten Fremde die Instanz beliebige URLs abrufen lassen; HTTP, MCP und CLI bekämen getrennte Wege.
- **Abruf bei jedem `core.listSources`.** Die Liste hinge von der Erreichbarkeit aller Quellen ab und bräuchte bis zu 15 s je Quelle.
- **Herausgeber nur über die Quellen eindeutig.** Eine Quelle `acme` neben einem eingebauten Plugin `acme/…` böte Plugins unter einer ID an, die die Instanz schon anders kennt.
- **Ein eigenes HTTP-Paket mit Timeouts und Limits.** Eine neue Abhängigkeit; `fetch` mit `AbortSignal` und gelesenem Stream reicht.

## Folgen

- Eine Quelle, die langsam antwortet, hält weder Verbindung noch Sperre; der Aufruf wartet bis zu 15 s.
- Ein verschachtelter Aufruf (`invokeWithin`) läuft in der Transaktion seines Aufrufers; dessen Transaktion bleibt während `prepare` offen, und die Abfragen von `prepare` laufen auf einer anderen Verbindung, sehen also nicht, was der Aufrufer noch nicht festgeschrieben hat. Heute ruft kein verschachtelter Aufruf eine Operation mit `prepare` auf; wer das ändert, muss beides bedenken.
- Ein wiederholter Aufruf mit demselben Idempotenzschlüssel holt die Quelle nicht erneut: Nach Autorisierung und Prüfung der Eingabe sucht die Pipeline das gespeicherte Ergebnis außerhalb der Transaktion und gibt es ohne `prepare` zurück. Findet sie keines, bleibt der Anspruch auf den Schlüssel in der Transaktion maßgeblich; zwei gleichzeitige Aufrufe holen die Quelle also beide, und nur einer schreibt.
- Die Instanz ruft URLs ab, die der Instanz-Admin nennt, auch in interne Netze. Das ist eine Befugnis des Instanz-Admins; nur HTTP und HTTPS ohne Zugangsdaten sind erlaubt.
- Private Quellen (#96), Installation (#91) und Updates (#93) bauen auf dem Client und `core.plugin_sources` auf.
