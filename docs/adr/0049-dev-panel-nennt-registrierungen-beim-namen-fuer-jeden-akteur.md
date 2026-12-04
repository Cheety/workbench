# Das Dev-Panel nennt die Registrierungen der aktiven Plugins beim Namen, für jeden Akteur, ohne Werte von Beiträgen

Story 43 verlangt (#41), dass ein Dev-Panel Views, Commands, Operationen, Extension Points, Events und Overrides der aktiven Plugins zeigt, damit Plugin-Autoren ihre Integration prüfen; für einen Extension Point sollen seine Beiträge sichtbar sein, Secrets nie und sonst nur, was der Nutzer sehen darf. Views und Commands kennt nur der Client-Teil (ADR-0037, ADR-0038), Operationen, Extension Points, Beiträge und Events kennt nur der Kernel, die Freigabe der Overrides nur die Datenbank (ADR-0048).

## Eine Operation des Cores für den Server-Teil, die Shell fügt zusammen

`core.listPluginRegistrations` (Instanz, `query`) nennt je aktivem Plugin, nach Plugin-ID sortiert, seine Operationen mit Art, seine Extension Points mit den Plugins der angenommenen Beiträge, seine Events mit Version und seine Event-Abos. Der Kernel hält dafür beim Start fest, welche Beiträge er angenommen hat, Extension Point und Plugin, ohne Wert. Die Shell fragt beim Öffnen des Panels diese Operation und `core.listOverrides` und ordnet Views und Commands der geladenen Client-Teile dem Plugin zu, dessen Plugin-ID ihr Name trägt.

Erwogen wurden:

- Views und Commands auch auf dem Server zu nennen. Der Server kennt sie nicht; er müsste jeden Client-Teil laden, der React-Komponenten exportiert.
- Die Freigabe der Overrides in die neue Operation aufzunehmen. Dann gäbe es zwei Operationen, die dieselbe Tabelle lesen und dieselbe Regel für „freigegeben“ kennen; `core.listOverrides` liefert sie schon jedem Akteur.
- Die Daten in `GET /api/plugins` mitzuliefern. Die Route wäre dann für MCP und CLI nicht zu erreichen, wie bei ADR-0048.

## Namen, keine Werte

Die Operation gibt nur Namen, Arten und Versionen heraus, keine Schemas, keine Werte von Beiträgen, Settings oder Secrets. Den Wert eines Beitrags liest nach ADR-0045 allein das deklarierende Plugin, in einer Operation mit eigenem Recht; zeigte das Panel ihn, umginge es dieses Recht, und ein Beitrag kann Daten tragen, die nicht jeder sehen soll. Sichtbar ist ein Beitrag als das Plugin, das ihn geleistet hat, in der Reihenfolge, in der das deklarierende Plugin ihn liest.

Erwogen wurde, die Werte dem Instanz-Admin zu zeigen. Der Core kann einem Wert nicht ansehen, ob er ein Secret ist, und das Panel soll nie eines zeigen.

## Jeder Akteur

Jeder Akteur darf die Operation aufrufen. Namen und Arten aller Operationen nennt `GET /api/operations` schon jedem angemeldeten Aufrufer, Views und Commands stehen in den Client-Teilen, die jede Shell lädt, und die Overrides liefert `core.listOverrides` jedem Akteur. Extension Points, Events und Event-Abos sind Namen aus dem Code der Plugins und sagen nichts über die Inhalte eines Workspace. Erwogen wurde, das Panel dem Instanz-Admin vorzubehalten; ein Plugin-Autor ohne Admin-Rechte könnte dann auf einer geteilten Entwicklungsinstanz nicht prüfen, ob sein Beitrag angenommen wurde.

## Consequences

- Ein abgelehnter oder entfallener Beitrag erscheint nicht im Panel, nur im Log (`contribution rejected`, `contribution dropped`).
- Das Panel zeigt den Stand beim Start der Instanz; Registrierungen ändern sich erst mit einem Neustart, Freigaben von Overrides beim nächsten Öffnen.
- Services und Jobs eines Plugins nennt das Panel noch nicht; die Story verlangt sie nicht.
