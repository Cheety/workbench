# Der Audit-Eintrag eines angelegten API-Tokens nennt dessen Scope und Ablauf

Der Eintrag von `core.createApiToken` und `core.createServiceAccountApiToken` nannte nur die ID des angelegten Tokens (ADR-0023). Was es darf und wie lange, stand allein in `core.api_tokens`, und der Löschjob entfernt ein Token 30 Tage nach Ablauf oder Widerruf. Danach zeigte das Audit, dass ein Token angelegt wurde, aber nicht mehr, ob es unbeschränkt war; für ein Token, das der Instanz-Admin einem Service-Account gibt (ADR-0028), ist gerade das der Nachweis.

Der Eintrag nennt deshalb in `subjectApiTokenLimits` den Ablauf (`expiresAt`) und den Token-Scope (`operations`, `workspaces`, `null` für „keine Einschränkung“) des angelegten Tokens, so wie die Antwort der Operation sie nannte. `core.audit_entries` bekommt dafür mit Migration 0040 die Spalten `subject_api_token_expires_at`, `subject_api_token_operations` und `subject_api_token_workspaces`, die leer sein dürfen. Weil ein leerer Scope „keine Einschränkung“ heißt, trägt der Ablauf die Unterscheidung: Nur ein Eintrag mit Ablauf nennt einen Scope, und eine `CHECK`-Bedingung verlangt, dass ein Eintrag ohne Ablauf keinen Scope und einer mit Ablauf ein Token nennt. Die Ausgabe nennt `subjectApiTokenLimits` nur in diesen Einträgen, wie `rights` nur in denen von `core.defineRole` (ADR-0022).

ADR-0014 schließt die Eingabe einer Mutation aus dem Audit aus, weil sie Secrets enthalten kann. Scope und Ablauf sind keine: Es sind Namen von Operationen, IDs von Workspaces und ein Zeitpunkt, dieselben Werte, die `core.listApiTokens` nennt. Der Klartext und der Hash des Tokens bleiben draußen. Die Ausnahme steht wie Mitglied, Rolle und Rechte (ADR-0022) in eigenen Spalten, nicht als freie Kopie der Eingabe.

Erwogen wurden:

- nichts zu ändern und auf `core.listApiTokens` zu verweisen, wie ADR-0023 es tat. Das trägt nur 30 Tage über Ablauf oder Widerruf hinaus, und wer das Audit liest, braucht eine zweite Abfrage je Eintrag, für das Token eines fremden Service-Accounts mit `core.listServiceAccountApiTokens`.
- den Löschjob Tokens behalten zu lassen, auf die ein Audit-Eintrag verweist. ADR-0023 verwarf das: Jedes Token, das je angelegt wurde, hat einen solchen Eintrag und bliebe für immer.
- eine Spalte `details` vom Typ `jsonb` für beliebige Angaben einer Mutation. Sie nähme auch auf, was ADR-0014 ausschließt, ohne dass eine Bedingung der Datenbank oder das Ausgabe-Schema es bemerkte; drei benannte Spalten nehmen nur auf, was hier entschieden ist.
- Scope und Ablauf auch im Eintrag eines Widerrufs zu nennen. Der Widerruf ändert sie nicht, und der Eintrag des Anlegens nennt sie unter derselben `subjectApiTokenId`.

## Consequences

- ADR-0023 hielt fest, ein Audit-Eintrag nenne den Scope eines gelöschten Tokens nicht mehr. Für Tokens, die nach Migration 0040 angelegt werden, nennt ihn der Eintrag des Anlegens weiter; ältere Einträge haben kein `subjectApiTokenLimits`.
- Ein Owner sieht in `core.listAuditEntries` keine Einträge von Tokens, weil sie keinen Workspace nennen; die IDs der Workspaces im Scope eines Tokens sieht nur der Instanz-Admin in `core.listInstanceAuditEntries`.
- Die drei Spalten sind in fast allen Einträgen leer; Postgres speichert leere Spalten in der Null-Bitmap der Zeile.
