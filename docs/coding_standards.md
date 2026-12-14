# Coding-Standards

Die Ermessensfragen, die keine Prüfung entscheidet. Alles Mechanische prüft `bun run check` (Biome, knip, `tsc`, Tests, Architekturtests); das Verhalten der Instanz beschreibt die [README](../README.md), die Entscheidungen stehen in [adr/](adr/).

## Prüfungen

- `bun run check` wird grün, indem der Code korrekt wird. Regeln in `biome.json`, die GritQL-Plugins unter `lint/`, Flags in `tsconfig.json`, die Architekturtests in `packages/architecture` und die Tests selbst bleiben, wie sie sind. Muss eine Regel sich ändern, geschieht das in einem eigenen Commit mit Begründung und nach Rückfrage. Eine Warnung von Biome lässt das Gate scheitern wie ein Fehler (`biome ci --error-on-warnings`). Einen Export, den knip als ungenutzt meldet, löst man durch Entfernen von `export` oder des Codes, nicht durch einen Eintrag in `knip.json`; dort stehen nur Einstiegspunkte (ADR-0082).
- Ein Biome-Update ist ein eigener Commit: die Version in `package.json` und das `$schema` in `biome.json` gemeinsam anheben, `bunx biome migrate --write` ausführen, die `nursery`-Regeln im Changelog prüfen und das Gate grün sehen; der Architekturtest `biome-version.ts` hält beide gleich (ADR-0009).
- Strenger machen ist erwünscht: Wer ein fachliches Plugin anlegt, trägt dessen Kernbegriffe in Einzahl und Mehrzahl in `packages/architecture/src/domain-language.ts` ein (ADR-0009).
- Wer denselben Fehler zum zweiten Mal korrigiert, bei einem Menschen oder einem Agenten, macht daraus eine Prüfung (Biome-Regel, Architekturtest, Typ) statt eines weiteren Satzes in dieser Datei. Die Meldung der Prüfung nennt den richtigen Weg.

## Namen

- Begriffe kommen aus [GLOSSARY.md](../GLOSSARY.md), in Code, Tests, Logs, Issues und Commits gleich. Ein Wort unter _Avoid_ ist ein Synonym, das der Begriff ersetzt: Plugin statt Modul, Capability statt Permission, Instanz statt Server. Ein Begriff, der fehlt, wird zuerst im Glossar geklärt (Skill `domain-modeling`), dann benutzt. Zwei Wörter für dasselbe liest der Nächste als zwei Dinge, und eine Suche nach dem Begriff findet nur die Hälfte der Stellen.
- Bezeichner sind englisch, Doku, ADRs und Glossar deutsch. Dateinamen stehen in kebab-case (`plugin-id.ts`); Biome lehnt andere ab.
- Eine Datei und ein Verzeichnis heißen nach dem einen Konzept, das sie enthalten, nie `utils`, `helpers`, `common`, `shared` oder `misc`; ein Architekturtest prüft die Pfade unter `packages/` (ADR-0009).
- Tests heißen nach dem Verhalten, als englischer Satz, den `describe` und `test` zusammen bilden: `describe("imports between plugins")` + `test("rejects an import from the inside of a foreign plugin")`.

## Grenzen

