# Einladung als Token mit SHA-256-Hash, Einlösung mit lokalem Passwort unter Zeilensperre

Story 9 verlangt, dass der Instanz-Admin Nutzer per Einladung hinzufügt: ein einmaliger, befristeter Link mit festgelegtem Workspace und festgelegter Rolle, ohne Mailversand im Core (#21). Eine benutzte, abgelaufene oder widerrufene Einladung wird abgelehnt, zwei gleichzeitige Einlösungen derselben Einladung erzeugen höchstens einen Nutzer, und nur der Instanz-Admin legt Einladungen an.

## Token statt fertigem Link

`core.createInvitation` antwortet mit einem Token aus `wbi_` und 32 Zufallsbytes (Base64url); `core.invitations` speichert davon nur den SHA-256-Hash, wie beim API-Token (ADR-0012) und beim Session-Token (ADR-0025): 256 Bit Zufall lassen sich nicht durchprobieren, und der Hash lässt sich per Index suchen. Das Token steht nur in dieser Antwort, deshalb beachtet die Operation wie `core.createApiToken` keinen Idempotency-Key.

Erwogen wurde, einen fertigen Link zu liefern. Die Instanz kennt ihre öffentliche URL nicht (nur `OIDC_REDIRECT_URL`, die optional ist), und eine Seite, die ein Link öffnen könnte, gibt es noch nicht; eine neue Umgebungsvariable nur für den Link wäre eine Konfiguration ohne Gegenstück. Den Link baut die Shell, sobald es sie gibt, aus dem Token; bis dahin übergibt der Instanz-Admin das Token selbst.

## Einlösung legt einen Nutzer mit lokalem Passwort an

`POST /api/session/invitation` nimmt Token, Namen und Passwort, legt den Nutzer mit dem Argon2id-Hash des Passworts an (ADR-0025), gibt ihm die Mitgliedschaft der Einladung und öffnet seine Session, in einer Transaktion und mit denselben Audit-Einträgen `user_created` und `logged_in` wie die erste OIDC-Anmeldung (ADR-0026). Die Einlösung ist keine Operation: Der Einlösende ist noch kein Akteur, und die Pipeline verlangt einen.

Erwogen wurden:

- die Einlösung über den OIDC-Provider, sodass die Einladung eine OIDC-Identität dem neuen Nutzer zuordnet. Sie setzte OIDC voraus, das optional ist; der lokale Login ist immer da. Sie bleibt eine Ergänzung.
- ein Nutzer ohne Passwort, den der Betreiber danach mit `create-user` nachzieht. Dann bräuchte die Einladung doch wieder einen zweiten Kanal.

## Höchstens ein Nutzer je Einladung

Die Einlösung liest die Einladung in ihrer Transaktion mit `SELECT … FOR UPDATE` und prüft erst danach, ob sie eingelöst, widerrufen oder abgelaufen ist. Eine zweite, gleichzeitige Einlösung wartet auf die Sperre und sieht danach die eingelöste Einladung; sie scheitert mit `invalid_invitation`. Das Markieren als eingelöst ist zusätzlich ein bedingtes `UPDATE … WHERE redeemed_at IS NULL AND revoked_at IS NULL`, das genau eine Zeile treffen muss, und `core.users.name` bleibt `UNIQUE`. Ein Widerruf (`UPDATE … WHERE redeemed_at IS NULL`) wartet auf dieselbe Zeilensperre, deshalb überholt er keine laufende Einlösung.

Erwogen wurde, nur das bedingte `UPDATE` zu nutzen. Es verhindert den zweiten Nutzer ebenso, aber die zweite Einlösung hätte ihren Nutzer schon angelegt und scheiterte mit einem internen Fehler statt mit `invalid_invitation`.

Vor der Transaktion prüft die Einlösung das Token ohne Sperre, damit ein ungültiges Token kein Argon2id-Hashing auslöst; das Passwort hasht sie außerhalb der Transaktion, damit die Sperre nicht für die Dauer des Hashings gehalten wird. Das Hashen teilt sich die Grenze gleichzeitiger Passwortprüfungen der Anmeldung (ADR-0025), denn ein Argon2id-Hash kostet so viel wie eine Prüfung; wer ein gültiges Token hat, kann die Einlösung mit besetzten Namen wiederholen und so sonst beliebig viele Hashes anstoßen. Dazu begrenzt ein Rate Limit die Einlösungen je Einladung auf fünf in 15 Minuten, wie die Anmeldungen je Name (ADR-0025). Fenster und Zähler stehen als Spalten in `core.invitations`, nicht in `core.login_throttles`: Dort ist der Schlüssel der Hash eines Namens, und ein Schlüssel für Einladungen bräuchte einen Präfix, den kein Name haben kann; als Spalten verschwinden sie mit der Einladung und brauchen keinen eigenen Löschjob.

## Gleiche Antwort für jede ungültige Einladung

Ein unbekanntes Token und eine eingelöste, widerrufene oder abgelaufene Einladung ergeben dieselbe Antwort 401 `invalid_invitation`. Das Log nennt den Fall (`unknown_invitation`, `invitation_redeemed`, `invitation_revoked`, `invitation_expired`), das Audit `login_failed` mit dem einen Grund `invalid_invitation`, je Minute gefaltet wie jede gescheiterte Anmeldung (ADR-0025). Ein besetzter Name ergibt 409 `user_name_taken` und lässt die Einladung einlösbar, weil der Mensch daran nichts falsch gemacht hat, was eine neue Einladung verlangte.

Der Preis: Wer eine Einladung erhalten hat, erfährt nicht, ob sie abgelaufen oder schon eingelöst ist, und muss den Instanz-Admin fragen, der es im Audit und im Log sieht.

## Aufräumen

Eingelöste, widerrufene und abgelaufene Einladungen wüchsen sonst mit jeder angelegten. Der Cron-Job des Cores `core.removeRedeemedRevokedAndExpiredInvitations` löscht stündlich (`0 * * * *`) höchstens 1000 Einladungen, deren `redeemed_at`, `revoked_at` oder `expires_at` mehr als 30 Tage zurückliegt, in einer Anweisung mit `FOR UPDATE SKIP LOCKED`, wie `core.removeRevokedAndExpiredApiTokens` (ADR-0023). Bis dahin nennt `core.listInvitations` die Einladung, und der Instanz-Admin kann einem Menschen, dessen Einlösung mit `invalid_invitation` scheiterte, sagen, ob sie eingelöst, widerrufen oder abgelaufen ist. Die Frist ist fest wie die übrigen Aufbewahrungsfristen. Das Audit bleibt vollständig: Kein Audit-Eintrag verweist auf `core.invitations`; Anlegen und Widerruf nennen Workspace und Rolle, die Einlösung den angelegten Nutzer. Eine Einladung, die gerade eingelöst wird, sperrt die Einlösung; der Löschjob überspringt sie.

Erwogen wurden:

- eine eingelöste oder widerrufene Einladung sofort zu löschen. Dann sähe der Instanz-Admin in `core.listInvitations` nie, dass eine Einladung benutzt wurde, und eine abgelaufene bräuchte trotzdem einen Löschjob.
- eine Einladung nie zu löschen und nur den Token-Hash zu leeren. Die Zeile wüchse weiter, und `token_hash` müsste `NULL` erlauben.
- das Löschen in die Einlösung oder in `core.createInvitation` zu legen. Ohne neue Einladungen würde dann nie gelöscht, und die Operation täte etwas, das ihr Aufrufer nicht verlangt hat; der Core hat dafür schon Cron-Jobs (ADR-0016).
