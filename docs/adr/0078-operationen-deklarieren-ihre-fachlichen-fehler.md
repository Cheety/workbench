# Operationen deklarieren ihre fachlichen Fehler, und sie bleiben Exceptions

Eine Operation meldet einen fachlichen Fehler, indem `execute` einen `OperationError` mit Art, Code und Meldung wirft (ADR-0013, ADR-0030). Der Aufrufer erhält den Code als `<plugin>.<code>` oder `core.<code>`. Welche Codes eine Operation kennt, stand bisher nur in ihrem Code: Das OpenAPI-Dokument nannte je Operation nur die Codes, mit denen die Pipeline einen Aufruf verweigert, und ein Client führte die Codes als Strings in einem `Record<string, …>` nach, ohne dass ein neuer Code der Operation ihm auffiel. Der Audit der Code-Regeln hält das als ERR-20 fest und fragt, ob fachliche Fehler deshalb Rückgabewerte werden sollen.

## Entscheidung

**Fachliche Fehler bleiben Exceptions.** Der Wurf in `execute` ist der Rollback: Die Pipeline führt `execute` in `sql.begin` aus, und nur eine Exception rollt die Transaktion samt publizierter Events, eingereihter Jobs und angemeldeter Objekte zurück. `invoke` aus Jobs und Handlern (ADR-0030), Secrets (ADR-0046) und `exec` (ADR-0047) melden ihr Scheitern ebenso.

**Eine Operation deklariert ihre Codes additiv im optionalen Feld `errors`.** Es ist ein Record vom Code auf `{ kind, description }`. `defineOperationErrors` aus `@workbench/sdk` gibt ihn unverändert zurück und erhält die Codes als Literal-Typen. Ohne `errors` ist über die Fehler einer Operation nichts gesagt; bestehende Plugins bleiben gültig. Eine Deklaration, die kein solcher Record ist, deren Code nicht das Format eines Codes hat, deren Art unbekannt oder deren Beschreibung leer ist, ist ein Ladefehler (`invalid_manifest`), bei einer Operation des Cores ein Fehler beim Start.

**Das OpenAPI-Dokument nennt die deklarierten Codes.** Sie stehen unter dem Status ihrer Art im `enum` von `code`, nach den Codes eines verweigerten Aufrufs, mit ihrer Beschreibung in `description`.

**Ein Client entscheidet über jeden deklarierten Code.** `OperationProblemCode<Besitzer, typeof errors>` ist die Vereinigung der Codes, wie der Aufrufer sie erhält. Ein `Record` über diesen Typ übersetzt nicht, solange ihm ein deklarierter Code fehlt. Die Deklarationen der Operationen des Cores, die die Plugin-Verwaltung der Shell deutet, stehen in `plugin-problems.ts`, das Server und Client lesen.

**Ein nicht deklarierter Code wird beantwortet wie bisher, und das Log warnt.** Wirft eine Operation mit `errors` einen `OperationError`, dessen Code sie nicht deklariert oder dessen Art von der deklarierten abweicht, erhält der Aufrufer Code, Art und Meldung unverändert. Das Log nennt ihn als Warnung `operation answered an undeclared error`. Eine Operation ohne `errors` warnt nie.

## Erwogen und verworfen

- **`Result`-Rückgaben statt Exceptions.** Der Compiler zwänge jeden Aufrufer, den Fehlerfall zu behandeln. Aber eine zurückgegebene Ablehnung rollt nichts zurück: Die Pipeline müsste jeden Rückgabewert deuten und selbst abbrechen, und jede Hilfsfunktion zwischen `execute` und der Stelle, die den Fehler erkennt, müsste ihn durchreichen. Jedes bestehende Plugin bräche.
- **Eine Liste der Codes (`errors: ["label_in_use"]`).** Sie ist kürzer und reicht für den Typ des Clients. Aber ohne Art kennt das OpenAPI-Dokument den Status eines Codes nicht und könnte alle nur unter einem gemeinsamen Eintrag ohne Status nennen, und ohne Beschreibung erfährt ein Leser des Vertrags nur den Namen. Die Art in der Deklaration lässt die Pipeline außerdem bemerken, wenn derselbe Code mit einer anderen Art geworfen wird.
- **Ein nicht deklarierter Code scheitert mit `internal_error`.** Das machte die Deklaration vollständig. Aber ein Aufrufer, der bisher eine genaue Ablehnung mit Status 409 erhielt, bekäme für einen Fehler der Deklaration einen 500 ohne Grund; ein vergessener Eintrag würde zum Ausfall. Die Warnung zeigt denselben Mangel, ohne dass der Aufrufer ihn trägt.
- **Die Codes aus dem Code der Operation ableiten.** Ein Wurf kann in einer Hilfsfunktion stehen oder seinen Code berechnen; eine statische Analyse fände ihn nicht verlässlich, und die Regeln verlangen explizite Deklaration statt Konvention.
- **`errors` als Pflichtfeld.** Jede Operation ohne fachliche Fehler müsste `{}` schreiben, und jedes bestehende Plugin würde ungültig. Öffentliche Schnittstellen wachsen additiv.

## Folgen

- Die Deklaration und der Wurf sind zwei Stellen. Dass sie zusammenpassen, prüft kein Compiler, nur die Warnung im Log zur Laufzeit. Ein deklarierter Code, den die Operation nie wirft, fällt nicht auf.
- Die Art steht in der Deklaration und im Wurf. Ein Helfer, der einen `OperationError` aus der Deklaration erzeugt, höbe das auf und kann additiv folgen.
- `listOperations` und die MCP-Tools nennen die deklarierten Codes noch nicht; nur das OpenAPI-Dokument tut es.
- Operationen des Cores, die ihre Codes aus einer Tabelle berechnen (installieren, aktualisieren, Quellen), deklarieren die Codes der Tabelle als eigenen Record in `plugin-problems.ts`. Die Tabelle vom Grund auf den Code ist auf dessen Schlüssel typisiert: Ein Grund ohne deklarierten Code übersetzt nicht.
- Die Warnung ist ein neuer Log-Eintrag, den ein Betreiber sehen kann, wenn ein Plugin seine Deklaration nicht pflegt.