- Core und SDK kennen keine Fachsprache der Plugins und importieren kein Plugin-Paket (ADR-0004, ADR-0007). Fachliche Funktion kommt als Plugin; der Workspace ist die einzige Ausnahme (ADR-0002).
- Ein Plugin importiert `@workbench/core` nur in seinen Tests (`@workbench/core/testing`); produktiv erreicht es die Instanz über `@workbench/sdk`. Ein Architekturtest prüft es (ADR-0009).
- Ein Plugin importiert aus einem anderen nur `<Paket>/contract`. Der Contract enthält Typen, Schemas, Event-Definitionen und Werte-Typen, kein Verhalten.
- Ein Plugin nennt `defineEvent` nur in Dateien seines Contracts, Tests ausgenommen; der Architekturtest sucht den Namen im Quelltext, auch in Kommentaren und Strings (ADR-0009).
- Ein Plugin liest und schreibt nur sein eigenes Schema `plugin_<herausgeber>__<name>` (ADR-0003, ADR-0043). Fremde Daten kommen über den Contract oder ein eigenes, per Event gepflegtes Read Model.
- Im Core importiert die Shell (`packages/core/src/client`) von außerhalb nur, was beide Seiten ohne Code der Instanz teilen (Namen, Muster, Frames, Pfade), und die Instanz aus `client/` ebenso; die Dateien nennt `SHARED_CORE_FILES` in `packages/architecture/src/shell-boundary.ts`, ein Architekturtest prüft es (ADR-0077). Alles andere erreicht die Shell über eine Operation.
- Importe bilden keinen Zyklus, auch nicht über `import type`; Biome lehnt ihn ab. Brauchen zwei Dateien denselben Typ, steht er in der Datei, der das Konzept gehört, oder in einer eigenen, die nach ihm heißt und keine der beiden importiert (`operation-call.ts`, `api-request.ts`).
- Modulpfade stehen als einfaches String-Literal da; einen berechneten Import sieht kein Architekturtest.
- Ein Paket importiert ein anderes über dessen Namen (`@workbench/sdk`), nie über einen relativen Pfad in dessen `src`; Biome lehnt den Pfad ab.

## Typen

- Jedes `any` ist ein Leck: Es schaltet die Typprüfung für alles ab, was hindurchfließt. Eine bekannte Form bekommt einen benannten Typ, eine unbekannte `unknown` und wird eingeengt, ein Typparameter eine Schranke (`<T extends PluginDefinition>`). Fremde Werte (Umgebung, `package.json`, JSON) werden einmal am Rand eingeengt, etwa per zod wie in `config.ts`. Ein ausdrückliches `any` lehnt Biome ab (`noExplicitAny`).
- Eine Assertion (`as`, `x!`) ist ein verstecktes `any` und nirgends erlaubt. Ein Werte-Typ erhält seinen Brand vom Type Guard, der ihn prüft (`isSchemaName` in `schema-name.ts`), nicht von einem `as` nach der Prüfung; `as const` und `satisfies` sind keine Assertionen. Jedes `as` lehnt das Biome-Plugin `lint/no-type-assertion.grit` ab, ohne ausgenommene Datei.
- `@ts-expect-error` steht nur in einem Typtest, der zeigt, was nicht kompilieren darf, und nennt den erwarteten Fehler; `@ts-ignore` und `@ts-nocheck` stehen nirgends. Die Typtests nennt `packages/architecture/src/type-check-directives.ts` mit Grund, ein Architekturtest prüft es (ADR-0009).
- Eine Fallunterscheidung über eine Union nennt jedes Mitglied: als `Record<Union, …>` (wie `EXPECTATIONS` in `config.ts`) oder als `switch` ohne `default`. Ein neues Mitglied, etwa ein neuer Grund eines Ladefehlers, bricht dann `tsc`, bis jede Stelle entschieden hat, statt still im Rückfallzweig zu landen.
- Conditional Types (`T extends U ? X : Y`) und `infer` stehen nur in `packages/sdk`, das aus der Definition eines Plugins ableitet, was es von ihm verlangt; überall sonst wird ein Typ ausgeschrieben. Ein Architekturtest prüft es (ADR-0009).
- Optionale Parameter und Felder sind verdächtig: Wer sie weglässt, bekommt still ein Verhalten, das niemand gewählt hat. Ein Feld ist Pflicht, außer das Weglassen ist fachlich richtig. Ein Parameter ist im Produktivcode immer Pflicht: Was ein Aufrufer weglassen darf, wird ein optionales Feld eines Options-Objekts oder eine zweite Funktion mit eigenem Namen; einen Parameter mit `?` oder Default-Wert lehnt das Biome-Plugin `lint/no-optional-parameter.grit` außerhalb der Tests und von `testing/` ab.
- Ein Boolean-Parameter lässt eine Funktion zwei Dinge tun, und der Aufruf (`mark(sql, plugin, true)`) sagt nicht, welches: Daraus werden zwei Funktionen, eine benannte Union (`"active" | "inactive"`) oder eine benannte Option (`{ isLocked }`); jeden Parameter vom Typ `boolean` lehnt das Biome-Plugin `lint/no-boolean-parameter.grit` ab.

