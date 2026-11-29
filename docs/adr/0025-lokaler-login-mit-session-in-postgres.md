# Lokaler Login: Argon2id aus Bun, Sessions in Postgres, CSRF-Token aus dem Session-Token, Rate Limit je Name

Story 7 verlangt, dass sich der erste Instanz-Admin ohne Identity Provider mit lokalem Passwort anmeldet (#19): Passwörter nur als Argon2id-Hash, dieselbe Antwort für falsches Passwort und unbekannten Nutzer, ein Rate Limit für Fehlversuche, ein Session-Cookie mit `Secure`, `HttpOnly` und `SameSite`, CSRF-Schutz für schreibende Anfragen und ein Audit der Anmeldungen.

## Passwort-Hash

Der Hash kommt aus `Bun.password` mit `argon2id` und dessen Parametern (64 MiB, 2 Durchläufe, 1 Thread, eigenes Salz je Hash); `core.users.password_hash` lehnt per `CHECK` alles ab, was nicht mit `$argon2id$` beginnt. Die Spec gibt eine Argon2id-Bibliothek frei. Erwogen wurde eine (etwa `argon2` oder `@node-rs/argon2`); sie brächte native Binaries für beide Plattformen des Images und eine Abhängigkeit mit eigenen Updates, ohne etwas zu können, was Bun nicht mitbringt. Der Preis: Das Salz zieht Bun selbst, es kommt nicht als Parameter herein. Das ist hinnehmbar, weil die Prüfung eines Passworts davon nicht abhängt; ein Test prüft den Hash über `Bun.password.verify`, nicht über seinen Wert.

Ein Passwort hat 15 bis 256 Zeichen: 15 verlangt NIST SP 800-63B-4 für ein Passwort als einzigen Faktor, 256 begrenzt die Arbeit einer Prüfung. Weitere Regeln (Zeichenklassen) gibt es nicht.

## Der erste Instanz-Admin

Das Kommando `create-user --name <name>` legt einen Nutzer an und liest das Passwort von der Standardeingabe; `INSTANCE_ADMIN_USERS` nennt die IDs der Nutzer, die Instanz-Admin sind, neben `INSTANCE_ADMIN_SERVICE_ACCOUNTS`. Das folgt ADR-0022: Die Liste der Instanz-Admins bleibt in der Instanz-Config, die Pipeline fragt weiter nur sie.

Erwogen wurden:

- eine Option `--instance-admin` am Kommando, die eine Spalte in `core.users` setzt. Sie wirkte ohne zweiten Schritt, legte aber eine zweite Quelle für Instanz-Admins an und bräuchte ein Werkzeug zum Entziehen.
- den ersten Nutzer automatisch zum Instanz-Admin zu machen. Das hängt an der Reihenfolge und ist im Nachhinein nicht zu erkennen (wie in ADR-0022).
- Name und Passwort des ersten Admins aus der Umgebung beim Start. Dann stünde ein Passwort dauerhaft in der Instanz-Config, und es bliebe offen, was ein geändertes Passwort beim nächsten Start tut.
- das Passwort als Option des Kommandos. Dann stünde es in der Prozessliste und der Shell-History.

## Session

Eine Anmeldung legt eine Zeile in `core.sessions` an: ID, Nutzer, SHA-256-Hash eines Session-Tokens aus `wbs_` und 32 Zufallsbytes, Anlage und Ablauf. Das Token steht nur im Cookie `__Host-workbench-session` (`Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`); wie beim API-Token (ADR-0012) genügt SHA-256, weil 256 Bit Zufall sich nicht durchprobieren lassen, und der Hash lässt sich per Index suchen. Eine Session gilt fest 12 Stunden, ohne Verlängerung bei Aktivität; eine gleitende Frist schriebe bei jedem Aufruf eine Zeile.

Erwogen wurde ein zustandsloses, signiertes Cookie (etwa ein JWT). Es spart die Abfrage je Aufruf, braucht aber ein weiteres Secret samt Rotation und lässt sich vor dem Ablauf nicht ungültig machen; das Deaktivieren eines Nutzers (#24) verlangt aber, dass seine Sessions sofort scheitern, und das Abmelden soll die Session beenden, nicht nur das Cookie im Browser löschen.

Ein Aufruf mit Session ist ein Aufruf des Nutzers ohne API-Token (`apiToken` `null`, wie ADR-0014 es vorsah). Trägt eine Anfrage Token und Cookie, gilt das Token, weil es ausdrücklich gesetzt wurde. Der MCP-Endpunkt nimmt weiter nur API-Tokens an: Seine Clients sind Agents, kein Browser.

## CSRF-Schutz

Jede Anfrage mit Session-Cookie außer `GET` und `HEAD` braucht im Header `X-CSRF-Token` das CSRF-Token der Session, sonst antwortet die API mit 403 `invalid_csrf_token`. Das CSRF-Token ist der SHA-256-Hash des Session-Tokens mit festem Präfix, Base64url; die Instanz berechnet es bei jeder Prüfung neu und vergleicht in konstanter Zeit. Wer es kennt, kennt das Session-Token nicht, und ohne das Session-Token, das kein Skript lesen kann (`HttpOnly`), lässt es sich nicht berechnen. Die Anmeldung und `GET /api/session` nennen es dem Client.

Erwogen wurden:

- nur `SameSite=Strict`. Die Instanzen der Mandanten liegen auf Subdomains derselben Domain (Story 1); für den Browser sind sie dieselbe Site, und eine kompromittierte Instanz könnte Anfragen an eine andere mit deren Cookie schicken.
- ein zufälliges CSRF-Token in einer Spalte von `core.sessions`. Es schützte gleich, kostete aber eine Spalte, die ein Leser der Datenbank sähe; das abgeleitete Token steht nirgends.
- Double-Submit mit einem zweiten, für Skripte lesbaren Cookie. Es braucht ein Cookie ohne `HttpOnly` und lässt sich von einer Subdomain aus überschreiben.

Die Anmeldung selbst hat noch keine Session und kein CSRF-Token. Damit ein Formular einer fremden Seite einen Browser nicht in eine Session des Angreifers anmeldet (Login-CSRF), verlangt sie `Content-Type: application/json` (sonst 415): Ein Formular kann diesen Typ nicht senden, und ein `fetch` mit ihm braucht einen CORS-Preflight, den die Instanz nicht erlaubt.

## Gleiche Antwort für falsches Passwort und unbekannten Nutzer

Beide antworten mit 401 `invalid_credentials`, ohne Cookie. Damit die Antwortzeit einen unbekannten Namen nicht verrät, prüft die Instanz dessen Passwort gegen einen Argon2id-Hash, den sie einmal je Prozess beim Zusammensetzen der Instanz erzeugt, bevor der Server Anmeldungen annimmt; so dauert schon die erste Anmeldung mit unbekanntem Namen so lange wie eine mit falschem Passwort. Das Log und das Audit, die nur der Betreiber und der Instanz-Admin sehen, unterscheiden die Fälle.

## Rate Limit

`core.login_throttles` zählt je angemeldetem Namen die Versuche in einem festen Fenster von 15 Minuten ab dem ersten. Den Namen speichert es nur als SHA-256-Hash (hex) des Namens nach Entfernen von Leerraum am Rand, aus demselben Grund, aus dem das Audit ihn nicht nennt (siehe Audit); wer die Tabelle liest, sieht kein vertipptes Passwort. Ohne Salz lässt sich ein Hash gegen geratene Namen prüfen; ein geheimer Schlüssel (HMAC) verhinderte das, bräuchte aber ein weiteres Secret, und eine Zeile lebt nur bis kurz nach dem Ende ihres Fensters. Jeder Versuch reserviert vor der Prüfung des Passworts in einer Anweisung (`INSERT … ON CONFLICT DO UPDATE … RETURNING`) seinen Platz; ist es der sechste oder spätere im Fenster, scheitert er mit 429 `login_throttled` und `Retry-After` bis zum Ende des Fensters, ohne das Passwort zu prüfen. So prüfen auch gleichzeitige Versuche nie mehr als fünf Passwörter je Fenster. Eine gelungene Anmeldung löscht den Zähler ihres Namens in der Transaktion, die die Session anlegt, damit ein Nutzer, der sich oft anmeldet, nicht gebremst wird. Ein unbekannter Name zählt wie ein bekannter, damit auch das 429 nichts verrät.

Erwogen wurden:

- ein Zähler im Speicher des Prozesses. Er ginge mit jedem Neustart verloren, und zwei Prozesse gegen dieselbe Datenbank zählten getrennt.
- ein Limit je Client-Adresse. Hinter dem Reverse Proxy (Story 2) sieht die Instanz nur dessen Adresse; sie bräuchte eine Konfiguration vertrauenswürdiger Proxies, um `X-Forwarded-For` zu lesen. Es bleibt eine Ergänzung; ohne es bremst das Limit nicht, wer viele Namen mit wenigen Passwörtern probiert.
- eine wachsende Wartezeit vor der Antwort. Sie hielte je Versuch eine Verbindung offen und lädt so zu dem Missbrauch ein, den sie bremsen soll.

Der Preis: Wer einen Namen kennt, kann dessen Anmeldung durch Fehlversuche bis zu 15 Minuten am Stück blockieren. Er bleibt so lange blockiert, wie der Angreifer weiter versucht; das Audit zeigt es als `login_failed` mit `throttled`.

## Audit

Anmeldungen stehen in `core.audit_entries`, mit den neuen Ergebnissen `logged_in` und `login_failed`, ohne Operation, Token und Workspace; `login_failure` nennt den Grund (`unknown_user`, `wrong_password`, `throttled`). Der Akteur ist der Nutzer des Namens; für einen Namen ohne Nutzer ist er leer, deshalb dürfen `actor_kind`, `actor_id` und `operation` jetzt leer sein, aber nur in diesen Fällen (`CHECK`). Der versuchte Name wird nicht gespeichert: Oft ist er ein vertipptes Passwort, und er gehört niemandem, dessen Nachweis das Audit führen könnte. Fehlversuche desselben Akteurs aus demselben Grund hinterlassen wie verweigerte Zugriffe (ADR-0022) einen Eintrag je Minute, sonst wüchse das Audit mit jedem geratenen Namen. Welche Minute schon ihren Eintrag hat, hält die kleine Tabelle `core.login_failure_audits` je Nutzer (leer für einen unbekannten Namen, `NULLS NOT DISTINCT`), Grund und Minute fest; eine Anweisung legt dort die Minute mit `ON CONFLICT DO NOTHING` an und schreibt den Audit-Eintrag nur, wenn sie neu war. Minuten, die vorbei sind, löscht `core.removeElapsedLoginFailureAudits`.

Erwogen wurde ein eindeutiger Index auf `core.audit_entries` wie für verweigerte Zugriffe. Migrationen laufen je Datei in einer Transaktion, ein Index lässt sich dort nicht mit `CONCURRENTLY` bauen, und sein Bau sperrte Schreibzugriffe auf das stetig wachsende Audit. Aus demselben Grund legt die Migration die neuen `CHECK`s auf `core.audit_entries` mit `NOT VALID` an und prüft sie erst in einer eigenen, späteren Migration mit `VALIDATE CONSTRAINT`, das Schreiben nicht sperrt.

Erwogen wurde eine eigene Tabelle für Anmeldungen. Dann läse der Instanz-Admin zwei Audits, und #24 müsste beim Löschen eines Nutzers zwei Tabellen pseudonymisieren. `core.listInstanceAuditEntries` nennt die Einträge als weitere Varianten der Liste; ein Client, der `result` nicht kennt, überspringt sie.

## Consequences

- Abgelaufene Sessions löscht `core.removeExpiredSessions`, Zähler mit abgelaufenem Fenster `core.removeElapsedLoginThrottles`, vergangene Minuten gescheiterter Anmeldungen `core.removeElapsedLoginFailureAudits`, jeder alle fünf Minuten bis zu 10 000 Zeilen, damit auch ein Skript, das sich mehr als tausendmal je Stunde anmeldet, `core.sessions` nicht wachsen lässt; jeder wie die übrigen Löschjobs in einer Anweisung mit `FOR UPDATE SKIP LOCKED` und Obergrenze je Lauf.
- Eine Prüfung eines Passworts belegt 64 MiB für rund 100 ms. Deshalb prüft ein Prozess höchstens 4 Passwörter zugleich, und höchstens 64 Anmeldungen warten im Speicher auf eine freie Prüfung; jede weitere lehnt er ab, ohne ihr Passwort zu prüfen, mit 503 `too_many_password_checks` und `Retry-After: 1`. Das gilt für den Hash eines unbekannten Namens wie für einen bekannten, damit die Antwortzeit gleich bleibt. Die Ablehnung zählt wie jeder Versuch im Rate Limit ihres Namens, hinterlässt aber keinen Audit-Eintrag, nur den Log-Eintrag `login failed`: Sie sagt nichts über Name oder Passwort, und unter Last kostete jeder Eintrag einen weiteren Schreibzugriff. Erwogen wurde, die Prüfungen in Worker-Threads auszulagern; das verteilt die Last, begrenzt aber nicht den Speicher. Der Preis: Wer viele Namen zugleich probiert, lässt auch Anmeldungen anderer Nutzer mit 503 scheitern, solange er es tut. Jeder neue Name legt außerdem eine Zeile in `core.login_throttles` an; wer schneller neue Namen probiert, als der Löschjob alle fünf Minuten 10 000 Zeilen entfernt, lässt die Tabelle wachsen, solange er es tut. Ein Limit je Client würde beides begrenzen.
- Nutzer ändern ihr Passwort noch nicht und halten keine API-Tokens (`core.not_a_service_account`, ADR-0023).
- Die Operationen in `docs/openapi.json` nennen das Bearer-Token und das Session-Cookie als Sicherheitsschemas und den Header `X-CSRF-Token` als optional: OpenAPI kann einen Header nicht an ein Sicherheitsschema binden, dass er mit dem Cookie Pflicht ist, sagt nur seine Beschreibung.
