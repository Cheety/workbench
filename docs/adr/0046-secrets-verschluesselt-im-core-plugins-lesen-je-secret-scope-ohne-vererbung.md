# Secrets liegen mit AES-256-GCM verschlüsselt im Core, Plugins lesen sie je Secret-Scope ohne Vererbung

Stories 53 und 54 verlangen (#38), dass Secrets die Scopes Instanz, Workspace, Nutzer und Service-Account haben und mit dem Schlüssel aus einem Docker-Secret verschlüsselt gespeichert werden, dass Nutzer persönliche Secrets wie ein Forge-Token hinterlegen, deren Wert nie an einen Client geht, und dass Plugins mit der Capability Secrets gezielt nach Scope abfragen, ohne implizite Vererbung. In der Datenbank soll nur Chiffretext liegen; fehlt der Schlüssel, bricht der Start ab. ADR-0020 hat den Weg des Schlüssels schon vorgezeichnet: eine Datei in `SECRETS_DIRECTORY` und eine Variable mit Endung `_FILE`.

## Schlüssel und Verschlüsselung

Der Schlüssel kommt aus `SECRETS_KEY` oder `SECRETS_KEY_FILE` (Docker-Secret `secrets_key`), als 32 Zufallsbytes in Base64, wie `openssl rand -base64 32` sie schreibt. `config.ts` prüft ihn beim Start wie jede Variable; fehlt er oder ist er nicht genau 32 Bytes in Base64, endet der Start mit `invalid configuration, not starting` und nennt `SECRETS_KEY`, nie den Wert. Das gilt auch für die Kommandos, die dieselbe Konfiguration lesen (`create-user`, `create-service-account`), weil sie eine Konfiguration teilen. Der Schlüssel ist ein `SecretsKey`, der wie `Secret` in JSON und als Text nur `[redacted]` zeigt und in der Inspektion keine Bytes.

Der Core verschlüsselt jeden Wert mit AES-256-GCM aus `node:crypto`, mit einer zufälligen Nonce von 12 Bytes je Speicherung und dem Ort des Werts (Scope, Besitzer, Name) als zusätzlich authentifizierten Daten. So entschlüsselt ein Wert nur an seiner Stelle: Wer in der Datenbank den Chiffretext eines Nutzer-Secrets in eine Zeile der Instanz kopiert, erhält beim Lesen einen Fehler statt des Werts. Die Tabelle `core.secrets` hält Nonce und Chiffretext samt Tag als `bytea`, nie den Klartext.

Erwogen wurden:

- `pgcrypto` in Postgres. Dann ginge der Schlüssel mit jeder Anweisung an Postgres und stünde in dessen Logs, in `pg_stat_statements` und in jeder Fehlermeldung, die die Anweisung zitiert.
- eine Bibliothek wie libsodium. Sie wäre eine neue Abhängigkeit für etwas, das `node:crypto` in Bun schon kann.
- ein Schlüssel aus einer Passphrase per scrypt. Betreiber wählten Passphrasen, die schwächer sind als 32 Zufallsbytes, und der Start bräuchte eine Ableitung, die mit Absicht langsam ist.
- Envelope-Encryption mit einem Schlüssel je Zeile oder einem externen KMS. Ohne Anforderung zur Rotation oder ein KMS beim Betreiber ist das spekulativ; die Rotation ist unten als Folge genannt.
- ein optionaler Schlüssel, ohne den die Instanz ohne Secrets startet. Das Ticket verlangt den Abbruch, und eine Instanz, die stillschweigend keine Secrets kann, fiele erst auf, wenn ein Plugin eines braucht.

## Secret-Scope

Ein Secret gehört genau einem Secret-Scope: der Instanz, einem Workspace, einem Nutzer oder einem Service-Account. Im Code heißt er `scope` mit den Werten `instance`, `workspace`, `user` und `service_account`, im Glossar Secret-Scope, damit er nicht mit dem Token-Scope verwechselt wird. Je Scope und Besitzer ist ein Name höchstens einmal vergeben: Die Spalte `holder` leitet Postgres aus der Besitzerspalte ab (leer für die Instanz), `UNIQUE (scope, holder, name)` sichert die Eindeutigkeit und dient jedem Zugriff als Index, `CHECK` sichert, dass genau die Besitzerspalte des Scopes gesetzt ist. Die Besitzerspalten verweisen per Fremdschlüssel auf `core.workspaces`, `core.users` und `core.service_accounts`; die Löschung eines Nutzers entfernt seine Secrets.

## Persönliche Secrets über Operationen des Cores

Ein Akteur hinterlegt, sieht und entfernt seine persönlichen Secrets mit `core.setPersonalSecret`, `core.listPersonalSecrets` und `core.removePersonalSecret`, Instanz-Operationen für jeden Akteur wie die Tastenkürzel (ADR-0037). Ein Nutzer hinterlegt so Secrets im Scope `user`, ein Service-Account über sein API-Token im Scope `service_account`. Keine Ausgabe nennt den Wert: `setPersonalSecret` antwortet mit Name, Scope und Zeitpunkt, die Liste mit Name, Scope, Anlage und letzter Änderung. Der Audit-Eintrag nennt Operation und Akteur, keinen Wert; ein Event gibt es nicht.

`setPersonalSecret` nimmt keinen Idempotency-Key, weil der Core zu jedem Key den SHA-256 der Eingabe speichert (ADR-0017), und das wäre ein ungesalzener Fingerabdruck des Werts, den ein Angreifer mit Zugriff auf die Datenbank für ein schwaches Secret durchprobieren könnte. Die Operation ist ohnehin idempotent: Sie überschreibt den Wert unter dem Namen.

Operationen für Secrets der Instanz und der Workspaces gibt es noch nicht. Wer sie schreiben darf (Instanz-Admin, Owner eines Workspace) und mit welchem Recht, entscheidet der erste Anwendungsfall, etwa eine private Quelle mit einem Secret der Instanz; der Speicher und das Lesen kennen beide Scopes schon.

## Lesen im Plugin: `ctx.findSecret(scope, name)`

Eine Operation eines Plugins liest ein Secret mit `ctx.findSecret(scope, name)` und erhält einen `SecretValue` oder `null`. Der Scope bestimmt den Besitzer aus dem Kontext, nie aus der Eingabe: `instance` die Instanz, `workspace` den Workspace der Operation, `user` den aufrufenden Nutzer und `service_account` den aufrufenden Service-Account; ruft ein Service-Account `user` ab oder ein Nutzer `service_account`, ist das Ergebnis `null`. Es gibt keine Vererbung: Fehlt das Secret im angefragten Scope, ist das Ergebnis `null`, auch wenn ein anderer Scope eines mit dem Namen hat. Ein `SecretValue` gibt den Wert nur über `reveal()` heraus und zeigt sonst `[redacted]` oder in der Inspektion keinen Wert, damit ein Plugin ihn nicht versehentlich loggt oder als Ausgabe zurückgibt. Event-Handler und Jobs lesen Secrets über die Operationen, die sie aufrufen, als deren Akteur (ADR-0030).

`findSecret` gelingt nur einem Plugin, das `secrets` in `manifest.capabilities` deklariert. Der Kernel bietet die Capability an und reicht die Capabilities eines Plugins mit seinen Operationen an die Pipeline; ohne sie wirft `findSecret` einen `UndeclaredCapabilityError`, und die Operation scheitert mit `internal`. Ein Plugin liest so jedes Secret im Scope, nicht nur eigene; die Capability ist das Vertrauen, das der Instanz-Admin dem Plugin mit der Aktivierung gibt (Story 54: ein Forge-Token, das das Plugin der Forge nutzt).

Die Capability ist eine Sperre im Contract von `ctx`, keine Isolation. Ein Plugin läuft im Prozess der Instanz, mit deren Verbindung zur Datenbank und deren Umgebung: `ctx.sql` könnte `core.secrets` lesen, `SECRETS_KEY` steht im Prozess, und die zusätzlich authentifizierten Daten ergeben sich aus Spalten im Klartext. Die Capability hält so ein vertrauenswürdiges Plugin davon ab, Secrets versehentlich zu lesen, und macht den Zugriff im Manifest sichtbar; ein feindliches Plugin hält sie nicht auf. Plugins sind vertrauenswürdig (Spec #1, ADR-0030), und dass ein Plugin kein fremdes Schema liest, ist eine Konvention, die die Architekturtests prüfen (ADR-0003).

Erwogen wurden:

- eine Vererbung wie bei Settings: Nutzer vor Workspace vor Instanz. Das Ticket verbietet sie, und ein Plugin wüsste nicht mehr, wessen Token es benutzt; ein Nutzer-Secret stünde sonst in jedem Workspace, in dem der Nutzer handelt, unter einem Namen, den auch der Workspace vergeben könnte.
- ein Leser aus `ctx.capability("secrets")` in `activate`. Dort gibt es weder Akteur noch Workspace noch Transaktion; ein Plugin läse außerhalb einer Operation, an Rechten, Audit und Token-Scope vorbei.
- ein Besitzer in der Anfrage, etwa `findSecret({ user }, name)`. Dann läse ein Plugin die Secrets jedes Nutzers, nicht nur die des Aufrufers.
- Secrets je Plugin getrennt, sodass jedes Plugin nur seine eigenen Namen liest. Das Forge-Token hinterlegt der Nutzer einmal, und mehrere Plugins (Forge, CI) sollen es lesen.
- der Wert als `string`. Ein String landet mit `JSON.stringify` oder im Logger ungeschützt in Ausgabe und Log.
- eine Rolle in Postgres je Plugin ohne Rechte auf `core.secrets` und ein Schlüssel, den der Core nach dem Start aus der Umgebung entfernt. Erst das hielte ein feindliches Plugin auf; es ändert, wie jedes Plugin die Datenbank erreicht, und braucht eine eigene Entscheidung.

## Consequences

- Ohne `SECRETS_KEY` startet keine Instanz und kein Kommando, auch nicht in Entwicklung und Tests; die Tests setzen einen festen Schlüssel.
- Ein neuer Schlüssel macht jedes gespeicherte Secret unlesbar: `findSecret` wirft dann `UnopenableSecretError`, und die Operation scheitert mit `internal`. Eine Rotation (mehrere Schlüssel mit Kennung, Umverschlüsselung im Batch) braucht eine eigene Entscheidung. Wer den Schlüssel verliert, verliert alle Secrets; der Betreiber sichert ihn getrennt vom Backup der Datenbank.
- Name, Scope, Besitzer und Zeitpunkte eines Secrets liegen im Klartext; nur der Wert ist verschlüsselt.
- Was ein Plugin mit dem Wert tut, nachdem es `reveal()` gerufen hat, prüft der Core nicht.
- Ein Plugin ohne die Capability `secrets` erhält über `ctx.findSecret` keinen Wert; an `core.secrets` und den Schlüssel käme es im Prozess trotzdem, wenn es das wollte. Wer ein Plugin aktiviert, vertraut ihm.
- Operationen für Secrets der Instanz und der Workspaces fehlen noch (siehe oben).
