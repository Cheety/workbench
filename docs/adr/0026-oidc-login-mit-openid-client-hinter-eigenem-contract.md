# OIDC-Login: `openid-client` hinter eigenem Contract, Prüfwerte im Login-Cookie, Zuordnung über Aussteller und Subject

Story 8 verlangt, dass sich Nutzer per OIDC anmelden (#20): Die Konfiguration kommt aus der Umgebung, die Bibliothek steckt hinter einem eigenen Contract, ungültige State-, Nonce- und Signaturwerte werden abgelehnt, die Tests laufen gegen einen Fake-Provider ohne Netz, ohne Konfiguration bleibt nur der lokale Login, und eine unvollständige bricht den Start ab. Die Anmeldung soll dieselbe Session ergeben wie die mit lokalem Passwort (ADR-0025).

## Bibliothek

Die Spec gibt eine OIDC-Bibliothek frei. Gewählt ist `openid-client` 6.9.1 (panva) mit seinen Abhängigkeiten `oauth4webapi` und `jose`, die zertifizierte Relying-Party-Implementierung des Autors von `jose`. Sie nimmt über `customFetch` eine eigene `fetch`-Funktion für jeden Aufruf des Providers; die Tests geben ihr einen Fake-Provider im selben Prozess (`testing/fake-oidc-provider.ts`), der Discovery, JWKS und Token-Endpunkt beantwortet und ID-Tokens mit WebCrypto signiert. Sie läuft unverändert unter Bun, weil sie nur WebCrypto und `fetch` braucht.

Erwogen wurden:

- `oauth4webapi` allein. Es ist die Grundlage von `openid-client` und genügte, verlangt aber jeden Schritt (Discovery, Prüfung der Antwort, Token-Abruf, Prüfung des ID-Tokens) als eigenen Aufruf; den Ablauf richtig zusammenzusetzen ist genau die Arbeit, die die Bibliothek abnehmen soll.
- eine eigene Implementierung mit WebCrypto. Prüfung von Signatur, Algorithmus, Aussteller, Audience, Fristen und Nonce selbst zu schreiben, widerspricht „Kryptografie nur aus etablierten Bibliotheken“.
- Bibliotheken für ganze Login-Abläufe (Passport, Auth.js). Sie bringen eigene Sessions und Middleware für Frameworks mit, die der Core nicht nutzt, und verdoppelten die Session aus ADR-0025.

Die Bibliothek steht nur in `oidc-provider.ts`. Ihr Contract `OidcProvider` spricht die Sprache der Workbench: `authorizationRedirect(checks)` liefert die URL des Providers, `identify(parameters, checks)` eine `OidcIdentity` (Aussteller, Subject) oder einen Grund (`invalid_token_response`, `provider_error`, `provider_unreachable`). Kein Typ der Bibliothek verlässt die Datei; die Fehlerklassen der Bibliothek übersetzt der Adapter in diese Gründe, ein Fehler aus `fetch` wird `provider_unreachable`.

Die Bibliothek prüft die Signatur eines ID-Tokens aus dem Token-Endpunkt nur, wenn man sie dazu auffordert (OIDC Core 3.1.3.7 erlaubt, sie bei TLS zum Token-Endpunkt zu überspringen). Der Adapter ruft `enableNonRepudiationChecks` auf, weil die Story die Signaturprüfung verlangt und ein Test ein Token mit einem nicht veröffentlichten Schlüssel ablehnt.

Die Fristen des ID-Tokens (`exp`, `iat`) prüft die Bibliothek gegen die Systemuhr, nicht gegen die Uhr, die `main.ts` hineinreicht; die Uhr der Bibliothek ließe sich nur einmal je Discovery verschieben. Der Fake-Provider stellt seine Tokens deshalb mit der echten Uhr aus.

## Ablauf und Prüfwerte

`GET /api/session/oidc` erzeugt State, Nonce und PKCE-Verifier aus je 32 Zufallsbytes, setzt sie in das Login-Cookie `__Host-workbench-oidc-login` (`Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, 10 Minuten) und leitet mit 303 zum Provider. `GET /api/session/oidc/callback` liest das Cookie, vergleicht den State der Antwort in konstanter Zeit mit dem des Cookies, löst den Code mit Verifier ein und lässt die Bibliothek State, Nonce, Signatur, Aussteller, Audience und Fristen prüfen; jede Antwort löscht das Login-Cookie. Weicht der State ab oder fehlt das Cookie, fragt die Instanz den Provider gar nicht erst.

Das Cookie bindet die Antwort an den Browser, der den Login begann: Ein Angreifer, der einem Opfer die Rückkehr-URL seiner eigenen Anmeldung unterschiebt, scheitert am State, weil das Opfer ein anderes oder kein Login-Cookie hat (Login-CSRF). `SameSite=Lax`, weil der Provider den Browser per Top-Level-Navigation von einer fremden Site zurückschickt und ein `Strict`-Cookie dabei fehlte. Das Präfix `__Host-` verhindert, dass eine andere Subdomain derselben Domain das Cookie setzt.

Erwogen wurde, die Prüfwerte in einer Tabelle unter einem zufälligen Schlüssel aus dem Cookie abzulegen. Sie bräuchte eine Migration, einen Löschjob und eine Zeile für jeden begonnenen Login, auch für jeden Aufruf eines Bots; das Cookie leistet dasselbe, weil kein Skript es lesen (`HttpOnly`) und keine andere Site es setzen kann. Ein signiertes Cookie bräuchte ein weiteres Secret und schützte nichts zusätzlich, weil der Inhalt keine Rechte trägt: Mit fremden Prüfwerten scheitert die Prüfung beim Provider.

Nach der Anmeldung leitet die Instanz mit 303 auf `/` und setzt das Session-Cookie wie die Anmeldung mit lokalem Passwort. Weil die Weiterleitung aus der Navigation einer fremden Site folgt, schickt der Browser das `Strict`-Session-Cookie bei diesem ersten Aufruf von `/` noch nicht mit, erst bei jedem folgenden der Seite selbst; die Shell liest die Session per `GET /api/session` nach dem Laden.

Die Tokens des Providers verwirft die Instanz nach der Prüfung. Die Session gilt fest 12 Stunden wie jede (ADR-0025), unabhängig von der Frist der Tokens des Providers. Erwogen wurde, sie an die Frist des Access-Tokens oder an einen Refresh zu binden; dann hinge jede Session an der Erreichbarkeit des Providers, und die Instanz müsste Tokens des Providers speichern.

## Zuordnung zu einem Nutzer

`core.oidc_identities` ordnet ein Paar aus Aussteller und Subject genau einem Nutzer zu, je Aussteller höchstens eine Identität je Nutzer. Das Subject ist nach OIDC Core die einzige stabile, beim Aussteller eindeutige Kennung; der Aussteller gehört dazu, damit ein Wechsel des Providers keine fremde Identität übernimmt. Als Aussteller speichert die Instanz den Wert aus `OIDC_ISSUER`, den die Bibliothek mit dem `iss` jedes Tokens abgleicht. Die Zuordnung legt der Betreiber mit `link-oidc-identity --user <ID> --subject <Subject>` an; ein Subject ohne Zuordnung meldet sich nicht an (403 `oidc_identity_not_linked`).

Erwogen wurden:

- die Zuordnung über einen Claim wie `email` oder `preferred_username` zum Namen des Nutzers. Beide kann der Nutzer beim Provider oft selbst ändern und so den Namen eines anderen Nutzers annehmen.
- ein Nutzer für jedes neue Subject beim ersten Login (Just-in-Time). Dann käme jeder, der beim Provider ein Konto hat, in die Instanz; neue Nutzer kommen laut Spec über eine Einladung (#21), die die Zuordnung später beim ersten Login anlegen kann.

Ein Nutzer mit OIDC-Identität hat weiter ein lokales Passwort, weil `core.users.password_hash` Pflicht ist; Nutzer nur mit OIDC kommen mit den Einladungen.

## Konfiguration

`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` (oder `OIDC_CLIENT_SECRET_FILE`, wie `DATABASE_URL_FILE` nach ADR-0020) und `OIDC_REDIRECT_URL`: Fehlen alle, bietet die Instanz nur den lokalen Login, und beide Pfade antworten mit 404. Fehlen einige, bricht der Start mit `invalid configuration, not starting` ab und nennt jede fehlende Variable. Aussteller und Rückkehr-URL müssen `https://` sein, die Rückkehr-URL mit dem Pfad `/api/session/oidc/callback`, weil die Instanz hinter dem Reverse Proxy ihre öffentliche Adresse nicht kennt. Die Client-Authentifizierung ist `client_secret_basic`, die Vorgabe von OIDC.

Die Discovery läuft beim ersten Login, nicht beim Start: Ein Provider, der beim Start nicht antwortet, soll die Instanz nicht unbereit machen, und der lokale Login bleibt nutzbar. Scheitert sie, versucht der nächste Login sie erneut; gelingt sie, behält der Prozess das Ergebnis. Jeder Aufruf des Providers hat eine Frist von 10 Sekunden.

## Audit

Eine Anmeldung per OIDC hinterlässt denselben Audit-Eintrag `logged_in` wie die mit lokalem Passwort. Ein Subject ohne Nutzer ist `login_failed` mit `unknown_user`, ein abweichender State oder ein nicht vertrauenswürdiges Token `login_failed` mit dem neuen Grund `invalid_oidc_response`, beide ohne Akteur und wie jede gescheiterte Anmeldung einmal je Minute (ADR-0025). Das Log unterscheidet `invalid_state` und `invalid_token_response`. Ein Provider, der nicht antwortet oder ablehnt, etwa weil der Nutzer den Login abbricht, hinterlässt nur den Log-Eintrag `oidc provider failed`: Er sagt nichts über einen Angriff auf die Instanz. Den neuen Grund nehmen `audit_entries_login_failure_check` und `login_failure_audits_login_failure_check` wie in ADR-0025 erst `NOT VALID` auf und prüfen ihn in einer eigenen Migration.

## Consequences

- Die Anmeldung per OIDC hat kein Rate Limit: Sie prüft kein Passwort, und jeder Callback mit gültigem State kostet nur einen Aufruf des Token-Endpunkts, den der Provider selbst begrenzt.
- Das Abmelden beendet nur die Session der Instanz, nicht die beim Provider (kein RP-initiated Logout).
- `compose.yaml` reicht die OIDC-Variablen nicht durch, weil ein deklariertes Docker-Secret als Datei vorhanden sein muss und jede Instanz ohne OIDC dann eine leere Datei bräuchte; der Betreiber ergänzt sie in einer `compose.override.yaml` (README).
- Ein Nutzer, dessen Zuordnung fehlt, sieht beim Provider eine gelungene Anmeldung und bei der Instanz 403; erst der Betreiber kann ihn zuordnen.
