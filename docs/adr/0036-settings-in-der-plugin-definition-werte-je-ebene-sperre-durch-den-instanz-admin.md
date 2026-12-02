# Settings stehen in der Plugin-Definition, der Core speichert ihre Werte je Ebene und sperrt sie nur auf Instanz-Ebene

Stories 50 bis 52 verlangen (#29), dass ein Plugin Settings per JSON Schema samt erlaubter Ebenen deklariert, damit die UI sie automatisch rendert; dass der Wert des Nutzers vor dem des Workspace und der Instanz gilt, sofern das Setting nicht gesperrt ist; und dass nur der Instanz-Admin Instanzwerte setzt und Settings sperrt. Das Glossar nennt die Ebenen Instanz, Workspace und Nutzer.

## Deklaration

Ein Plugin nennt seine Settings in `definePlugin({ settings })`, jedes mit `defineSetting({ key, schema, levels, default })` aus `@workbench/sdk`. Der Core führt es als `<plugin>.<key>`. `schema` ist ein Standard Schema wie Ein- und Ausgabe einer Operation (ADR-0010), das sich zusätzlich als JSON Schema beschreibt (Standard JSON Schema, `~standard.jsonSchema`, das zod 4 erfüllt). Der Kernel prüft beim Laden, dass der Schlüssel ein Name in camelCase ist, das Schema sich als JSON-Objekt beschreiben lässt, die Ebenen nicht leer sind und keine doppelt vorkommt und der Default ein JSON-Wert ist, den das Schema annimmt; sonst ist das Plugin ungültig (`invalid_manifest`). Dafür ist die Prüfung einer Plugin-Definition jetzt asynchron, weil `validate` eines Standard Schema ein Promise liefern darf.

Erwogen wurden:

- ein rohes JSON Schema als Objekt in der Deklaration. Der Core müsste JSON Schema dann selbst auswerten: mit ajv als neuer Abhängigkeit oder mit `z.fromJSONSchema`, das nur einen Teil von JSON Schema versteht; das Plugin hätte keinen Typ für den Wert, und zwei Plugins könnten dasselbe Schema verschieden auslegen. Mit Standard Schema prüft der Core mit dem Validator des Plugins und beschreibt das Schema als JSON Schema, das die UI rendert.
- Settings in `activate` über `ctx` zu registrieren. Wie bei Operationen (ADR-0010) stünden sie dann erst nach der Aktivierung fest, und ein Fehler fiele erst dort auf.

## Speicherung

Der Core hält die Werte im Schema `core` (Migration `0053_create_settings.sql`), je Ebene eine Tabelle mit eigenem Primärschlüssel: `core.instance_setting_values` (je Setting), `core.workspace_setting_values` (je Workspace und Setting) und `core.user_setting_values` (je Akteur und Setting), dazu `core.setting_locks` (je Setting). Ein Wert ist JSON (`jsonb`), höchstens 64 KiB, gemessen als `jsonb`-Text, wie die `CHECK`-Bedingung der Tabellen es tut; der Core fragt Postgres nach dieser Länge, bevor er schreibt, weil `JSON.stringify` ohne Leerzeichen und Zahlen anders schreibt und ein Wert sonst an der Bedingung statt mit `core.invalid_setting_value` scheiterte. Erwogen wurde eine Tabelle mit einer Spalte für die Ebene und je nach Ebene leeren Spalten für Workspace und Akteur; sie bräuchte `CHECK`-Bedingungen und Teilindizes für das, was drei Primärschlüssel ohnehin sichern.

Gespeichert wird der Wert, wie das Schema ihn liefert, nicht wie er ankam: Ein Schema, das kürzt oder umwandelt (`z.string().trim()`), bestimmt so den effektiven Wert. Weil die Auflösung gespeicherte Werte erneut durch das Schema prüft, muss das Schema seine eigene Ausgabe wieder annehmen; eine Umwandlung in einen anderen Typ ließe den Wert nicht mehr zählen.

Der Wert der Ebene Nutzer gilt je Akteur in jedem Workspace, nicht je Workspace. Story 51 spricht von „meiner Einstellung“, die vor der des Workspace gilt; ein Nutzer, der eine Schriftgröße wählt, erwartet sie in jedem Workspace. Erwogen wurde ein Wert je Nutzer und Workspace; dann müsste ein Nutzer dieselbe Wahl in jedem Workspace wiederholen, und die Ebene Workspace und die Ebene Nutzer wären nicht mehr unabhängig. Wie das Layout (ADR-0034) gilt die Ebene für jeden Akteur, auch einen Service-Account. Die Löschung eines Nutzers entfernt seine Werte.

## Auflösung

`core.listSettings` nennt für den aufrufenden Akteur in einem Workspace jedes Setting der aktiven Plugins mit JSON Schema, erlaubten Ebenen, Default, den Werten je Ebene, Sperre und dem effektiven Wert samt der Ebene, von der er kommt: Nutzer vor Workspace vor Instanz vor Default. Es zählt nur ein Wert auf einer Ebene, die das Setting erlaubt, und einer, den das Schema annimmt. So schadet ein Wert nicht, den ein Update des Plugins nicht mehr zulässt; er bleibt gespeichert und gilt wieder, wenn das Schema ihn wieder annimmt.

## Sperre

Eine Sperre setzt nur der Instanz-Admin, und nur auf der Ebene Instanz: Ein gesperrtes Setting hat in jedem Workspace und für jeden Akteur den Instanzwert, ohne ihn den Default. Werte auf den Ebenen Workspace und Nutzer lehnt der Core mit `core.setting_locked` (409) ab; Werte, die vor der Sperre gesetzt wurden, bleiben gespeichert, zählen aber nicht, und gelten nach dem Entsperren wieder. Erwogen wurde, beim Sperren die Werte darunter zu löschen; dann ginge die Wahl der Nutzer verloren, obwohl die Sperre zurückgenommen werden kann. Erwogen wurde auch eine Sperre je Ebene, etwa durch den Owner eines Workspace für dessen Mitglieder; die Stories verlangen sie nicht, und sie lässt sich später als weitere Tabelle ergänzen.

Weil die Auflösung eine Sperre immer beachtet, braucht das Ablehnen eines Werts unter einer Sperre keine Zeilensperre: Kommt eine Sperre zwischen Prüfung und Schreiben eines Werts, wird der Wert zwar gespeichert, gilt aber nicht.

## Operationen und Rechte

Je Ebene gibt es eigene Operationen, weil eine Operation entweder auf der Instanz oder auf einem Workspace läuft und die Pipeline daran Token-Scope und Rechte prüft (ADR-0021, ADR-0023):

| Ebene     | Operationen                                                           | Wer                                     |
| --------- | --------------------------------------------------------------------- | --------------------------------------- |
| Instanz   | `core.setInstanceSetting`, `core.clearInstanceSetting`                | Instanz-Admin                           |
| Instanz   | `core.lockSetting`, `core.unlockSetting`, `core.listInstanceSettings` | Instanz-Admin                           |
| Workspace | `core.setWorkspaceSetting`, `core.clearWorkspaceSetting`              | Recht `core.setting.configure`: `owner` |
| Nutzer    | `core.setUserSetting`, `core.clearUserSetting`                        | jeder Akteur, für sich                  |
| alle      | `core.listSettings` auf dem Workspace                                 | Recht `core.setting.read`: alle drei    |

Werte des Workspace setzt nur `owner`, weil sie für alle Mitglieder gelten, wie Mitgliedschaften und das Audit eines Workspace; eine eigene Rolle kann das Recht erhalten. Erwogen wurde `editor`; dann könnte jeder, der Inhalte bearbeitet, das Verhalten des Workspace für alle ändern. `core.listInstanceSettings` lässt den Instanz-Admin Instanzwerte und Sperren ohne Mitgliedschaft sehen, wie er Workspaces ohne Mitgliedschaft verwaltet. Erwogen wurde eine Operation `core.setSetting` mit der Ebene in der Eingabe; ihre Autorisierung hinge dann von der Eingabe ab, an der Pipeline vorbei.

Die Fehler sind stabile Codes des Cores: `core.setting_not_found` (404) für ein Setting, das kein aktives Plugin deklariert, `core.setting_level_not_allowed` (422) für eine Ebene, die das Setting nicht erlaubt, `core.setting_locked` (409) und `core.invalid_setting_value` (422) für einen Wert, den das Schema ablehnt oder der größer als 64 KiB ist.

## Settings-UI

Die Shell zeigt die Settings in einem Dialog unter der Leiste des Layouts und rendert jedes Feld aus dem JSON Schema; ein Plugin bringt dafür keinen Code mit. Sie kennt die Formen, die ein Setting mit einem Wert braucht: `enum` mit Werten ohne Objekt oder Liste, `boolean`, `integer` und `number`, `string`; ein Objekt (`object`) oder eine Liste (`array`) bearbeitet der Nutzer als JSON-Text, den erst der Server gegen das Schema prüft. Für jede andere Form, etwa `anyOf`, sagt sie, dass sie kein Feld zeigen kann. Erwogen wurde ein Formular, das Objekte und Listen Feld für Feld aus dem Schema aufbaut; es bräuchte für jede Verschachtelung eigene Felder, während ein Objekt-Setting selten ist. Erwogen wurde auch JSON als Rückfall für jede Form; für ein `anyOf` aus Skalaren wäre ein Feld der passenden Art besser, sobald ein Plugin es braucht.

`core.listSettings` sagt nicht, welche Ebenen der Akteur schreiben darf. Die Shell bietet die Felder der Ebenen Workspace und Nutzer an, die das Setting erlaubt, und meldet eine Ablehnung (403, 409, 422) nach dem Speichern, wie beim Veröffentlichen eines Workspace-Layouts (ADR-0035). Den Teil des Instanz-Admins fragt sie erst, wenn der Nutzer „Werte der Instanz und Sperren verwalten“ wählt, mit `core.listInstanceSettings`; ein 403 heißt dann, dass er kein Instanz-Admin ist. Erwogen wurde, `core.listInstanceSettings` bei jedem Öffnen des Dialogs zu fragen; dann hinterließe jeder Nutzer, der nur seinen eigenen Wert ändern will, einen Audit-Eintrag `denied`. Erwogen wurde auch, die Session um ein Feld zu ergänzen, ob der Nutzer Instanz-Admin ist; das änderte `GET /api/session` für eine Frage, die nur dieser Dialog stellt.

## Consequences

- Die Settings-UI braucht für den Workspace nur `core.listSettings`: Schema, Ebenen, Werte, Sperre und effektiver Wert reichen, um ein Formular zu rendern; für Instanz und Sperren fragt sie `core.listInstanceSettings`. Die Beschriftung und die Texte der Werte einer Auswahl kommen übersetzt aus dem Client-Teil des Plugins (`defineClientPlugin({ settings })`, je Text ein Schlüssel seiner `messages`), sonst aus `title` und `description` des JSON Schema (in zod per `.meta()`), sonst aus dem Namen `<plugin>.<key>` und dem Wert, wie das Schema ihn nennt. Erwogen wurde, die Texte in das Schema auf dem Server zu legen; dann käme jede Sprache über die API, und der Server müsste die Sprache des Nutzers kennen, die bisher nur die Shell aushandelt.
- Ein Plugin liest den effektiven Wert seiner Settings über `ctx.readSetting(definition)`, mit derselben Auflösung wie `core.listSettings`, und nur die Settings, die es selbst deklariert: Der Core setzt den Namen aus dem Plugin der aufrufenden Operation und dem `key` zusammen. Erwogen wurde, den vollen Namen `<plugin>.<key>` anzunehmen; dann läse ein Plugin die Settings anderer, an ihrem Contract vorbei.
- `core.listSettings` und `core.listInstanceSettings` liefern höchstens 100 Settings je Seite, nach Name mit Cursor, und lesen nur die Werte der Settings auf der Seite. Die Shell fragt alle Seiten nacheinander: Die Settings stammen aus den Definitionen der aktiven Plugins, ihre Zahl wächst mit den Plugins, nicht mit den Daten. Erwogen wurde, in der Shell Seite für Seite nachzuladen; dann müsste der Dialog nach jeder Änderung alle bisher geladenen Seiten neu fragen.
- Werte von Settings eines Plugins, das nicht mehr aktiv ist, bleiben gespeichert; keine Operation erreicht sie, bis es wieder aktiv ist.
- Der Audit-Eintrag einer Änderung nennt Operation, Akteur, bei einem Wert des Workspace den Workspace und in der Spalte `setting` das Setting, aber nicht den Wert. Erwogen wurde, auch den Wert festzuhalten; ein Wert der Ebene Nutzer kann etwas Persönliches über den Akteur sagen und bliebe im Audit, auch wenn er gelöscht ist, und er belegt bis zu 64 KiB je Eintrag.
- Die Ebene Nutzer kennt nur ein Löschen durch den Akteur selbst und die Löschung des Nutzers; ein Instanz-Admin setzt keine Werte für einen anderen Akteur.
