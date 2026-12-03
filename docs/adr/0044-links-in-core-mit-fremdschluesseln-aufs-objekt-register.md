# Links sind eine Tabelle des Cores mit Fremdschlüsseln auf das Objekt-Register, Link-Typen stehen in der Plugin-Definition

Stories 46 bis 48 verlangen (#36), dass Plugins Link-Typen deklarieren, Nutzer Objekte verschiedener Plugins im selben Workspace verlinken, das Abmelden eines Objekts seine Links entfernt und ein Verweis auf ein nicht mehr vorhandenes Objekt als „Objekt nicht verfügbar“ erscheint statt eines Fehlers. Backlinks sieht nur, wer Mitglied ist (Story 11). Links und Backlinks eines Link-Typs sollen über Indizes kommen, ohne die Tabelle der Links ganz zu lesen. Das Objekt-Register (ADR-0042) ist die Grundlage; ADR-0003 sieht `core.links` neben `core.objects` vor.

## Link-Typen in `linkTypes` der Plugin-Definition

Ein Plugin deklariert seine Link-Typen neben Rechten, Operationen und Settings in `definePlugin({ linkTypes: [defineLinkType({ name })] })`. Der Name trägt wie Rechte, Events und Settings die volle Plugin-ID (ADR-0043), dahinter einen Schlüssel in kebab-case: `workbench/tasks.derived-from`. Der Kernel prüft Form und Doppelte beim Laden (`invalid_manifest`); `core.linkObjects` nimmt nur Link-Typen aktiver Plugins an (`core.undeclared_link_type`).

Ein Link-Typ legt nicht fest, welche Typen von Objekten er verbindet. Jeder deklarierte Link-Typ verbindet zwei beliebige Objekte desselben Workspace; welche Paare sinnvoll sind, entscheidet der Client, der den Link anlegt.

Erwogen wurden:

- Link-Typen im `manifest`. Das Manifest hält Name, `requires` und Capabilities, alles, was der Kernel vor dem Laden des Codes braucht; Rechte, Settings und Events, die erst die Definition kennt, stehen daneben. Link-Typen gehören zu diesen.
- Link-Typen mit Ausgangs- und Zieltypen (`from: ["task"]`, `to: ["note"]`). Das beschränkte Links früh, verlangte aber, dass ein Plugin die Objekttypen fremder Plugins kennt und benennt; ohne einen zweiten Anwendungsfall ist das spekulativ. Es lässt sich additiv als optionales Feld ergänzen.
- Link-Typen ohne Plugin-ID (`derived-from`). Zwei Plugins könnten denselben Namen mit verschiedener Bedeutung deklarieren.

## Tabelle `core.links` mit Fremdschlüsseln, die beim Abmelden löschen

`core.links` hält je Link den Workspace, Plugin, Typ und ID des Ausgangsobjekts, den Link-Typ (`link_type`) und Plugin, Typ und ID des Zielobjekts; der Primärschlüssel über Ausgangsobjekt, Link-Typ und Zielobjekt macht einen Link eindeutig, ein zweites Anlegen ändert nichts (`ON CONFLICT DO NOTHING`). Zwei Fremdschlüssel verweisen über `(plugin, type, id, workspace_id)` auf `core.objects`, das dafür einen eindeutigen Schlüssel über diese vier Spalten bekommt. Damit gilt in Postgres selbst:

- Ein Link verbindet nur angemeldete Objekte, und beide gehören zum Workspace des Links. Ein Link über Workspace-Grenzen ist kein Zeilenzustand, den es geben kann.
- `ON DELETE CASCADE` entfernt die Links eines Objekts in beide Richtungen in der Anweisung, die es aus dem Register löscht, also in der Transaktion der Mutation, die `ctx.objects.unregister` ruft. Ein Rollback nimmt beides zurück; `ctx.objects` und das SDK ändern sich nicht.

`core.linkObjects` prüft beide Objekte vorher mit `ctx.auth.requireAccess`, wie eine Operation eines Plugins ihre Objekte (`target: "object"`): Ein nicht angemeldetes Objekt und eines eines anderen Workspace scheitern gleich mit `object_not_found`, der zweite Fall mit Audit-Eintrag `denied`. Die Fremdschlüssel sind die zweite Sicherung, falls ein Objekt zwischen Prüfung und Einfügen abgemeldet wird; `core.linkObjects` übersetzt die Verletzung (SQLSTATE `23503`) in `object_not_found`, so dass der Aufrufer dieselbe Antwort erhält wie für ein Objekt, das schon bei der Prüfung fehlte.

Erwogen wurden:

- Links ohne Fremdschlüssel, die `unregister` mit einem eigenen `DELETE` entfernt. Das wäre im Code sichtbarer, aber die Regel „nur im selben Workspace“ hinge allein an der Anwendung, und jeder künftige Weg, der Objekte löscht (etwa das Löschen eines Workspace, Story 49), müsste an die Links denken.
- Links in den Schemas der Plugins. Das verletzte ADR-0003; Backlinks auf ein Objekt müssten alle Plugin-Schemas lesen.
- Links über Events pflegen. Ein Link hinkte dem Abmelden hinterher, und in der Zwischenzeit zeigte er auf ein Objekt, das es nicht mehr gibt.

## Lesen als Operationen auf einem Objekt, über zwei Indizes

`core.listLinks` und `core.listBacklinks` sind Queries mit `target: "object"` und dem Recht `core.link.read`, das alle Startrollen haben; `core.linkObjects` braucht `core.link.edit` (`owner`, `editor`). Die Pipeline prüft Mitgliedschaft, Token-Scope und Recht wie für jede Operation auf einem Workspace; ein Nichtmitglied erhält `workspace_not_found` und erfährt nichts über Backlinks. Das Objekt selbst prüft die Operation mit `ctx.auth`, so dass ein Mitglied eines Workspace über ihn keine Links eines Objekts eines anderen Workspace liest. Weil beide Enden eines Links im selben Workspace liegen, nennt eine Liste nie ein fremdes Objekt.

Die Links eines Objekts kommen über den Primärschlüssel, der mit dem Ausgangsobjekt beginnt und danach nach Link-Typ und Zielobjekt sortiert ist. Die Backlinks kommen über `links_to_type_idx` auf `(to_plugin, to_type, to_id, link_type, from_plugin, from_type, from_id)`: Das Präfix bis `link_type` beantwortet „alle Backlinks dieses Typs“, ohne Typ dasselbe Präfix bis zum Objekt. Beide Indizes liefern die Reihenfolge der Seite (Link-Typ, dann Plugin, Typ und ID des anderen Objekts), Postgres sortiert nichts und liest ab dem Cursor nur die Seite; den Titel des anderen Objekts holt es je Zeile über den Primärschlüssel von `core.objects`. Tests prüfen mit `EXPLAIN` auf 80 000 Links, dass beide Pläne diese Indizes nutzen, weder Seq Scan noch Sort enthalten. Der Fremdschlüssel vom Zielobjekt nutzt denselben Index beim Löschen, der vom Ausgangsobjekt den Primärschlüssel.

Erwogen wurde ein eigener Index nur auf das Ausgangsobjekt. Er doppelte das Präfix des Primärschlüssels.

## „Objekt nicht verfügbar“ in der Shell

Weil das Abmelden die Links entfernt, zeigt kein Link in `core.links` ins Leere. Verwaist ist dagegen ein Verweis, den ein Client schon hält: eine Liste von Links, die die Shell vor dem Abmelden geladen hat, oder ein Verweis, den ein Plugin in seinen eigenen Daten führt. Öffnet der Nutzer einen solchen Verweis, antworten `core.listLinks` und `core.listBacklinks` mit `object_not_found`, und die Shell zeigt „Objekt nicht verfügbar“ statt eines Fehlers. Dieselbe Antwort erhält, wer ein Objekt eines anderen Workspace nennt; die Shell unterscheidet beides nicht und verrät so nichts.

Erwogen wurde, Links beim Abmelden stehen zu lassen und in den Listen mit `title: null` als nicht verfügbar zu markieren. Das widerspricht dem Akzeptanzkriterium, dass das Abmelden die Links entfernt, und ließe die Tabelle wachsen, ohne dass jemand aufräumt.

## Consequences

- Der eindeutige Schlüssel `objects_key_workspace_key` macht jedes An- und Abmelden um einen Index teurer.
- Links eines Link-Typs, dessen Plugin die Instanz nicht mehr aktiviert, bleiben und erscheinen weiter; nur neue Links dieses Typs scheitern. Die Objekte eines solchen Plugins bleiben ohnehin im Register (ADR-0042).
- Ein Link lässt sich nur entfernen, indem eines seiner Objekte abgemeldet wird; eine Operation zum Entlinken gehört nicht zu #36.
- Ein Link-Typ beschränkt nicht, welche Objekttypen er verbindet. Wer das braucht, ergänzt die Deklaration um optionale Felder.
