# Nutzer werden deaktiviert und erst danach mit einem Pseudonym im Audit gelöscht

Story 18 verlangt, dass der Instanz-Admin einen Nutzer deaktiviert, damit Austritte sicher sind; Story 19, dass er ihn endgültig löscht, wobei er im Audit pseudonymisiert wird und seine Inhalte bleiben, damit eine Löschung nach DSGVO möglich ist (#24). Spec #1 sieht dafür das Event `UserDeactivated` vor. Für Service-Accounts verwirft ADR-0028 die Löschung, weil ein Service-Account kein Mensch ist; für Nutzer gilt das nicht.

## Deaktivieren über die Zeile des Nutzers

`core.deactivateUser` setzt `core.users.deactivated_at` (Migration 0046, mit einer `CHECK`-Bedingung, dass der Zeitpunkt nicht vor der Anlage liegt). Die Prüfung jeder Session liest die Spalte in derselben Abfrage, die den Nutzer der Session liest, und lehnt die Session ab (`deactivated_user` im Log, 401). Die Anmeldung mit lokalem Passwort und die über den OIDC-Provider lehnen einen deaktivierten Nutzer ab und auditieren `login_failed` mit `deactivated_user` (Migration 0047). Die Anmeldung mit Passwort prüft das Passwort vorher und antwortet wie auf ein falsches, damit sie niemandem ohne Passwort verrät, dass der Nutzer deaktiviert ist; die über den OIDC-Provider antwortet mit 403 `user_deactivated`, weil sich ihr Aufrufer beim Provider schon als dieser Mensch ausgewiesen hat. Ein Job, den der Nutzer ausgelöst hat, scheitert vor seinem nächsten Versuch mit `access_denied` und `deactivated_user`, wie ADR-0030 es für einen deaktivierten Service-Account vorsieht (Migration 0048).

Erwogen wurde, die Sessions des Nutzers in der Transaktion zu löschen, wie die Deaktivierung eines Service-Accounts seine Tokens widerruft. Eine Anmeldung, die den Nutzer vor dem Festschreiben las, öffnete ihre Session aber danach und überdauerte die Deaktivierung; die Prüfung der Spalte bräuchte es also ohnehin, und eine Liste, die Sessions als gültig zeigte, gibt es nicht. Die Sessions bleiben, bis der Löschjob sie nach ihrem Ablauf entfernt. API-Tokens hat ein Nutzer nicht (ADR-0028), deshalb gibt es keine zu widerrufen.

Wie bei Service-Accounts lehnt die Operation einen Nutzer ab, der Instanz-Admin ist (`core.instance_admin_user`, im Audit `denied` mit dem Nutzer in `member`): Ein deaktivierter Nutzer, den `INSTANCE_ADMIN_USERS` weiter nennt, wäre ein Widerspruch zwischen zwei Quellen, und ein Token, das auf diese Operation beschränkt ist, sperrte sonst jeden Instanz-Admin aus. Eine Reaktivierung gibt es nicht; sie ließe sich additiv ergänzen, weil die Deaktivierung nur eine Spalte setzt.

## `core.UserDeactivated` je Workspace

Der Core publiziert das Event in der Transaktion der Deaktivierung über die Outbox (ADR-0015), einmal in jedem Workspace, in dem der Nutzer Mitglied ist, mit der ID des Nutzers als Payload. Eine zweite Deaktivierung publiziert nichts. Die Definition liegt in `@workbench/sdk`, weil ein Plugin nur Contracts importiert und der Core keinen hat; der Kernel registriert sie mit den Events der aktiven Plugins.

Erwogen wurde ein Event ohne Workspace. Jedes Event trägt aber einen Workspace (Spec #1, Glossar), `core.events.workspace_id` ist `NOT NULL`, und `PublishedEvent.workspace` ist für jeden Handler ein String; ein Event ohne Workspace änderte den Typ für jeden Handler und wäre keine additive Änderung des SDK. Je Workspace erhält ein Plugin das Event dort, wo es die Daten des Nutzers hält und mit `ctx.invoke()` handeln kann. Der Preis: Ein Nutzer ohne Mitgliedschaft löst kein Event aus, auch wenn er in einem Workspace, dessen Mitgliedschaft ihm schon entzogen wurde, noch Inhalte hat. Erwogen wurde auch, das Event in jedem Workspace der Instanz zu publizieren; dann wüchse jede Deaktivierung mit der Zahl der Workspaces, und fast jede Zustellung fände nichts.

## Löschen erst nach der Deaktivierung

`core.deleteUser` lehnt einen Nutzer ab, der nicht deaktiviert ist (`core.user_not_deactivated`). So hat jedes Plugin `core.UserDeactivated` erhalten, bevor der Nutzer verschwindet, und die Löschung braucht kein eigenes Event. Erwogen wurde, dass die Löschung einen aktiven Nutzer zugleich deaktiviert; dann müsste sie das Event selbst publizieren, und ein Plugin, dem es zugestellt wird, fände den Nutzer schon nicht mehr.

Die Löschung ersetzt in derselben Transaktion in jedem Audit-Eintrag, der den Nutzer als `actor` oder `member` nennt, seine ID durch ein Pseudonym, eine neue UUID je Löschung; Art `user` und alle übrigen Felder bleiben. Das Audit enthält vom Nutzer sonst nur seine ID; Name und Passwort-Hash stehen nur in `core.users`. Seine Einträge bleiben untereinander verbunden, sodass das Audit weiter zeigt, was derselbe Mensch getan hat und wer ihn verwaltet hat, aber keine Tabelle führt vom Pseudonym zurück. Der Eintrag der Löschung selbst nennt das Pseudonym in `member`. Danach löscht sie seine Zeile, Sessions, Mitgliedschaften und Idempotency-Keys; OIDC-Identitäten und Zähler gescheiterter Anmeldungen folgen per Kaskade, eingelöste Einladungen verlieren den Verweis (Migrationen 0024, 0027, 0032).

Erwogen wurde, die ID zu behalten und nur die Zeile in `core.users` zu löschen. Die ID ist aber genau das, was der Instanz-Admin, die Plugins und Kopien außerhalb der Instanz (Backups, Exporte des Audits) mit dem Menschen verbinden. Erwogen wurde auch, die Einträge des Nutzers zu löschen; dann fehlte der Nachweis, den das Audit führen soll. Ein festes Pseudonym für alle gelöschten Nutzer trennte die Einträge eines Menschen von denen eines anderen nicht mehr.

Die Inhalte des Nutzers bleiben, wie Story 19 verlangt: Der Core liest und schreibt keine Schemas der Plugins (ADR-0003), und was ein Plugin als Besitzer oder Autor speichert, nennt weiter die bisherige ID, die nach der Löschung kein Login und kein Audit-Eintrag mehr erreicht. Ob ein Plugin darüber hinaus Daten des Nutzers entfernt, entscheidet es mit `core.UserDeactivated`.

## Consequences

- Kopien mit eigener Frist pseudonymisiert die Löschung nicht: die Payload von `core.UserDeactivated` in `core.events` (bis der Core das Event nach seiner Aufbewahrungsfrist löscht, ADR-0015), einen Job, den der Nutzer ausgelöst hat (bis der Löschjob ihn entfernt, ADR-0016), und die Eingabe von `core.deleteUser` unter einem Idempotency-Key des Instanz-Admins (24 Stunden, ADR-0017).
- Die Löschung liest `core.audit_entries` ohne Index auf `actor_id` und `member_id`; mit großem Audit dauert sie entsprechend und hält dabei ihre Sperren.
- `core.deactivateUser` und `core.deleteUser` stehen nur dem Instanz-Admin zu, über das Recht `core.user.manage`, das sich keiner Rolle geben lässt.
