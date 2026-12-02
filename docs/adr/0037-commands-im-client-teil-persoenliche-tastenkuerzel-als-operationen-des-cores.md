# Commands stehen im Client-Teil, die Shell blendet sie über die aufrufbaren Operationen aus; persönliche Tastenkürzel speichert der Core je Akteur und Command

Stories 63 und 64 verlangen (#30), dass Plugins Commands deklarieren, die eine Operation aufrufen oder eine reine Client-Aktion ausführen, dass die Command-Palette nur Commands zeigt, die der Nutzer ausführen darf, und dass ein Nutzer Tastenkürzel persönlich überschreibt. Das Glossar nennt einen Command einen Eintrag in Command-Palette, Menü oder Tastenkürzel im Client. ADR-0034 ließ das Zurücksetzen des Layouts eine Schaltfläche sein, bis es die Palette gibt.

## Deklaration im Client-Teil

Ein Plugin nennt seine Commands in `defineClientPlugin({ commands })`, jedes mit `id` in camelCase, einem Text seiner `messages` als Titel, optional einem Default-Tastenkürzel und als `kind` entweder `operation` (eine Operation des eigenen Plugins in camelCase, dazu `input`, eine Funktion, die aus den Texten der Sprache des Nutzers die Eingabe macht) oder `client` (eine Funktion `run`, die über `openView` eine View des Plugins zeigt). Die Shell führt einen Command als `<plugin>.<id>`, ihre eigenen als `core.<id>` (`core.resetLayout`, `core.changeShortcuts`), und lehnt einen Client-Teil mit ungültigem Command ab (`InvalidClientPluginError`). Ein Command ruft eine Operation nur auf dem gezeigten Workspace auf.

Erwogen wurden:

- Commands in der Plugin-Definition auf dem Server, wie Operationen und Settings (ADR-0010, ADR-0036). Eine Client-Aktion ist aber Code, der im Browser läuft; der Server könnte nur einen Teil der Commands kennen, und Titel kommen ohnehin übersetzt aus dem Client-Teil. MCP und CLI haben für Commands keine Verwendung, sie rufen Operationen direkt.
- Commands, die Operationen auf der Instanz aufrufen. Kein Command des Referenz-Plugins braucht das; sie lassen sich als weitere `kind` ergänzen, ohne einen bestehenden Command zu brechen.

## Ausblenden über die aufrufbaren Operationen

`GET /api/workspaces/{workspace}/operations` nennt die Operationen auf dem Workspace, die der Aufrufer dort aufrufen darf. Die Pipeline entscheidet das mit derselben Funktion wie bei einem Aufruf: Mitgliedschaft, Token-Scope, Instanz-Admin, dann das Recht der Rolle; eine eigene Rolle liest sie dafür einmal aus `core.role_rights`, nicht je Operation. Ohne Mitgliedschaft antwortet sie wie ein Aufruf mit 404 `workspace_not_found`. Die Liste schreibt keinen Audit-Eintrag, weil sie keinen Aufruf versucht. Die Shell fragt sie beim Anzeigen eines Workspace und bei jedem Öffnen der Palette und bietet einen Command, der eine Operation aufruft, nur an, wenn sie darin steht; auch sein Tastenkürzel wirkt sonst nicht. Bis die Antwort da ist oder ohne Workspace bietet sie nur Client-Aktionen an. Der Server bleibt die Autorität: Ändert sich die Rolle zwischen Anzeige und Aufruf, scheitert der Aufruf, und die Shell meldet es.

Erwogen wurden:

- eine Operation `core.listExecutableOperations`. Der Kontext einer Operation kennt weder den Token-Scope des Aufrufs noch die Registry, und eine Operation, die über die Rechte aller Operationen urteilt, bräuchte eine Ausnahme in der Pipeline. Die Route liegt neben `GET /api/operations`, das ebenfalls außerhalb der Pipeline listet.
- jeden Command erst beim Ausführen prüfen und scheitern lassen. Die Story verlangt, dass verbotene Commands nicht erscheinen.
- die Rechte der Rolle an die Shell geben und dort entscheiden. Die Regeln (Token-Scope, Instanz-Admin, eigene Rollen) stünden dann ein zweites Mal im Client.

## Persönliche Tastenkürzel

Ein Tastenkürzel ist Text in kanonischer Form (`Alt+Shift+N`, Modifier in der Reihenfolge `Ctrl`, `Alt`, `Shift`, `Meta`), den `@workbench/sdk` als Werte-Typ `Shortcut` mit `shortcut(text)`, `isShortcut` und `shortcutOf(keyPress)` beschreibt, damit Shell und Core dieselbe Regel prüfen. Es braucht `Ctrl`, `Alt` oder `Meta` oder eine Funktionstaste, damit Tippen nie ein Command auslöst. Die Taste kommt aus `KeyboardEvent.key`, nicht aus `code`, damit der Nutzer sieht, was auf seiner Tastatur steht; auf macOS erzeugt `Alt` mit einem Buchstaben oft ein anderes Zeichen, dort nimmt man `Meta`.

Der Core speichert nur die Abweichungen vom Default, je Akteur und Command eine Zeile in `core.shortcuts` (Migration `0055_create_shortcuts.sql`), mit `core.listShortcuts`, `core.setShortcut` (ein Kürzel oder `null` für keins) und `core.clearShortcut` (zurück zum Default), Operationen auf der Instanz für jeden Akteur für sich, wie `core.setUserSetting`. Ein Kürzel ist je Akteur eindeutig (`UNIQUE`, `core.shortcut_taken` 409), ein Akteur hat höchstens 500 Zeilen (`core.too_many_shortcuts`); `core.setShortcut` nimmt dafür eine Advisory-Lock je Akteur bis zum Ende der Transaktion, damit zwei gleichzeitige Aufrufe nicht beide ein freies Kürzel oder weniger als 500 Zeilen sehen; `core.listShortcuts` liefert sie deshalb ohne Seiten. Die Löschung eines Nutzers entfernt seine Kürzel. Der Core kennt die Commands nicht und prüft nur die Form des Namens; ein Kürzel eines Commands, den es nicht mehr gibt, bleibt stehen und wirkt nicht.

Welches Kürzel welchen Command auslöst, entscheidet die Shell: das persönliche vor dem Default, ein Default für den ersten Command, der es deklariert, und `Ctrl+K` immer für die Palette. Ein Kürzel, das schon ein anderer Command hat, und `Ctrl+K` nimmt der Dialog „Tastenkürzel“ nicht an und sagt warum.

Erwogen wurden:

- ein Setting des Cores auf der Ebene Nutzer mit allen Kürzeln als ein JSON-Objekt (ADR-0036). Es spart Tabelle und Operationen, aber jede Änderung schriebe das ganze Objekt (zwei Tabs überschrieben einander), das Setting erschiene im Settings-Dialog als JSON-Feld und in jeder Liste der Settings, und `core.listSettings` braucht einen Workspace.
- die Kürzel im `localStorage`. Sie gingen mit jedem anderen Browser verloren, und „gilt nur für diesen Nutzer“ hinge am Browser statt am Akteur.

## Palette und Tastatur

Die Palette ist ein nativer modaler `<dialog>` wie die übrigen der Shell (ADR-0033): ein Combobox-Feld mit `aria-activedescendant` auf eine Listbox, Pfeiltasten wählen, Enter führt aus, Escape schließt, und der Browser gibt den Fokus an das Element zurück, das ihn vorher hatte. `Ctrl+K` und die Schaltfläche „Commands“ unter dem Layout öffnen sie. Der Dialog „Tastenkürzel“ zeichnet ein Kürzel auf, solange seine Schaltfläche „Tastenkürzel von … ändern“ den Fokus hat: Die nächste Taste mit Modifier ist das Kürzel, Escape bricht ab, Tab beendet die Aufnahme und bewegt den Fokus weiter, damit die Tastatur nie gefangen ist. Solange ein Dialog offen ist, lösen Kürzel nichts aus. Steht der Fokus in einem Feld, in das der Nutzer Text tippt (Textfeld, Textbereich, `contenteditable`), lösen Kürzel ebenfalls keinen Command aus, weil `Alt` oder `Ctrl` mit einer Taste dort oft ein Zeichen oder eine Bearbeitung ist (auf macOS und mit AltGr ein Sonderzeichen); `Ctrl+K` öffnet die Palette auch dort, damit sie von überall per Tastatur erreichbar bleibt, und tippt in einem Feld des Browsers nichts. Erwogen wurde, auch `Ctrl+K` in Feldern zu ignorieren; dann müsste der Nutzer das Feld erst verlassen. Das Ergebnis eines Commands meldet die Shell in einer Statuszeile („Notiz anlegen: erledigt.“).

Erwogen wurde, das Kürzel als Text eintippen zu lassen. Die Schreibweise der Modifier müsste der Nutzer kennen, und ein Tippfehler fiele erst beim Speichern auf.

## Consequences

- „Layout zurücksetzen“ ist jetzt das Command `core.resetLayout` in der Palette; die Schaltfläche in der Leiste bleibt.
- Eine Instanz zeigt einem Akteur ohne Mitgliedschaft nur die Client-Aktionen.
- Commands erscheinen noch nicht in Menüs; die Deklaration lässt das zu, ohne sich zu ändern.
- Jede Änderung eines Kürzels hinterlässt einen Audit-Eintrag ohne das Kürzel.
