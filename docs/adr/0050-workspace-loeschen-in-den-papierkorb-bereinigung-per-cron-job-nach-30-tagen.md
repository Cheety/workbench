# Ein gelöschter Workspace liegt 30 Tage im Papierkorb, danach bereinigt ihn ein Cron-Job des Cores

Story 49 verlangt (#42), dass der Instanz-Admin einen Workspace löscht, dieser sofort für alle unsichtbar und innerhalb einer Frist wiederherstellbar ist, und dass nach Ablauf `WorkspaceDeleted` genau einmal publiziert wird, damit jedes Plugin seine Daten des Workspace per Event entfernt. Ein Workspace gehört dem Core (ADR-0002); `core.idempotency_keys`, `core.audit_entries`, `core.events` und acht weitere Tabellen verweisen per Fremdschlüssel ohne `ON DELETE` auf `core.workspaces`.

## Papierkorb als Spalte, Sichtbarkeit an einer Stelle

`core.deleteWorkspace` setzt `core.workspaces.deleted_at` (Migration 0062), `core.restoreWorkspace` setzt die Spalte zurück; beide stehen nur dem Instanz-Admin zu (`core.workspace.delete`, `core.workspace.restore`, keiner Rolle zuzuordnen) und hinterlassen wie jede Mutation einen Audit-Eintrag mit dem Workspace. Die Prüfung der Mitgliedschaft in `findMembership` liest die Spalte mit: Für eine Operation auf einem gelöschten Workspace antwortet die Pipeline jedem Akteur, auch dem Instanz-Admin, Jobs und Event-Handlern, `workspace_not_found`, wie für einen, den es nicht gibt. Für eine Mutation sperrt sie die Zeile des Workspace mit `FOR SHARE` bis zum Ende der Transaktion: Ein gleichzeitiges `core.deleteWorkspace` wartet, bis die Mutation festgeschrieben ist, und eine Mutation, die auf ein Löschen gewartet hat, sieht den Workspace danach im Papierkorb. So landet kein Schreiben nach dem Löschen; Abfragen sperren nicht. `core.listWorkspaces` nennt ihn nicht, `core.createInvitation` lehnt ihn ab. Alles, was dem Workspace zugeordnet ist, bleibt bis zur Bereinigung unverändert stehen; eine Wiederherstellung ist deshalb nur das Zurücksetzen der Spalte, mit allen Mitgliedschaften, Objekten und Daten der Plugins.

Erwogen wurden:

- den Workspace sofort zu entfernen und ihn für die Frist in eine Archivtabelle zu kopieren. Dann müssten auch die Plugins ihre Daten archivieren und zurückspielen, wofür es weder Event noch Contract gibt.
- `deleted_at` in jeder Abfrage eines Workspace einzeln zu prüfen. Die Pipeline prüft jede Operation auf einem Workspace über `findMembership`; dort genügt eine Stelle.

## Frist: fest 30 Tage

Die Papierkorb-Frist ist fest 30 Tage ab dem Löschen und rechnet mit der Uhr der Instanz, wie die anderen Fristen des Cores (Dead-Letter, Zustellfrist, Aufbewahrung von Tokens und Einladungen). Die Antwort von `core.deleteWorkspace` nennt `restorableUntil`. Die Jobs eines gelöschten Workspace und die Zustellungen seiner Events ruhen: Die Anweisungen, die den nächsten fälligen Job und die nächste fällige Zustellung wählen, überspringen jeden, dessen Workspace mit gesetztem `deleted_at` in `core.workspaces` steht. Der Core versucht sie nicht und zählt keinen Versuch; nach einer Wiederherstellung sind sie sofort fällig, nach der Bereinigung sind die Jobs fort, und die Zustellungen laufen weiter, weil die Zeile des Workspace dann fehlt; so erreicht `WorkspaceDeleted` seine Abonnenten. Die Zustellfrist eines Events von 30 Tagen ab seinem Zeitpunkt läuft im Papierkorb weiter (ADR-0015): Ein Event, das kurz vor dem Löschen publiziert wurde und dessen Workspace erst am Ende der Papierkorb-Frist wiederhergestellt wird, landet mit `delivery_expired` im Dead-Letter.

Erwogen wurden:

- die Versuche weiterlaufen zu lassen und `workspace_not_found` wie einen vorübergehenden Fehler zu wiederholen. Ein Handler, der nur in sein Schema schreibt, oder ein Job eines Plugin-Service-Accounts, der keine Operation aufruft, liefe im Papierkorb durch; die Zahl der Versuche (25 für eine Zustellung, im Abstand von höchstens 300 s) wäre zudem nach etwa einer Stunde verbraucht.
- Jobs und Zustellungen beim Löschen zurückzustellen und bei der Wiederherstellung wieder fällig zu machen. Dann schrieben Löschen und Wiederherstellen in Tabellen, die der Core laufend abarbeitet, und eine Wiederherstellung wäre mehr als das Zurücksetzen der Spalte.

Die beiden Anweisungen wählen weiter über ihre Indizes in der Reihenfolge der Fälligkeit (`jobs_pending_idx`) und der Sequenz je Abonnent (`event_deliveries_open_idx`) und prüfen je Kandidat den Workspace über den Primärschlüssel von `core.workspaces`. Fällige Jobs und Zustellungen im Papierkorb überspringen sie bei jedem Durchgang erneut; das kostet je übersprungener Zeile einen Zugriff auf den Index, solange der Workspace im Papierkorb liegt.

Erwogen wurden:

- eine Frist aus der Instanz-Config (`WORKSPACE_TRASH_DAYS`). Ohne einen Betreiber, der danach fragt, wäre das eine Option „für später“; sie lässt sich additiv ergänzen.
- 7 Tage. Ein Versehen, das über einen Urlaub hinaus unbemerkt bleibt, wäre dann nicht mehr umkehrbar.

## Bereinigung per Cron-Job, Event in derselben Transaktion

Der Cron-Job des Cores `core.purgeElapsedWorkspaces` läuft alle fünf Minuten. Er sperrt je Workspace, dessen Frist abgelaufen ist, die Zeile mit `FOR UPDATE SKIP LOCKED`, entfernt aus den Tabellen des Cores Links, Objekte, Mitgliedschaften, Einladungen, Layouts, Workspace-Layouts, Werte der Settings auf der Ebene Workspace, Secrets des Workspace, Idempotency-Keys und Jobs, schreibt einen Audit-Eintrag mit dem Workspace und `core.WorkspaceDeleted` in die Outbox und löscht die Zeile, alles in der Transaktion des Versuchs, je Workspace in einem eigenen Savepoint. Scheitert die Bereinigung eines Workspace, rollt der Job nur bis zu dessen Savepoint zurück, meldet `workspace not purged` im Log, überspringt ihn für den Rest des Laufs und bereinigt die übrigen; der nächste Lauf versucht ihn erneut. Ist die Frist des Versuchs abgelaufen, scheitert auch das Zurückrollen und mit ihm der Versuch. Weil der Core keinen Service-Account hat, nennt der Audit-Eintrag als Akteur `{"kind":"service_account","id":"core"}`, eine ID, die kein Service-Account haben kann (ihre IDs sind UUIDs); so bleibt das Schema des Audits (Akteur und Operation bei jedem Eintrag `succeeded`) unverändert. Erwogen wurde, einen Akteur `null` zu erlauben; das hätte die Ausgabe von `core.listInstanceAuditEntries` für bestehende Clients geändert. Weil das Event und das Entfernen der Zeile gemeinsam festschreiben oder gemeinsam zurückrollen, publiziert er es genau einmal, auch wenn der Job für mehrere Fälligkeiten läuft, zwei Prozesse ihn ausführen oder ein Versuch scheitert und wiederholt wird. `core.restoreWorkspace` setzt `deleted_at` nur zurück, solange die Frist läuft (`UPDATE … WHERE deleted_at > jetzt − 30 Tage`); eine Wiederherstellung und eine Bereinigung schließen sich über die Zeilensperre aus.

Je Lauf entfernt er höchstens 10 000 Zeilen, über alle Tabellen des Cores zusammen, und bereinigt höchstens zehn Workspaces, damit ein Versuch innerhalb der Frist eines Jobs bleibt und keine Anweisung an die 60 s heranreicht. Jede Anweisung wählt die Zeilen über einen Index auf `workspace_id` und entfernt höchstens so viele, wie vom Lauf übrig sind. Hat ein Workspace mehr Zeilen, bleiben die übrigen für den nächsten Lauf, und erst der Lauf, der seine letzte Zeile entfernt, publiziert das Event; bis dahin ist der Workspace schon unsichtbar und nicht mehr wiederherstellbar.

Die Definition von `core.WorkspaceDeleted` liegt in `@workbench/sdk`, wie die von `core.UserDeactivated` (ADR-0031), Payload `workspace`. Ein Plugin entfernt seine Daten im Event-Handler direkt in seinem Schema, nicht über eine Operation: Der Workspace und damit jede Mitgliedschaft des Plugin-Service-Accounts sind zu diesem Zeitpunkt fort. Das Referenz-Plugin löscht seine Notizen mit `DELETE … WHERE workspace_id = …`; eine wiederholte Zustellung findet nichts mehr und bleibt wirkungslos.

Erwogen wurden:

- je Workspace einen eigenen Job einzureihen, damit jeder eigene Versuche und einen eigenen Dead-Letter hat. Ein eingereihter Job gehört zu einem Workspace (`core.jobs.workspace_id` verweist auf `core.workspaces`); die Bereinigung entfernte mit den Jobs des Workspace auch sich selbst, und das Entfernen der Zeile scheiterte am Verweis ihres eigenen Jobs.
- je Lauf nur einen Workspace zu bereinigen. Ein Workspace, der immer scheitert, stünde als ältester bei jedem Lauf vorn und hielte alle anderen auf.
- das Event zuerst zu publizieren und die Zeilen des Cores erst zu entfernen, wenn jede Zustellung gelungen ist. Dann hinge die Bereinigung an Plugins, die vielleicht nie wieder aktiv werden, bis zu ihrer Zustellfrist.
- die Bereinigung als Operation des Cores, die der Cron-Job über `ctx.invoke()` aufruft. Sie stünde dann in HTTP-API, MCP und CLI, ohne dass ein Akteur sie aufrufen soll, und der Core hat keinen Plugin-Service-Account.

Damit der Cron-Job das Event schreiben kann, nimmt `recordEventInWorkspaces` die schmale Schnittstelle `Sql` aus `@workbench/sdk` statt einer Verbindung von Bun und übergibt seine Listen als JSON; die Cron-Jobs des Cores entstehen deshalb mit der Registry der Events (`coreJobs(events)`).

## Fremdschlüssel auf `core.workspaces`

- `core.audit_entries`: Verweis gelöst (Migration 0063), die Einträge bleiben mit der ID des bereinigten Workspace stehen. Das Audit soll nachweisen, wer was getan hat, auch das Löschen selbst; die ID eines Workspace ist kein personenbezogenes Datum, sein Name steht nur in `core.workspaces`. Wie bei entfernten API-Tokens (Migration 0021) nennt ein Eintrag danach eine ID, die es nicht mehr gibt. Erwogen wurde, die Einträge zu löschen; dann fehlte der Nachweis des Löschens. Eine Kaskade hätte dieselbe Folge.
- `core.events`: Verweis gelöst (Migration 0063). `core.WorkspaceDeleted` muss die Zeile seines Workspace überdauern, bis jede Zustellung gelungen oder im Dead-Letter ist; ältere Events des Workspace bleiben ebenso stehen und gehen nach ihrer Aufbewahrungsfrist (ADR-0015). Weil jedes abonnierende Plugin die Events in der Reihenfolge ihrer Sequenz erhält, kommt `WorkspaceDeleted` nach ihnen.
- `core.idempotency_keys`: vorher entfernen. Ein Key auf einem bereinigten Workspace führt nie wieder zu einer Antwort, weil jede Operation dort `workspace_not_found` erhält; die Keys sind ohnehin nur 24 Stunden festgehalten.
- Mitgliedschaften, Einladungen, Layouts, Workspace-Layouts, Werte der Settings, Secrets, Objekte und Jobs: vorher entfernen, in der Transaktion der Bereinigung. Eine Kaskade hätte dasselbe Ergebnis, verlangte aber, jeden dieser Fremdschlüssel neu anzulegen, und ein künftiger Fremdschlüssel ohne Kaskade ließe die Bereinigung laut scheitern statt still Daten zu entfernen, die vielleicht bleiben sollen.

## Consequences

- Eine neue Tabelle des Cores mit einem Fremdschlüssel auf `core.workspaces` muss in der Bereinigung entfernt werden; sonst scheitert die Bereinigung jedes Workspace mit Zeilen darin, das Log meldet bei jedem Lauf `workspace not purged`, und diese Workspaces bleiben unsichtbar liegen. Die übrigen bereinigt der Job weiter.
- Es gibt keine Operation, die die Workspaces im Papierkorb listet; der Instanz-Admin findet ihre IDs über `core.listInstanceAuditEntries` (`core.deleteWorkspace`).
- Eine Einladung in einen gelöschten Workspace, die vor dem Löschen angelegt wurde, lässt sich nicht einlösen (`workspace_not_found` im Log); nach einer Wiederherstellung gilt sie wieder bis zu ihrem Ablauf. Das Einlösen sperrt die Zeile des Workspace mit `FOR SHARE`, sodass ein gleichzeitiges Löschen auf das Einlösen wartet.
- Die Bereinigung liest jede Tabelle nach `workspace_id`; wo kein Index mit dieser Spalte vorn bestand (`core.links`, `core.invitations`, `core.idempotency_keys`, `core.jobs`), legt Migration 0064 einen an. Eine neue Tabelle, die die Bereinigung leert, braucht ebenso einen.
- Daten eines Plugins, das beim Bereinigen nicht aktiv ist, entfernt es erst, wenn es innerhalb der Zustellfrist wieder aktiv wird; sonst landet die Zustellung im Dead-Letter, und die Daten bleiben in seinem Schema.