## Fehler

- Geworfen wird ein `Error` oder eine Unterklasse mit eigenem `name` (`InvalidSchemaNameError`), nie ein String oder Objekt; sonst fehlen Stacktrace und `instanceof`.
- Jedes Promise wird mit `await` erwartet, per `.catch` behandelt oder bewusst mit `void` als Fire-and-forget markiert (`void shutDownInstance(…)` im Signal-Handler). Eine `async`-Funktion geht nie an eine Stelle, die einen `void`-Callback erwartet (`forEach`, Event-Listener), weil dort niemand ihre Ablehnung fängt.
- Ein `catch` übersetzt den Fehler in ein Ergebnis (`{ reachable: false, reason }`, einen Ladefehler), loggt ihn mit `describeThrown()` oder wirft ihn weiter. Er fängt nur, was er erwartet, und wirft den Rest unverändert weiter (`main.ts`). Wirft er einen anderen Fehler, gibt er den gefangenen als `cause` mit: `new UnreachableInstanceError(path, { cause: error })`, oder über `causedBy` der Klasse (`OperationError.causedBy(…, error)`), wenn sie auch ohne gefangenen Fehler geworfen wird. Biome lehnt das `throw new` ohne `{ cause }` als zweites Argument ab (`useErrorCause`).

## Globale APIs

- Jede globale API hat einen Besitzer: `process.env` liest in der Instanz nur `config.ts` (in Tests `testing/postgres.ts`; außerhalb jeder Instanz die Prüfungen des Release-Workflows `packages/build/src/release/check-dependencies.ts` und `check-install.ts`), Uhr (`new Date()`, `Date.now()`) und Zufall (`Math.random`, auch IDs aus `crypto.randomUUID()` und Bytes aus `crypto.getRandomValues()` oder `randomBytes` aus `node:crypto`) erzeugt ein Einstiegspunkt wie `main.ts` und reicht sie als Parameter hinein, eine Frist, deren Ablauf ein Test steuern muss, kommt als `SetTimer` aus `hook-timeout.ts` herein, und statt `console` schreibt jeder über den `Logger`. So steuert ein Test Zeit, Zufall und Fristen, statt auf sie zu warten. Umgebung, Uhr, Zufall und Timer (`setTimeout`, `setInterval`) prüft ein Architekturtest; die Besitzer nennt `packages/architecture/src/global-apis.ts`, geduldete Ausnahmen mit Grund sein Test.

## Client

