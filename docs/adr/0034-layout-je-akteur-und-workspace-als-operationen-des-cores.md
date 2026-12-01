# Das Layout je Akteur und Workspace speichert der Core über zwei Operationen; die Shell speichert jede Änderung und setzt per Command zurück

Stories 58, 61 und 62 verlangen (#27), dass ein Nutzer sein Layout pro Workspace behält und per Command zurücksetzt, dass eine View eines fehlenden Plugins mit „Plugin nicht installiert“ erscheint (die Story sagt Platzhalter-Panel; das Glossar nennt sie fehlende View) und dass er sieht, welches Plugin das Default-Layout ersetzt, und es zurücksetzen kann. Ein Nutzer darf das Layout eines anderen weder lesen noch ändern. Spec #1 legt Layouts als Tabelle im Schema `core` fest. ADR-0033 ließ das Layout beim Neuladen zurückfallen; diese Entscheidung hebt das auf.

## Speichern über Operationen

`core.findLayout` und `core.saveLayout` sind Operationen des Cores auf dem Workspace, mit dem Recht `core.layout.arrange`, das alle drei Startrollen haben. Beide lesen und schreiben nur die Zeile des aufrufenden Akteurs in `core.layouts` (Schlüssel Workspace, Art und ID des Akteurs); eine Eingabe, die einen anderen Akteur nennt, gibt es nicht. Ohne Mitgliedschaft antwortet die Pipeline mit `workspace_not_found` wie für jede Operation auf dem Workspace, mit Token-Scope, CSRF-Prüfung und Audit wie überall.

Erwogen wurden:

- eine eigene Route wie `GET`/`PUT /api/workspaces/{workspace}/layout` außerhalb der Pipeline. Sie bräuchte eigene Prüfungen von Mitgliedschaft, Token-Scope und CSRF, und MCP und CLI erreichten das Layout nicht.
- das Layout im `localStorage` des Browsers. Es ginge mit jedem anderen Browser verloren, und Workspace-Layouts (#28) brauchen es ohnehin auf dem Server.

## Inhalt

Der Core speichert, welches Layout-Plugin das Layout zeigt (`layoutPlugin`), und je Region ein JSON-Objekt, das nur die Shell deutet: den Zustand der Docking-Fläche aus `toJSON()` von dockview, höchstens 256 KiB. So kennt der Core weder Regionen noch dockview. Die Shell prüft die Grundform beim Lesen und zeigt eine Region, deren Zustand sie nicht wiederherstellen kann, im Default-Zustand. Ein Fenster eines Popouts öffnet sie beim Wiederherstellen nicht, weil der Browser ein Fenster ohne Klick blockiert; dessen Views legt sie in die Region zurück.

## Speichern bei jeder Änderung

Die Shell speichert nach jeder Änderung der Anordnung (`onDidLayoutChange` je Region), sobald alle Regionen der ersten Anzeige angedockt sind, höchstens ein Speichern zugleich. Ein wiederhergestelltes Layout speichert sie nicht erneut, erst die nächste Änderung, die davon abweicht; ohne gespeichertes Layout speichert sie die Default-Anordnung aller Regionen einmal. So hinterlässt ein Neuladen keinen Audit-Eintrag, und kein Speichern enthält nur einen Teil der Regionen. Was während eines Speicherns geschieht, speichert sie danach in einem Schritt, und eine Anordnung, die der zuletzt gespeicherten gleicht, nicht erneut. Erwogen wurde ein Speichern nach einer Ruhezeit (Debounce); es verlöre die letzte Änderung, wenn der Nutzer die Seite in der Ruhezeit schließt, und bräuchte eine Uhr im Client.

## Wiederherstellen

Gibt es ein gespeichertes Layout, stellt die Shell jede Region daraus her und öffnet keine View von selbst; eine geschlossene bleibt geschlossen, eine View, die nach dem Speichern hinzukam, öffnet der Nutzer über die Navigation. Eine View, deren Plugin nicht mehr aktiv ist, ist eine fehlende View: Sie steht mit ihrem gespeicherten Titel und „Plugin nicht installiert“ da; der Nutzer kann sie verschieben, teilen, schweben lassen oder schließen.

## Default-Layout, Ersatz und Zurücksetzen

Die Shell zeigt das Layout des Plugins, das das gespeicherte Layout nennt, solange es aktiv ist, sonst wie bisher das des ersten aktiven Plugins, das eines hat (ADR-0032). Ist das nicht `default-layout`, ersetzt es das Default-Layout, und die Shell nennt das Plugin. Das Command „Layout zurücksetzen“ zeigt das Layout von `default-layout` (ist es nicht aktiv, das des ersten Layout-Plugins) mit seiner Default-Anordnung und speichert es. Hinweis und Command stehen in einer Leiste der Shell unter dem Layout, nicht im Layout selbst: Ein ersetzendes Layout-Plugin könnte sie sonst weglassen. Solange es die Command-Palette (#30) nicht gibt, ist das Command eine Schaltfläche in dieser Leiste; mit der Palette kommt es auch dorthin. Dort wählt der Nutzer auch den Workspace; ohne Mitgliedschaft gilt das Layout bis zum Neuladen wie bisher. Erwogen wurde, den Namen `default-layout` nicht in der Shell zu nennen und das Default-Layout als Eigenschaft eines Client-Teils zu deklarieren; welches Plugin ein anderes ersetzen darf, regelt aber erst der Override (#40), und bis dahin legt das Glossar das Plugin fest.

## Consequences

- Jede Änderung der Anordnung, auch die Größe einer geteilten Region, ist eine Mutation mit Audit-Eintrag; das Audit wächst mit der Arbeit am Layout.
- Die erste Anzeige eines Workspace speichert dessen Default-Anordnung einmal; jedes weitere Neuladen speichert nichts.
- Wer eine Mitgliedschaft verliert, behält seine Zeile in `core.layouts`, erreicht sie aber nicht mehr; die Löschung eines Nutzers entfernt seine Layouts.
- Eine neue View öffnet sich in einem gespeicherten Layout nicht von selbst.
- Nach dem Zurücksetzen bietet die Shell das ersetzende Layout nicht wieder an; das folgt mit den Overrides (#40).
- Die Shell wählt aus der ersten Seite von `core.listWorkspaces` (höchstens 100 Workspaces).
