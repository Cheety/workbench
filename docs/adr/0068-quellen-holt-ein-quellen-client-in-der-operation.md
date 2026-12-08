# Quellen holt ein Quellen-Client in der Operation

#90 verlangt, dass der Instanz-Admin öffentliche Quellen hinzufügt, ihre URL ändert und sie entfernt, dass ein schon vorhandener Herausgeber und der Herausgeber `workbench` abgelehnt werden und dass Zeitüberschreitung, Serverfehler und eine zu große `workbench-source.json` je einen eigenen Code bekommen. Der Abruf soll hinter einem Contract liegen und `fetch` mit Verbindungs-Timeout, Gesamt-Timeout und Größenlimit nutzen, ohne neue Abhängigkeit.

## Entscheidung

**Der Quellen-Client.** `SourcesClient.fetchSource(url)` (in `sources-client.ts`) holt und prüft eine `workbench-source.json` und meldet entweder die angebotenen Plugins oder einen Grund: `timed_out`, `server_error` (5xx), `not_served` (anderer Status), `too_large`, `unreachable` oder `invalid`. Er wirft nie für einen gescheiterten Abruf. `sourcesClientOf` baut ihn aus einem `fetch` und der injizierbaren Uhr (`SetTimer`); die Instanz reicht ihn über den Instanz-Kontext an die Operationen. Grenzen: 5 s bis Status und Header (`fetch` kennt keine eigene Verbindungsphase; die Zeit bis zu den Headern schließt sie ein), 15 s für das ganze Dokument, 1 MiB, geprüft an `Content-Length` und beim Lesen des Streams.

**Abruf in der Operation.** `core.addSource` und `core.changeSourceUrl` holen die Quelle, nachdem die Pipeline den Akteur als Instanz-Admin erkannt hat, innerhalb der Transaktion der Operation, und speichern die angebotenen Plugins in `core.plugin_sources`. `core.listSources` liest nur die Tabelle. Ein gescheiterter Abruf ändert nichts.

**Eindeutiger Herausgeber.** `core.plugin_sources.publisher` ist `UNIQUE`; ein Herausgeber gilt auch als vergeben, wenn ein eingebautes Plugin von ihm installiert ist. `workbench` ist reserviert, per `CHECK` und in der Operation mit eigenem Code. Eine neue Adresse derselben Quelle setzt `core.changeSourceUrl`, das ablehnt, wenn das Dokument unter der neuen URL einen anderen Herausgeber nennt.

**Entfernen.** `core.plugins.source_id` verweist mit `ON DELETE SET NULL` auf die Quelle. Ein aus ihr installiertes Plugin bleibt installiert; `source = 'added'` ohne `source_id` heißt „keine Updates mehr“.

## Erwogen und verworfen

- **Abruf vor der Transaktion, etwa im Einstiegspunkt.** Hielte keine Verbindung offen, aber der Einstiegspunkt müsste dann autorisieren oder Fremde könnten die Instanz beliebige URLs abrufen lassen. HTTP, MCP und CLI bekämen getrennte Wege. Die Transaktion hält höchstens 15 s, und die Operationen sind selten.
- **Abruf bei jedem `core.listSources`.** Die Liste hinge von der Erreichbarkeit aller Quellen ab und bräuchte bis zu 15 s je Quelle.
- **Herausgeber nur über die Quellen eindeutig.** Eine Quelle `acme` neben einem eingebauten Plugin `acme/…` böte Plugins unter einer ID an, die die Instanz schon anders kennt.
- **Ein eigenes HTTP-Paket mit Timeouts und Limits.** Eine neue Abhängigkeit; `fetch` mit `AbortSignal` und gelesenem Stream reicht.

## Folgen

- Eine Quelle, die langsam antwortet, hält eine Verbindung aus dem Pool bis zu 15 s.
- Die Instanz ruft URLs ab, die der Instanz-Admin nennt, auch in interne Netze. Das ist eine Befugnis des Instanz-Admins; nur HTTP und HTTPS ohne Zugangsdaten sind erlaubt.
- Private Quellen (#96), Installation (#91) und Updates (#93) bauen auf dem Client und `core.plugin_sources` auf.
