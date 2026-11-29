# Der Instanz-Admin legt Service-Accounts und ihre ersten Tokens über Operationen an, das Token hängt nicht an seinem

Story 15 verlangt, dass der Instanz-Admin Service-Accounts für Agents anlegt, mit eigenen Mitgliedschaften und Tokens und ohne Login, damit kein Agent mit dem Token eines Menschen handelt (#22). Bisher entstand ein Service-Account nur über das Kommando `create-service-account`, das Zugriff auf die Datenbank braucht (ADR-0012), und ein Token nur für den Akteur, der `core.createApiToken` selbst aufruft (ADR-0023).

## Zwei Operationen statt einer

`core.createServiceAccount` legt den Service-Account an, `core.createServiceAccountApiToken` ein Token für ihn; die Mitgliedschaft vergibt weiter `core.grantMembership` (ADR-0022). Beide laufen auf der Instanz und stehen nur dem Instanz-Admin zu, über das Recht `core.service-account.manage`, das sich keiner Rolle geben lässt.

Erwogen wurde eine Operation, die wie das Kommando Service-Account und Token zusammen anlegt. Dann bräuchte ein zweites Token, etwa nach Ablauf des ersten oder mit engerem Scope, doch wieder eine eigene Operation, oder der Agent müsste es sich selbst mit einem Token holen, das er nicht mehr hat. Außerdem enthielte die Antwort das Token im Klartext, die Anlage des Service-Accounts könnte also keinen Idempotency-Key beachten (ADR-0023), und eine wiederholte Anlage hinterließe einen zweiten Service-Account statt nur eines zweiten Tokens. Getrennt ist die Anlage idempotent, und nur das Anlegen des Tokens beachtet keinen Key.

Erwogen wurde auch, `core.createApiToken` um ein optionales Feld für einen fremden Akteur zu erweitern. Die Operation steht jedem Akteur zu und begrenzt das neue Token durch das aufrufende; mit dem Feld hinge an einer Eingabe, ob der Instanz-Admin verlangt ist und ob diese Grenzen gelten.

## Das Token gehört dem Service-Account, nicht dem Token des Instanz-Admins

Ein mit `core.createServiceAccountApiToken` angelegtes Token nennt in `created_by_api_token_id` nichts: Es stammt von keinem Token ab und überdauert Ablauf und Widerruf des aufrufenden. ADR-0023 bindet ein Token an das Token, mit dem es angelegt wurde, damit ein Token sich nicht selbst erweitert und seinen Widerruf nicht überdauert; beides betrifft Tokens desselben Akteurs. Hier legt ein Akteur ein Zugangsmittel eines anderen an: Hinge es am Token des Instanz-Admins, beendete dessen Ablauf oder Widerruf, etwa beim Wechsel des Admins, die Tokens aller Agents, die er eingerichtet hat, und ein Instanz-Admin, der als Nutzer mit Session handelt, hätte gar kein Token, an dem es hinge. Was der Instanz-Admin angelegt hat, zeigt das Audit.

Unabhängig vom Lebenslauf heißt nicht unabhängig vom Scope. Ein aufrufendes Token mit `operations` legt nur Tokens an, deren Operationen in seinen liegen und die nicht später ablaufen als es selbst (`core.token_scope_exceeded`), wie in `core.createApiToken` (ADR-0023). Sonst legte ein Token des Instanz-Admins, das etwa nur `core.createServiceAccountApiToken` und `core.grantMembership` aufrufen darf, einem Service-Account ein unbeschränktes Token mit der längsten Gültigkeit an und handelte über dessen Mitgliedschaften weiter, als sein Scope erlaubt und als es selbst gilt. Eine Session und ein Token ohne `operations` begrenzen nichts, auch nicht den Ablauf: Wer ohne Einschränkung als Instanz-Admin handelt, richtet Agents ein, deren Tokens sein eigenes überdauern sollen.

Erwogen wurde, den Ablauf wie in `core.createApiToken` an jedes aufrufende Token zu binden, auch an eines ohne Scope. Dann könnte ein Instanz-Admin, der Service-Account ist, keinem Agent ein Token geben, das länger gilt als sein eigenes, und der Wechsel des Admin-Tokens verlangte neue Tokens für alle Agents; genau das sollte die fehlende Abstammung vermeiden. Erwogen wurde auch, einem Token mit `operations` die Operation ganz zu verweigern; dann gäbe es kein Token, das nur Agents einrichten darf.

Damit die Operation die Grenzen von ADR-0023 auch für Instanz-Admins nicht umgeht, lehnt sie jeden Service-Account ab, der Instanz-Admin ist (`core.instance_admin_service_account`), auch den des Aufrufs: Sonst gäbe sich ein Instanz-Admin mit einem auf wenige Operationen beschränkten oder bald ablaufenden Token ein unbeschränktes. Ein Instanz-Admin erhält seine Tokens weiter über `create-service-account` und sein eigenes `core.createApiToken`. Ein Token mit `workspaces` ruft die Operation wie jede Operation auf der Instanz nicht auf.

Erwogen wurde, nur den Service-Account des Aufrufs abzulehnen. Dann legte ein beschränktes Token eines Instanz-Admins einem zweiten Service-Account, der Instanz-Admin ist, ein unbeschränktes an und mit diesem eines für den eigenen: derselbe Umweg über einen Zwischenschritt. Ein Service-Account, der kein Instanz-Admin ist, kann die Operation nicht aufrufen; ein Token für ihn führt deshalb nicht zum Aufrufer zurück.

Erwogen wurde, das aufrufende Token wie in `core.createApiToken` mit `FOR SHARE` zu halten. Dort schließt die Sperre aus, dass ein eben widerrufenes Token noch einen Nachfahren anlegt, der den Widerruf überlebt. Ohne Abstammung gibt es hier keinen Nachfahren, den der Widerruf erfassen sollte; ein Aufruf, der vor dem Widerruf angenommen war, läuft zu Ende wie jede andere Mutation des Instanz-Admins.

## Der Instanz-Admin sieht und widerruft die Tokens eines Service-Accounts

`core.listServiceAccountApiTokens` nennt die Tokens eines Service-Accounts, `core.revokeServiceAccountApiToken` widerruft eines samt allen, die mit ihm angelegt wurden, wie `core.revokeApiToken` (ADR-0023). Ohne sie musste der Instanz-Admin einem Service-Account ein neues Token anlegen, um mit diesem das verlorene zu widerrufen, und sah nie, welche Tokens ein Agent sich selbst angelegt hat.

Erwogen wurde, `core.listApiTokens` und `core.revokeApiToken` um ein optionales Feld für einen fremden Service-Account zu erweitern. Wie bei `core.createApiToken` hinge dann an einer Eingabe, ob der Instanz-Admin verlangt ist; eigene Operationen haben ein eigenes Recht und stehen in einem Token-Scope für sich.

Der Widerruf lehnt wie das Anlegen jeden Service-Account ab, der Instanz-Admin ist (`core.instance_admin_service_account`, im Audit `denied`). Ein Widerruf schränkt zwar nur ein, aber ein Token, das auf diese Operation beschränkt ist, sperrte sonst jeden Instanz-Admin aus, auch den, der es angelegt hat. Erwogen wurde, den Widerruf fremder Instanz-Admins zu erlauben, damit einer das verlorene Token eines anderen beendet. Das geht ohne die Operation: Der Betreiber nimmt den Service-Account aus `INSTANCE_ADMIN_SERVICE_ACCOUNTS` (ADR-0022), danach ist er ein Service-Account wie jeder andere. Die Liste nennt auch die Tokens eines Instanz-Admins; sie ändert nichts und nennt nur IDs, Scope und Fristen.

## Umbenennen und deaktivieren, nicht löschen

`core.renameServiceAccount` ändert den Namen, `core.deactivateServiceAccount` setzt `core.service_accounts.deactivated_at` (Migration 0039, mit einer `CHECK`-Bedingung, dass der Zeitpunkt nicht vor der Anlage liegt). Gelöscht wird ein Service-Account nicht: Audit-Einträge, Mitgliedschaften und Tokens verweisen auf ihn, und das Audit soll weiter zeigen, wer gehandelt hat.

Die Deaktivierung wirkt über die Zeile des Service-Accounts, nicht über seine Tokens: Die Prüfung eines Tokens liest `deactivated_at` seines Service-Accounts in derselben Abfrage und lehnt es ab (`deactivated_service_account` im Log, 401 wie jedes ungültige Token). Erwogen wurde, beim Deaktivieren alle Tokens zu widerrufen. Dann stünde derselbe Zustand an zwei Stellen, ein Token, das ein nebenläufiger Aufruf eben anlegt, entginge der Anweisung, und eine spätere Reaktivierung fände nur widerrufene Tokens vor. Wer einem deaktivierten Service-Account etwas Neues gäbe, liest seine Zeile mit `FOR SHARE` und scheitert mit `core.service_account_deactivated`: `core.createServiceAccountApiToken` und `core.createApiToken` für einen Aufruf, der vor der Deaktivierung angenommen war. Die Deaktivierung wartet so auf laufende Aufrufe dieser Art, statt dass sie nach ihr festschreiben; jeder andere angenommene Aufruf läuft zu Ende wie nach einem Widerruf (ADR-0023). Bestehende Mitgliedschaften bleiben stehen; ohne gültiges Token wirken sie nicht.

Eine Reaktivierung gibt es nicht. Erwogen wurde `core.reactivateServiceAccount`. Sie machte jedes noch nicht abgelaufene Token wieder gültig, auch eines, wegen dessen Verlust der Service-Account deaktiviert wurde, es sei denn, die Deaktivierung widerriefe zugleich alle Tokens; und sie bräuchte die Entscheidung, ob ein beschränktes Token sie aufrufen darf. Ohne sie ist die Deaktivierung für Aufrufer endgültig und ein neuer Service-Account der Ersatz; weil nur eine Spalte gesetzt wird, die leer sein darf, lässt sich eine Reaktivierung später additiv ergänzen.

`core.deactivateServiceAccount` lehnt einen Service-Account ab, der Instanz-Admin ist (`core.instance_admin_service_account`, im Audit `denied`), wie das Anlegen und der Widerruf eines Tokens: Ein Token, das auf die Operation beschränkt ist, sperrte sonst jeden Instanz-Admin aus, und ein deaktivierter Service-Account, den die Instanz-Config weiter als Instanz-Admin nennt, wäre ein Widerspruch zwischen zwei Quellen. Der Betreiber nimmt ihn zuerst aus `INSTANCE_ADMIN_SERVICE_ACCOUNTS` (ADR-0022). Umbenennen lässt sich auch ein Instanz-Admin; der Name beschreibt nur.

## Kein Login

Ein Service-Account bleibt eine Zeile in `core.service_accounts`, getrennt von `core.users`: Er hat kein Passwort, und Sessions, OIDC-Identitäten und Einladungen verweisen per Fremdschlüssel nur auf Nutzer (ADR-0025, ADR-0026, ADR-0027). Die Anmeldung sucht den Namen nur unter den Nutzern, deshalb scheitert sie für den Namen eines Service-Accounts wie für jeden unbekannten. Erwogen wurde eine gemeinsame Tabelle der Akteure mit einer Spalte für die Art; dann hinge „kein Login" an einer Prüfung in jeder Anmeldung statt an der Form der Daten.

Der Name eines Service-Accounts beschreibt ihn nur und ist nicht eindeutig; `core.service_accounts` hatte nie eine `UNIQUE`-Bedingung, und eine nachträgliche scheiterte an Instanzen, die schon zwei gleich benannte haben.

## Audit

Dass ein Service-Account und nicht ein Nutzer gehandelt hat, nennt jeder Audit-Eintrag seit ADR-0014 in `actor.kind`. Die Einträge von `core.createServiceAccount`, `core.renameServiceAccount`, `core.deactivateServiceAccount`, `core.createServiceAccountApiToken` und `core.revokeServiceAccountApiToken` nennen den Service-Account, den sie betreffen, in `member`, die beiden letzten dazu das angelegte oder widerrufene Token in `subjectApiTokenId`. `member` hieß bisher nur das Mitglied einer geänderten Mitgliedschaft (ADR-0022); hier steht dort der Akteur, den die Mutation betrifft, ohne Rolle.

Lehnt `core.createServiceAccountApiToken`, `core.revokeServiceAccountApiToken` oder `core.deactivateServiceAccount` einen Service-Account ab, der Instanz-Admin ist, hinterlässt der Aufruf einen Eintrag `denied` mit `reason` `instance_admin_service_account`: Das ist der Versuch, ein Token zu erweitern oder einen Instanz-Admin auszusperren, vor dem die Ablehnung schützt, und ein Instanz-Admin soll ihn im Audit sehen. Die Operation meldet ihn der Pipeline über `ctx.deny`, und die schreibt den Eintrag wie jede Verweigerung nach dem Zurückrollen in einer eigenen Transaktion, höchstens einen je Minute (ADR-0021). Der Aufrufer erhält weiter `core.instance_admin_service_account` (422); der Grund im Eintrag ist dieser Code ohne das Präfix des Cores, ein Wort in snake_case wie die übrigen Gründe. Wen der Aufruf treffen sollte, nennt der Eintrag nicht, weil ein Eintrag `denied` keinen Betroffenen trägt. Erwogen wurde, die Ablehnung wie die übrigen fachlichen Fehler nur zurückzurollen; dann bliebe gerade der Versuch ohne Nachweis, den ADR-0021 für verweigerte Zugriffe verlangt. Erwogen wurde auch, sie zu einer Verweigerung mit 403 und einem Code ohne Präfix zu machen; das änderte Code und Status für Aufrufer, ohne dass das Audit mehr zeigte.

Erwogen wurde eine eigene Spalte `subject_service_account_id`. Sie bräuchte eine Migration an `core.audit_entries` und ein weiteres Feld der Ausgabe für denselben Inhalt, den `member` schon tragen kann: Art und ID eines Akteurs.

## Consequences

- `create-service-account` bleibt, um den ersten Instanz-Admin anzulegen, bevor es einen gibt.
- Den Service-Account, dessen Token der Instanz-Admin widerrufen hat, nennt der Audit-Eintrag in `member`, das Token in `subjectApiTokenId`; widerruft der Service-Account selbst, ist er der `actor`, und `member` ist leer.
- Ein Service-Account lässt sich nicht löschen, und eine Deaktivierung nicht aufheben; `core.grantMembership` prüft weiter nicht, ob der Akteur existiert (ADR-0022).
- Die Prüfung jedes Tokens liest die Zeile seines Service-Accounts mit, über den Primärschlüssel.
- `core.listServiceAccountApiTokens` nennt die Tokens eines deaktivierten Service-Accounts ohne `revokedAt`; dass sie nicht mehr gelten, sagt `deactivatedAt` des Service-Accounts.
- Bis es Tokens für Nutzer gibt (ADR-0023), kann ein Instanz-Admin, der Nutzer ist, nur über seine Session handeln; Tokens für Agents legt er darüber an.
