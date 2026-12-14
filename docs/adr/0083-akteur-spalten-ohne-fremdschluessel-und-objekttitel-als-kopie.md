# Verlaufsdaten nennen ihren Akteur ohne Fremdschlüssel, Akteursdaten mit; der Titel im Objekt-Register ist eine Kopie, die das Plugin pflegt

Der Audit der Code-Regeln fand zwei Stellen im Schema des Cores, an denen eine Spalte auf etwas zeigt, ohne dass Postgres den Verweis prüft (DATA-1, DATA-2). Der Maintainer hat am 2026-12-11 freigegeben, beide zu entscheiden und festzuhalten (#183).

**DATA-1:** Mehrere Tabellen nennen einen Akteur in einem Spaltenpaar `…_kind text`, `…_id text` ohne Fremdschlüssel; `core.secrets` (Migration 0060) nennt seinen Halter dagegen in getrennten Spalten `user_id`, `service_account_id` mit Fremdschlüssel. **DATA-2:** `core.objects.title` (Migration 0056, ADR-0042) ist eine Kopie des Titels, den ein Plugin in seinem eigenen Schema führt.

## Begriffe

- **Verlaufsdaten** halten fest, was ein Akteur getan oder ausgelöst hat (Audit, Jobs). Sie müssen das Löschen des Akteurs überdauern, denn sie sind der Nachweis.
- **Akteursdaten** gehören einem Akteur: Er legt sie an, ändert sie, und sie verlieren mit ihm ihren Sinn (Mitgliedschaften, Layouts, persönliche Settings, Tastenkürzel, Secrets).

Einen Service-Account löscht niemand (ADR-0028). Einen Nutzer löscht `core.deleteUser` nach seiner Deaktivierung (ADR-0031): Die Operation ersetzt seine ID in `core.audit_entries` durch ein Pseudonym und löscht seine Akteursdaten Tabelle für Tabelle von Hand.

## Entscheidung zu DATA-1

**Verlaufsdaten nennen ihren Akteur polymorph in `…_kind`/`…_id` ohne Fremdschlüssel.** Ein Fremdschlüssel zwänge beim Löschen eines Nutzers zu einer von drei Folgen, die alle falsch sind: Er blockiert das Löschen (`NO ACTION`), löscht den Verlauf mit (`CASCADE`) oder leert den Verweis (`SET NULL`), sodass das Audit nicht mehr zeigt, was derselbe Mensch getan hat. Das Pseudonym aus ADR-0031 ist eine UUID, die auf keine Zeile zeigt; eine Spalte mit Fremdschlüssel könnte es gar nicht aufnehmen. Den Akteur prüfen stattdessen `CHECK`-Bedingungen: Art und ID sind beide gesetzt oder beide `NULL`, die Art ist `user` oder `service_account`, die ID seit Migration 0074 eine UUID (bei `core.audit_entries.actor_id` auch `core`). `NULL` sind sie nur, wo es keinen Akteur gibt: `actor_…` im Audit bei einer fehlgeschlagenen Anmeldung (`login_failed`), in `core.jobs` bei einem Job ohne auslösenden Akteur, `member_…` im Audit bei einem Eintrag, der kein Mitglied betrifft.

**Akteursdaten nennen ihren Akteur in getrennten Spalten mit Fremdschlüssel.** Je Art eine Spalte (`user_id uuid REFERENCES users (id)`, `service_account_id uuid REFERENCES service_accounts (id)`); gehört jede Zeile einem Akteur, verlangt eine `CHECK`-Bedingung genau eine. `core.secrets` nutzt diese Spalten schon: Seine `CHECK`-Bedingung `secrets_holder_of_scope` bindet die gesetzte Halter-Spalte (`workspace_id`, `user_id` oder `service_account_id`) an `scope`, sodass ein Secret höchstens einen Akteur nennt; ein Secret der Instanz oder eines Workspace nennt keinen. Mit Fremdschlüssel prüft Postgres, dass der Akteur existiert, und eine Tabelle, die `core.deleteUser` beim Löschen vergisst, lässt die Löschung scheitern, statt still verwaiste Zeilen zurückzulassen.

### Die acht Spaltenpaare im Schema des Cores

Der Audit nannte „Migration 0010 und sechs weitere Spaltenpaare“, also sieben; das Schema hat acht.

| Spaltenpaar                                             | Migration | Einordnung    | Passt zur Regel        |
| ------------------------------------------------------- | --------- | ------------- | ---------------------- |
| `core.audit_entries.actor_kind`, `actor_id`             | 0003      | Verlaufsdaten | ja                     |
| `core.audit_entries.member_kind`, `member_id`           | 0017      | Verlaufsdaten | ja                     |
| `core.jobs.actor_kind`, `actor_id` (auslösender Akteur) | 0044      | Verlaufsdaten | ja                     |
| `core.idempotency_keys.actor_kind`, `actor_id`          | 0009      | Akteursdaten  | nein, Folge-Issue #204 |
| `core.memberships.actor_kind`, `actor_id`               | 0010      | Akteursdaten  | nein, Folge-Issue #204 |
| `core.layouts.actor_kind`, `actor_id`                   | 0051      | Akteursdaten  | nein, Folge-Issue #204 |
| `core.user_setting_values.actor_kind`, `actor_id`       | 0053      | Akteursdaten  | nein, Folge-Issue #204 |
| `core.shortcuts.actor_kind`, `actor_id`                 | 0055      | Akteursdaten  | nein, Folge-Issue #204 |

- `core.jobs` zählt zu den Verlaufsdaten, obwohl ein Job in die Zukunft wirkt: Ein Job eines gelöschten Nutzers scheitert vor seinem nächsten Versuch mit `access_denied` (ADR-0031) und bleibt im Dead-Letter stehen, bis die Aufbewahrungsfrist ihn entfernt (ADR-0016). Ein Fremdschlüssel löschte ihn mit oder blockierte die Löschung.
- `core.idempotency_keys` hält zwar die Antwort eines vergangenen Aufrufs, gilt aber als Akteursdaten: Der Key gehört dem Akteur, der ihn gewählt hat (ADR-0017), und `core.deleteUser` löscht ihn mit dem Nutzer, statt ihn zu pseudonymisieren.
- Die fünf Akteursdaten-Paare verletzen die Regel. Sie bleiben in dieser Änderung, wie sie sind: Sie umzustellen ändert Primärschlüssel und Indizes bestehender Tabellen und braucht einen eigenen Plan mit Expand/Contract; das Folge-Issue #204 führt ihn. Bis dahin hält `core.deleteUser` sie von Hand sauber, und ein Test von `core.deleteUser` zeigt, dass danach keine Zeile des Nutzers bleibt.
- Plugins sind nicht betroffen: Ein Plugin darf nicht auf Tabellen des Cores verweisen (ADR-0003); ein Spaltenpaar wie `notes.holder_kind`, `holder_id` im Referenz-Plugin bleibt polymorph, und ob das Plugin Daten eines Nutzers entfernt, entscheidet es mit `core.UserDeactivated` (ADR-0031).

## Entscheidung zu DATA-2

**`core.objects.title` bleibt eine Kopie, die nur das Plugin pflegt.** Ein Plugin ruft `ctx.objects.register` mit dem neuen Titel in derselben Mutation auf, die den Titel eines angemeldeten Objekts ändert. Das ist Teil des Vertrags von `register` in `packages/sdk/src/object.ts`; ADR-0042 verweist darauf. Weil `register` in der Transaktion der Mutation schreibt (ADR-0042), sind Original und Kopie nach dem Commit gleich, und ein Rollback nimmt beide zurück.

## Erwogen und verworfen

- **Alle Spaltenpaare mit Fremdschlüssel, wie `core.secrets`.** Das schlösse die Pseudonymisierung aus ADR-0031 aus und zwänge das Audit zu `SET NULL` oder `CASCADE`; der Nachweis ginge verloren.
- **Alle Spaltenpaare polymorph, auch `core.secrets`.** Für Akteursdaten verschenkte das die Prüfung durch Postgres, und jede neue Tabelle mit Akteursdaten wäre eine weitere Stelle, die `core.deleteUser` kennen muss.
- **Die fünf Akteursdaten-Paare in dieser Änderung umstellen.** Das ist eine Schemaänderung an fünf bestehenden Tabellen samt Primärschlüsseln, die einen eigenen Plan und eine eigene Freigabe braucht; diese Änderung hält die Regel fest.
- **Ein Abgleich-Job für Objekttitel.** Der Core kann den Titel nicht lesen, weil er nur im Schema des Plugins steht (ADR-0003). Ein Job bräuchte einen neuen Hook im SDK, über den jedes Plugin seine Titel liefert; das ist mehr Vertrag als die Pflicht, `register` aufzurufen, und behebt eine Abweichung erst beim nächsten Lauf.
- **Den Titel nicht kopieren, sondern bei jeder Suche beim Plugin erfragen.** Die Titelsuche braucht einen Index über alle Objekte eines Workspace (ADR-0042); über die Schemas aller Plugins gibt es keinen.

## Folgen

- Eine neue Tabelle des Cores, die einen Akteur nennt, wird zuerst eingeordnet: Verlaufsdaten polymorph mit `CHECK`, Akteursdaten mit getrennten Fremdschlüssel-Spalten.
- Bis #204 umgesetzt ist, muss `core.deleteUser` jede Tabelle mit Akteursdaten kennen; wer eine neue anlegt, ergänzt sie dort.
- Vergisst ein Plugin `register` nach einer Titeländerung, findet die Suche das Objekt unter dem alten Titel, bis das Plugin es erneut anmeldet. Kein Constraint und kein Job im Core bemerkt das; ein Test des Plugins muss es zeigen.