- Ein Effect (`useEffect`, `useLayoutEffect`) synchronisiert nur mit einem externen System: einem Abo, einer Sitzung, einem DOM-Listener. Abgeleitete Werte entstehen im Render, Folgen einer Nutzeraktion im Event-Handler, ein externer Store kommt über `useSyncExternalStore`, ein Dialog öffnet aus seinem Event. Ein nötiger Effect steckt in einem Hook, der nach dem System heißt, mit dem er synchronisiert (`useWindowKeyDown` in `client/use-window-key-down.ts`, `useChannelReconnects` in `client/use-channel-reconnects.ts`). Biome verbietet den Import außerhalb der Dateien, die der zweite `overrides`-Block von `biome.json` nennt: je Datei ein Hook, dessen Name sagt, womit er synchronisiert (Tasten und Online-Meldung des Fensters, Reconnects der Realtime-Verbindung, Sitzung, Layout, Theme, Chunk eines Layouts, Meldung an `reportError`, Regionen des Dockings); die Liste wächst nur nach Rückfrage. Den Umweg über einen Namespace-, Default- oder dynamischen Import von `react` lehnt `lint/no-react-effect-bypass.grit` überall ab.
- Daten der Instanz lädt der Client über ein `Loadable` aus `client/loadable.ts`, nicht in einem Effect: Es kennt seinen Ladeaufruf, lädt, sobald der erste Beobachter kommt, einmal für alle, die es zeigen, verwirft die Antwort eines überholten Ladens und meldet einen Defekt über `reportDefect`, bevor sein Zustand `failed` wird. Eine Komponente liest den Zustand (`loading`, `loaded`, `failed`) mit `useLoadable`; nach einer Änderung, die der Client geschickt hat, ruft der Event-Handler `invalidate()`, und der alte Wert bleibt stehen, bis die neue Antwort da ist. Ein `Loadable` gehört zu einer Sitzung und wird dort mit `useHeld` oder `useState` gehalten, wo alle sitzen, die es zeigen, nie auf Modulebene; je Schlüssel, etwa je Workspace, liefert `loadablesByKey` eines. Vorbilder: die persönlichen Einstellungen in `client/shell.tsx`, Kürzel und ausführbare Operationen in `client/command-center.tsx`. Kein `Loadable` ist, was eine Abfolge steuert statt einen Wert zu zeigen: die Prüfung der Sitzung (`client/use-session-check.ts`) und das Laden des Workspace-Layouts (`WorkspaceLayout`).
- Der Client-Code besteht `nursery/useReactCompiler`: keine Refs im Render lesen oder schreiben, kein `setState` synchron im Effect, `useMemo` nur mit Inline-Callback. Der Build lässt den React Compiler nicht laufen (ADR-0079); memoisiert wird von Hand und nur, wenn eine Referenz stabil sein muss oder eine Messung es verlangt.
- Ein Reducer bekommt Ereignisse, die nach dem heißen, was geschehen ist (`layoutLoaded`, `saveFailed`, `recordingStarted`), nicht Befehle wie `setStatus`: Was daraus folgt, entscheidet dann allein der Reducer, und sein Test liest sich als Ablauf. Vorbilder sind `LayoutEvent` in `client/workspace-layout.ts` und `ShortcutsDialogEvent` in `client/shortcuts-dialog.tsx`.
- Der Client deklariert das Schema der Antwort einer Core-Operation selbst, statt das der Instanz zu importieren. Jedes solche Schema steht als Paar mit der Operation und deren Output-Schema in `packages/core/src/client/core-answers.test.ts`: `tsc` scheitert, sobald die Instanz etwas antworten darf, das der Client nicht parst, und der Test, sobald die Operation ein anderes Output-Schema bekommt.
- Ein Ablehnungs-Callback im Client ruft zuerst `reportDefect(error, reportError)` aus `client/session.ts` und wechselt erst dann den Zustand (`client/use-session-check.ts`). `reportDefect` meldet alles außer den erwarteten Fehlern: einer Antwort außerhalb von 2xx, einer Instanz, die nicht antwortet, und einem Chunk, den die Instanz nicht mehr hat; ohne den Aufruf zeigt die Oberfläche nur „fehlgeschlagen“, und der Programmierfehler dahinter erreicht weder Konsole noch Fehlersammler. Das Biome-Plugin `lint/no-swallowed-rejection.grit` lehnt davon nur das `catch` ohne Bindung und `.catch(() => {})` ab, außerhalb von Tests.

## Kommentare

- Ein Kommentar sagt nur, was der Code nicht zeigen kann: warum, etwa eine Bedingung von Postgres. Was der Code tut, sagen seine Namen; Entscheidungen stehen in ADRs.

## Tests

