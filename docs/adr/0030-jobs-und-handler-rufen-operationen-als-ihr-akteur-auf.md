# Jobs und Event-Handler ändern Workspaces über Operationen, als auslösender Akteur oder Plugin-Service-Account

Story 21 verlangt, dass Cron-Jobs und Event-Handler nicht unbegrenzt handeln, sondern unter einem Plugin-Service-Account, dem der Instanz-Admin pro Workspace Rollen gibt; Story 38, dass ein Job aus einer Operation im Namen des auslösenden Akteurs läuft und dessen Rechte zur Ausführung neu geprüft werden (#23). Bisher hatte ein Job keinen Akteur und ein Handler nur `ctx.sql` im eigenen Schema (ADR-0015, ADR-0016); eine Rolle hätte nichts begrenzt, weil nichts sie fragte.

## Wo das Recht geprüft wird

Jobs und Handler erhalten `ctx.invoke(operation, { workspace, input })` und ändern einen Workspace über Operationen, durch dieselbe Pipeline wie jeder Aufruf über HTTP, MCP oder CLI. Mitgliedschaft, Recht und Audit stehen so an einer Stelle (ADR-0021), und der Audit-Eintrag nennt den Akteur, unter dem der Job oder Handler lief. Erwogen wurde, die Rolle vor `run` einmal für den ganzen Job zu prüfen und ihn danach frei in sein Schema schreiben zu lassen. Ein Cron-Job hat aber keinen Workspace, sondern läuft über alle, und ein Handler bräuchte ein Recht, das keine Operation nennt; außerdem gäbe es für das, was er schreibt, keinen Audit-Eintrag. Was ein Job oder Handler weiter direkt über `ctx.sql` in sein eigenes Schema schreibt, verantwortet sein Plugin, wie das, was `execute` nach der Prüfung schreibt; Plugins sind vertrauenswürdig (Spec #1).

## Der Akteur

- Ein Job, den eine Operation eingereiht hat, läuft im Namen des Akteurs, der sie aufrief. `core.jobs` nennt ihn in `actor_kind` und `actor_id`, dazu die Operation in `operation` (Migration 0044, mit einer `CHECK`-Bedingung, dass die drei Spalten zusammen gesetzt oder leer sind und ein Cron-Job keine hat).
- Ein Cron-Job und ein Event-Handler laufen unter dem Plugin-Service-Account ihres Plugins. Ebenso ein Job, der vor Migration 0044 eingereiht wurde: Er nennt keinen Akteur, und „ohne auslösenden Akteur“ ist genau der Fall, für den das Glossar den Plugin-Service-Account vorsieht.

Der Aufruf aus einem Job trägt kein API-Token, auch wenn die auslösende Operation mit einem aufgerufen wurde. Erwogen wurde, die ID des Tokens am Job zu speichern und dessen Scope und Gültigkeit vor jedem Versuch neu zu lesen. Ein Job wird bis zu 25-mal über Stunden wiederholt; ein Token, das inzwischen abläuft oder rotiert wird, beendete dann Arbeit, die sein Akteur weiter tun darf. Der Token-Scope begrenzt, welche Operationen ein Token aufruft, nicht, was das Plugin in ihrer Folge tut, so wie `execute` auch nicht nach dem Scope fragt. Das Audit nennt den Akteur mit `apiTokenId` `null`.

## Neu geprüft vor jedem Versuch

Vor jedem Versuch eines Jobs mit auslösendem Akteur prüft der Core in der Transaktion des Versuchs, ob der Akteur Mitgliedschaft und Recht der auslösenden Operation im Workspace des Jobs noch hat, mit derselben Prüfung wie die Pipeline und wie bei einer Mutation mit `FOR SHARE` auf Mitgliedschaft und Rolle. Ein Entzug während des Versuchs wartet so auf dessen Ende. Ein deaktivierter Service-Account zählt als Akteur ohne Recht; die Zeile liest der Core ebenfalls mit `FOR SHARE`, wie es ADR-0028 für alles verlangt, was einem Service-Account etwas Neues gibt. Fehlt das Recht, läuft `run` nicht, und der Job landet mit `access_denied` und dem Grund in `code` ohne Wiederholung im Dead-Letter: Ein Rechtefehler wird nicht wiederholt. Erwogen wurde, nur die Aufrufe von `ctx.invoke()` prüfen zu lassen; dann liefe ein Job, der nur in sein eigenes Schema schreibt, nach dem Entzug weiter, obwohl Story 38 verlangt, dass die Rechte zur Ausführung neu geprüft werden.

Diese Prüfung hinterlässt keinen Audit-Eintrag. Ein Eintrag `denied` nennte die auslösende Operation, als hätte der Akteur sie in diesem Moment aufgerufen; den Nachweis tragen `failure_reason` in `core.jobs` und der Log-Eintrag `job dead-lettered`. Die Aufrufe aus dem Job prüft die Pipeline danach ein zweites Mal, jeden mit seinem eigenen Recht.

Cron-Jobs und Handler prüft der Core nicht vorab; sie haben keine auslösende Operation. Scheitert ein Aufruf mit `ctx.invoke()`, wirft es `InvokedOperationFailedError`, und wirft der Job oder Handler weiter, wird der Versuch wie jeder gescheiterte wiederholt. Das weicht von der Regel ab, Rechtefehler nicht zu wiederholen: Hier vergibt der Instanz-Admin die fehlende Rolle typischerweise, nachdem er die Verweigerung im Audit sah, und die Wiederholung gelingt dann ohne Zutun. Ein Cron-Job, der viele Workspaces bedient, fängt den Fehler und macht mit dem nächsten weiter.

## Im Savepoint des Versuchs

Eine Operation aus `ctx.invoke()` läuft in einem Savepoint der Transaktion des Jobs oder der Zustellung, nicht in einer eigenen. Was sie schreibt, wird nur zusammen mit dem erledigten Job oder der gelungenen Zustellung festgeschrieben, also genau einmal (ADR-0016), ohne Idempotency-Key. Erwogen wurde eine eigene Transaktion je Aufruf, wie über HTTP. Sie brauchte eine zweite Verbindung, solange die des Versuchs offen ist, und wartete auf Sperren, die der Versuch selbst hält, ohne dass Postgres die Verklemmung erkennt; eine Wiederholung des Jobs riefe die Operation erneut auf. Nach dem Savepoint setzt die Pipeline den `search_path` des aufrufenden Plugins zurück, weil ein `SET LOCAL` im freigegebenen Savepoint bis zum Ende der Transaktion gälte.

Eine Verweigerung schreibt die Pipeline sonst in einer eigenen Transaktion. Im Savepoint merkt sie sie sich und schreibt sie erst nach dem Ende des Versuchs, unabhängig davon, ob er gelang. Erwogen wurde, sie in der Transaktion des Versuchs zu schreiben; ein Job, der an der Verweigerung scheitert, rollte dann gerade ihren Nachweis zurück. Eine eigene Transaktion während des Versuchs bräuchte wieder eine zweite Verbindung. Scheitert das Schreiben nach dem Versuch, loggt der Core das (`denials not audited`) und meldet den Versuch trotzdem; sonst ginge mit dem Nachweis der Verweigerung auch der Log-Eintrag des gescheiterten Versuchs verloren.

Eine Query läuft im Savepoint nicht in einer nur lesenden Transaktion; Postgres kennt das nicht für einen Savepoint. Sie publiziert und reiht weiterhin nicht ein. Die Pipeline weckt Zustellung und Job-Queue nach einer Mutation aus einem Job schon vor dem Festschreiben des Versuchs; findet der Durchgang dann nichts, folgt der nächste nach höchstens einer Sekunde.

## Der Plugin-Service-Account

Er ist eine Zeile in `core.service_accounts` mit dem Namen des Plugins in der neuen Spalte `plugin` (Migration 0043, `UNIQUE`). Der Start legt ihn nach dem Aktivieren der Plugins für jedes aktive Plugin an, das noch keinen hat (`INSERT … ON CONFLICT (plugin) DO NOTHING`), bevor die Instanz die Jobs und Handler der Plugins kennt und bevor sie „bereit“ meldet; so kann der Instanz-Admin ihm eine Rolle geben, bevor der erste Cron-Job läuft. Schlägt das fehl, startet die Instanz nicht (`plugin_service_accounts_not_provided`). Erwogen wurde, ihn beim ersten Aufruf von `ctx.invoke()` anzulegen; dann gäbe es ihn nicht, solange der Instanz-Admin ihm eine Rolle geben will. Erwogen wurde auch, seine ID aus dem Namen des Plugins abzuleiten, ohne Zeile; dann nennte `core.listServiceAccounts` ihn nicht, und `core.grantMembership` lehnte ihn als unbekannt ab (ADR-0028).

Der Instanz-Admin verwaltet ihn wie jeden Service-Account über `core.grantMembership`, `core.revokeMembership` und `core.renameServiceAccount`; `core.listServiceAccounts` nennt `plugin`. Ein API-Token und eine Deaktivierung lehnt der Core mit `core.plugin_service_account` ab. Ein Token ließe einen Aufrufer als Plugin handeln, und eine Deaktivierung wirkte nicht, weil der Plugin-Service-Account nie über ein Token handelt, dessen Prüfung sie bemerkte. Wer ein Plugin nicht mehr handeln lassen will, entzieht ihm die Mitgliedschaften oder deaktiviert das Plugin in der Instanz-Config.

## Consequences

- Ein Plugin, das nicht mehr aktiv ist, behält seinen Plugin-Service-Account samt Mitgliedschaften; wird es wieder aktiv, handelt es mit ihnen weiter.
- Ein Nutzer lässt sich noch nicht deaktivieren (#24). Kommt das, prüft die Vorabprüfung eines Jobs es wie bei einem Service-Account.
- Die Vorabprüfung hält die Mitgliedschaft des auslösenden Akteurs für die Dauer des Versuchs mit `FOR SHARE`; ein Entzug wartet bis zu `PLUGIN_HOOK_TIMEOUT_MS`.
- Nach Ablauf der Frist eines Versuchs lehnt `ctx.invoke()` neue Aufrufe ab wie `ctx.sql`. Anweisungen einer Operation, die schon läuft, bricht der Core nicht über `pg_cancel_backend` ab; das `statement_timeout` des Versuchs (ADR-0016) begrenzt sie.
- Ein Handler, dessen Plugin-Service-Account keine Rolle hat, scheitert bei jedem Versuch und landet nach 25 Versuchen im Dead-Letter, mit einem Eintrag `denied` je Minute im Audit.
