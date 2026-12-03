# Services und Extension Points stehen in der Plugin-Definition, der Kernel prüft Beiträge beim Start gegen das Schema des deklarierenden Plugins

Stories 34 und 35 verlangen (#37), dass Plugins einander Services über ihren Contract anbieten, ein Service-Contract mehrere Implementierungen zugleich haben kann (etwa ein `IssueProvider` je Forge) und Plugins Extension Points mit Schema anbieten, deren Beiträge das anbietende Plugin prüft. Ein schemawidriger Beitrag soll beim Laden abgelehnt werden, ohne das beitragende Plugin zu verwerfen; ein Beitrag zu einem Extension Point eines nicht aktiven Plugins entfällt ohne Ladefehler. Plugins importieren voneinander nur den Contract (ADR-0004).

## Services: `services` in der Definition, abgerufen über `ctx.services(contract)`

Ein Service-Contract ist ein Wert im Contract des Plugins, dem er gehört: `defineServiceContract<NoteTitles>({ plugin: "workbench/reference", name: "NoteTitles" })`. Er trägt nur Plugin-ID und Namen, den Typ des Services nur für TypeScript. Ein Plugin bietet einen Service an, indem es in `definePlugin({ services: [implementService(contract, implementation)] })` den Contract und ein Objekt nennt; der Contract darf einem anderen Plugin gehören, das dafür nicht aktiv sein muss. Der Kernel prüft beim Laden die Form (`invalid_manifest`): Plugin-ID und Name in PascalCase, ein Objekt als Implementierung, jeder Contract höchstens einmal je Plugin.

Eine Operation ruft mit `ctx.services(contract)` die Services aller aktiven Plugins zu diesem Contract ab, jeden mit der Plugin-ID seines Plugins, nach Plugin-ID geordnet; ohne einen ist die Liste leer. Wer einen Service nutzt, braucht dafür kein `requires`: Er entscheidet selbst, was er ohne ihn tut. Ein Service ist ein Objekt im Prozess, kein Aufruf über den Core; er läuft ohne eigene Transaktion und ohne `ctx`, liest also keine Daten seines Plugins (ADR-0003).

Den Typ der Implementierung prüft zur Laufzeit niemand, nur TypeScript beim anbietenden Plugin; dass beide Seiten denselben Contract meinen, sichern sein Name und die SemVer-Version des Contracts (ADR-0004). Der Core engt die abgelegte Implementierung per Typ-Prädikat auf den Typ des Contracts ein, dessen Name er gerade verglichen hat, statt mit einer Assertion.

Erwogen wurden:

- Services in `activate` über `ctx` registrieren. Dann hinge, was ein Plugin sieht, von der Reihenfolge der Aktivierung ab, ein Fehler fiele erst dort auf, und ADR-0010 hat Operationen aus denselben Gründen in die Definition gelegt.
- Ein `get(contract)`, das genau eine Implementierung liefert. Das verfehlt den Fall mehrerer Forges; wer eine bestimmte will, wählt sie in der Liste nach Plugin-ID.
- Services als Aufruf über den Core mit eigener Transaktion im Schema des anbietenden Plugins. Das brächte Datenzugriff, aber auch geschachtelte Transaktionen, Fristen und eine zweite Aufrufart neben Operationen; ohne Anwendungsfall ist das spekulativ. Daten eines anderen Plugins kommen weiter über Events oder dessen Operationen.
- Services in `activate` an die Plugins aus `requires` übergeben. Das zwänge jeden Nutzer zu `requires` und schlösse ein Plugin aus, das ohne den Service auskommt.

## Extension Points: `extensionPoints` beim deklarierenden, `contributions` beim beitragenden Plugin

Ein Extension Point ist ein Wert im Contract des deklarierenden Plugins: `defineExtensionPoint({ plugin, name, schema })` mit einem Schlüssel in camelCase und einem Standard Schema (ADR-0010). Das Plugin nennt ihn in `extensionPoints`, ein anderes leistet ihm in `contributions` mit `contribute(extensionPoint, value)` einen Beitrag. Ein Extension Point mit fremder Plugin-ID, ohne Schema oder doppelt, und ein Beitrag, der keinen Extension Point nennt, machen das jeweilige Plugin ungültig (`invalid_manifest`).

Nach der Aktivierung aller Plugins ordnet der Kernel jeden Beitrag der aktiven Plugins zu und prüft ihn mit dem Schema aus der Definition des **deklarierenden** Plugins, nicht mit der Kopie im Contract, die das beitragende Plugin importiert hat; beide können verschiedene Versionen sein. Jeder Beitrag endet in genau einem Zustand:

- angenommen: Der Kernel hält die Ausgabe des Schemas fest und wendet es nie ein zweites Mal an. Das deklarierende Plugin liest ihn in einer Operation mit `ctx.contributionsTo(extensionPoint)`, wobei `extensionPoint` dasselbe Objekt sein muss wie in `extensionPoints`, damit die Ausgabe den Typ seines Schemas hat. Er kommt mit der Plugin-ID des beitragenden Plugins, nach ihr und dann nach der Reihenfolge in `contributions` geordnet. Nur das deklarierende Plugin darf das; ein anderes erhält `UndeclaredExtensionPointError`, wie `readSetting` für ein fremdes Setting.
- abgelehnt: Das Schema nimmt ihn nicht an oder wirft. Das Log nennt ihn als Fehler `contribution rejected` mit `plugin`, `extensionPoint`, `reason: "invalid_contribution"` und `detail` samt der Mängel. Prüft das Schema, Code des deklarierenden Plugins, nicht innerhalb von `PLUGIN_HOOK_TIMEOUT_MS`, gilt dieselbe Frist wie für `activate`, und der Beitrag wird mit `reason: "contribution_timed_out"` abgelehnt, statt den Start aufzuhalten. Das beitragende Plugin bleibt aktiv, seine übrigen Beiträge bleiben angenommen.
- entfallen: Das deklarierende Plugin ist nicht aktiv (`reason: "plugin_not_active"`, Info) oder deklariert diesen Extension Point nicht (`reason: "undeclared_extension_point"`, Warnung wie `subscribed event not declared`). Das Log nennt ihn als `contribution dropped`.

Erwogen wurden:

- Ein abgelehnter Beitrag als Ladefehler. Ein Ladefehler heißt, dass das Plugin nicht geladen wurde (GLOSSARY), und `plugins started` zählte es unter `notLoaded`. Der Beitrag ist kleiner als das Plugin, wie ein einzelnes Event-Abo ohne Event.
- Das ganze beitragende Plugin bei einem schemawidrigen Beitrag als `invalid_manifest` verwerfen. Das verbietet das Ticket, und ein Plugin fiele aus, weil ein anderes sein Schema verschärft hat.
- Beiträge erst beim Lesen prüfen. Ein Fehler fiele erst auf, wenn eine Operation den Extension Point liest, und nicht beim Start.
- Das beitragende Plugin prüfen lassen, mit dem Schema aus seiner Kopie des Contracts. Dann entschiede die Version des Beitragenden, was der Deklarierende annimmt.
- Ein Hook im deklarierenden Plugin, den der Kernel je Beitrag aufruft. Das gäbe Plugins Code im Start der anderen und eine weitere Frist, ohne dass ein Schema nicht reichte.

## `workbench/reference` und `workbench/tasks` als Vorführung

`workbench/reference` deklariert den Extension Point `noteTemplates` (Vorlagen für Notizen mit Schlüssel und Titel), liest ihn in der Query `listNoteTemplates` und bietet den Service `NoteTitles` an, der einen Titel nach den Regeln einer Notiz bildet. `workbench/tasks` leistet einen Beitrag zu `noteTemplates` und nutzt `NoteTitles` in der Query `suggestNoteTitle`, nur über `@workbench/plugin-reference/contract` und ohne `requires`: Ist `workbench/reference` nicht aktiv, entfällt der Beitrag und `suggestNoteTitle` antwortet mit `null`.

## Consequences

- `OperationContext` erhält `services` und `contributionsTo`; Event-Handler und Jobs erreichen beides über die Operationen, die sie aufrufen (ADR-0030). `PluginContext` in `activate` erhält nichts davon.
- Ein Plugin, das den Contract eines anderen importiert, nennt dessen Paket in seinen `dependencies` (`workspace:*`).
- Was ein Extension Point annimmt, ist Teil des Contracts seines Plugins: Ein strengeres Schema ist ein Breaking Change für Beitragende, ihre Beiträge entfallen dann beim Start mit `contribution rejected`.
- Ein Service mit Zugriff auf die Daten seines Plugins braucht eine eigene Entscheidung.