- Zuerst der Test, der aus dem erwarteten Grund rot wird, dann der Code. Ein Test, der nie rot war, hat nicht gezeigt, dass er den Fehler bemerkt; scheitert er aus einem anderen Grund, etwa an einem Tippfehler im Import, prüft er noch nichts.
- Ein Test prüft, was ein Aufrufer sieht: Rückgabe, HTTP-Antwort, Log-Eintrag, Zustand in Postgres. Er bleibt grün, wenn sich nur die Implementierung ändert. Eigener Code läuft im Test echt, ersetzt wird nur ein fremdes System, durch einen Fake seines Contracts; `mock` und `spyOn` aus `bun:test` lehnt Biome ab.
- Postgres läuft echt, in der Hauptversion der Produktion: `createFreshDatabase()` lehnt einen Server anderer Hauptversion mit `UnsupportedPostgresVersionError` ab. Jeder Test, der eine Datenbank braucht, holt sich mit `createFreshDatabase()` aus `packages/core/src/testing/postgres.ts` eine eigene und räumt sie mit `drop()` ab. Brauchen mehrere Tests einer Datei dieselben teuren Daten, füllt `createDatabaseTemplate()` sie einmal, und jeder Test holt sich mit `createDatabase()` eine eigene Kopie davon. Ausfälle der Datenbank (verweigert, stumm, wieder da) stellt `PostgresGate` aus derselben Datei her, nicht ein Mock.
- Log-Einträge prüft `recordingLogger()` aus `packages/core/src/testing/recording-logger.ts`, mit fester Uhr: Er schreibt über den echten `Logger` und liefert die Einträge als Objekte, sodass ein Test Felder vergleicht, statt Zeilen der Standardausgabe zu durchsuchen, und `time` ist in jedem Lauf gleich.
- Jeder Test kann an einem plausiblen Fehler scheitern, den ein Aufrufer oder Betreiber bemerken würde. Lässt sich dieser Fehler nicht benennen, entfällt der Test.
- Tests verbinden sich nur mit Datenbanken aus `packages/core/src/testing/postgres.ts` (`TEST_DATABASE_URL` oder `createFreshDatabase()`), nie mit `DATABASE_URL`.
- Ein Test wartet auf einen Zustand, den er sehen kann (eine Antwort, einen Log-Eintrag, eine Zeile), nie eine Dauer ab. Ein Test, der nur mit mehr Zeit grün wird, zeigt einen Fehler im Code.
- Fixture-Plugins in Tests dürfen eigene Fachlichkeit haben; die Architekturtests nehmen Tests aus.

## Plugins

- Ein neues Plugin beginnt mit `bun run create-plugin --name <herausgeber>/<name>` und folgt im Aufbau `packages/plugin-reference` (Contract, Migrationen, `plugin.ts`, Client-Teil, Tests); so stimmen Paketname, Schema und Manifest von Anfang an überein.

## Betrieb

- Was ein Betreiber sieht, ist Vertrag: Log-Meldungen (`plugin not loaded`), Gründe (`unknown_plugin`, `migration_failed`), Umgebungsvariablen, Exit-Codes, Health-Endpunkte. Gründe sind stabile Wörter in snake_case, Meldungen kurze englische Sätze in Kleinschreibung. Wer eines davon hinzufügt oder ändert, aktualisiert die README im selben Commit.
- Konfiguration liest nur `packages/core/src/config.ts` aus der Umgebung, prüft sie beim Start und meldet die Variable, nie ihren Wert. Ein Secret ist ein `Secret` und gibt seinen Wert nur über `reveal()` heraus.
- Eine angewandte Migration wird nie geändert, umbenannt oder umsortiert; der Dateiname ist ihr Schlüssel (ADR-0008). Eine große Datenänderung gehört in einen Batch-Job, keine Anweisung darf 60 s überschreiten.

## Entscheidungen

- Eine Entscheidung mit erwogenen Alternativen (neue Abhängigkeit, neue Grenze, bewusste Abweichung von einer Regel) bekommt eine ADR unter `docs/adr/`, mit der nächsten freien Nummer und den verworfenen Optionen samt Grund.
