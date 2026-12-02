# Das Theme ist ein Setting des Cores; jedes Theme ist ein Satz von shadcn-Tokens, den `data-theme` wählt

Story 67 verlangt (#32), dass Nutzer ein Theme auf Basis der shadcn-Tokens wählen und die Wahl ein Setting ist. Ein Wechsel soll sofort auf Shell und Views wirken, nach dem Neuladen erhalten bleiben, und jedes mitgelieferte Theme soll die Kontrastregeln von WCAG 2.2 AA erfüllen. Bisher deklarieren nur Plugins Settings (ADR-0036), und `@workbench/ui` kennt nur einen hellen Satz von Tokens.

## Das Setting `core.theme`

Der Core deklariert selbst ein Setting, `core.theme`, mit `defineSetting()` wie ein Plugin und prüft es mit derselben Funktion. Der Kernel stellt es in den Katalog neben die Settings der aktiven Plugins; `core.listSettings`, die Operationen zum Setzen, Löschen und Sperren, das Audit und der Dialog „Settings“ behandeln es ohne Änderung. Der Name `core` ist für Plugins gesperrt, ein Plugin kann das Setting also nicht verdecken. Der Wert ist ein `enum` der mitgelieferten Themes, `light` und `dark`, mit Default `light`; die Liste steht einmal in `@workbench/ui/themes`, neben den Tokens, und Core wie Shell lesen sie dort.

Erlaubt sind die Ebenen Instanz und Nutzer: Der Instanz-Admin wählt das Theme für alle oder sperrt es, jeder Nutzer wählt seines für sich, in jedem Workspace gleich. Erwogen wurde zusätzlich die Ebene Workspace. Dann wechselte die Farbe beim Wechsel des Workspace, und die Shell müsste das Theme bei jedem Wechsel neu fragen und dazwischen das alte zeigen; die Story verlangt das nicht, und die Ebene lässt sich später erlauben, ohne einen gespeicherten Wert ungültig zu machen.

Erwogen wurden:

- ein Plugin `theme`, das das Setting deklariert. Das Theme gehört zur Shell und zu `@workbench/ui`, die der Core ausliefert; ohne das Plugin hätte die Shell kein Theme, und die Shell müsste den Namen eines Plugins kennen, was ADR-0004 und ADR-0007 ausschließen.
- die Wahl nur im Browser zu halten (`localStorage`). Sie gälte dann nur in einem Browser, der Instanz-Admin könnte kein Theme vorgeben oder sperren, und die Wahl wäre kein Setting, wie die Story es verlangt.
- ein Theme als Präferenz des Betriebssystems (`prefers-color-scheme`). Das wählt nicht der Nutzer in der Workbench; als weiterer Wert `system` lässt es sich später ergänzen.

## Tokens und Anwendung

Ein Theme ist ein Satz von Werten der shadcn-Tokens in `packages/ui/src/styles.css`: der helle unter `:root`, jeder weitere unter `[data-theme="<name>"]`. Die Shell setzt `data-theme` an das Wurzelelement, sobald der Nutzer angemeldet ist (`core.listPersonalSettings`, auch ohne Workspace), und wieder, sobald der Dialog „Settings“ die Settings neu listet, also nach jedem Speichern oder Löschen eines Werts. Views erben die Tokens, weil sie im selben Dokument laufen; ein Plugin tut dafür nichts, solange es Farben über die Tokens nimmt. Ein Popout hat ein eigenes Dokument, in das dockview die Stylesheets kopiert, nicht aber das Wurzelelement; die Shell spiegelt `data-theme` deshalb in jedes offene Popout, auch wenn es sich ändert. Dockview zeichnet seine Reiter und Flächen mit eigenen Farben; `docking-theme.css` im Core leitet sie aus den Tokens ab, damit jedes Theme sie erreicht.

Erwogen wurden:

- Klassen wie `.dark` von Tailwind statt eines Attributs. Ein Attribut mit dem Namen des Themes trägt mehr als zwei Themes, ohne dass sich Klassen gegenseitig ausschließen müssen.
- ein eigener Request für das Theme, etwa ein Feld in `GET /api/session`. Er änderte eine öffentliche Antwort für eine Frage, die eine Liste der Settings schon beantwortet.
- das Theme mit `core.listSettings` zu fragen, sobald die Shell einen Workspace zeigt. So hatte ein Nutzer ohne Workspace immer `light`, obwohl sein Wert und der der Instanz keinen Workspace brauchen. `core.listPersonalSettings` listet deshalb jedes Setting, das die Ebene Workspace nicht erlaubt, mit den Werten der Instanz und des Aufrufers; es gilt für ihn in jedem Workspace und ohne einen. Die Operation kennt das Theme nicht und kommt hinzu, ohne eine bestehende zu ändern.

## Consequences

- Zeigt die Shell keinen Workspace, listet der Dialog „Settings“ statt `core.listSettings` die persönlichen Settings mit `core.listPersonalSettings` und bietet je Setting nur den Wert des Nutzers an. `core.setUserSetting` und `core.clearUserSetting` sind Operationen der Instanz und brauchen keinen Workspace; so wählt auch ein Nutzer ohne Workspace sein Theme, und die Shell zeigt es sofort. In einem Workspace bleibt der Dialog, wie er war.
- Die Shell merkt sich das zuletzt gezeigte Theme im `localStorage` des Browsers unter `workbench.theme`, als Hinweis, nicht als Quelle: Ein klassisches Skript im `<head>` der Seite setzt es vor dem ersten Zeichnen, damit ein Nutzer mit `dark` nach dem Neuladen nicht `light` aufblitzen sieht, bis `core.listPersonalSettings` antwortet; die Antwort ersetzt den Hinweis. Verworfen war das zuerst, weil es eine zweite Quelle neben dem Setting wäre; als Hinweis entscheidet es nichts, was das Setting nicht sofort wieder entscheidet. Ein Modul-Skript reicht dafür nicht, es läuft erst nach dem Parsen der Seite.
- Nach dem Abmelden, und wenn die Shell ohne Session die Anmeldung zeigt, setzt die Shell `light` zurück und löscht den Hinweis, damit die Anmeldung des nächsten Nutzers in einem geteilten Browser nicht das Theme des vorigen zeigt. Ist die Session abgelaufen, zeigt die Seite das Theme des Hinweises nur, bis `GET /api/session` antwortet.
- Wer ein Theme hinzufügt, ergänzt `THEMES` und einen Satz Tokens in `styles.css`; der Test mit axe-core in `shell-end-to-end.test.ts` prüft jedes mitgelieferte Theme und muss dann das neue nennen.
- Der Wert eines Themes, das ein späteres Update entfernt, bleibt gespeichert, zählt aber nicht (ADR-0036); die Shell zeigt dann den nächsten gültigen Wert oder `light`.
