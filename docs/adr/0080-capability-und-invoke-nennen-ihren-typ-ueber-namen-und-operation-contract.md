# `capability` und `invoke` nennen ihren Typ: über den Namen und über einen Operation-Contract

Zwei Einstiege des SDK gaben einem Plugin `unknown`: `ctx.capability(name)` in `activate` und `ctx.invoke(operation, …)` in Jobs und Event-Handlern (ADR-0030). Wer den Wert nutzte, engte ihn von Hand ein oder prüfte ihn mit einem eigenen Schema, und ein falscher Name oder eine falsche Eingabe fiel erst zur Laufzeit auf. Der Audit der Code-Regeln hält das als TYPE-21 fest; `defineServiceContract<Service>` aus demselben Befund trägt seinen Typ schon (ADR-0045). Engere Typen dürfen in die öffentliche API des SDK (DEC-3).

## Entscheidung

**`Capabilities` nennt je Name, was `capability` liefert.** Der Typ steht in `@workbench/sdk` und bildet die Namen ab, die der Core anbietet: `database` auf `DatabaseCapability`, `secrets` auf `undefined`, und die beiden Familien als Template-Literal-Schlüssel, `exec:<name>` auf `undefined` und `event:<plugin>.<Event>` auf `EventSubscriptionCapability`. `execCapability()` und `eventSubscriptionCapability()` geben ihren Namen deshalb als `` `exec:${string}` `` und `` `event:${string}` `` zurück statt als `string`. `ctx.capability("database").schema` kompiliert ohne Einengen.

**Ein Name, den das SDK nicht kennt, bleibt `unknown`.** `capability` hat eine zweite Signatur `(name: string): unknown`. Jeder bestehende Aufruf kompiliert weiter, und eine Instanz kann über `capabilityProviders` des Kernels eigene Capabilities anbieten, ohne dass das SDK sie kennt.

**Ein Operation-Contract trägt Name und Schemas einer Operation.** `defineOperationContract(plugin, operation)` nimmt die Plugin-ID und die Operation-Definition, oder nur `name`, `input` und `output`, und gibt `{ operation, input, output }` zurück, mit dem Namen als `<plugin>.<name>`. `ctx.invoke(contract, { workspace, input })` nimmt die Eingabe im Typ der Operation und löst mit dem Typ ihrer Ausgabe auf. Ein Plugin, das eine Operation anderen Plugins zum Aufruf anbietet, stellt den Operation-Contract in seinen Contract, wie eine Event-Definition.

**Der Typ der Ausgabe kommt aus einer Prüfung, nicht aus einer Behauptung.** Der Core validiert die Ausgabe gegen das Ausgabe-Schema des Operation-Contracts und gibt den validierten Wert zurück. Passt sie nicht, wirft `invoke` einen `UnexpectedOperationOutputError` mit `operation`. Das geschieht, wenn der Operation-Contract von einer anderen Version der Operation stammt als die aktive.

**`invoke` mit einem Namen bleibt.** `ctx.invoke("acme/ledger.closeBooks", …)` löst weiter mit `unknown` auf und prüft nichts ein zweites Mal. `UndeclaredCapabilityError` und `InvokedOperationFailedError` sind unverändert.

## Erwogen und verworfen

- **Ein typisiertes Token je Capability** (`ctx.capability(DATABASE)` mit `DATABASE: Capability<DatabaseCapability>`). Ein Token, das zugleich der String im Manifest ist, wäre ein String mit Phantomtyp und entstünde nur durch einen Cast; ein Token als Objekt trennte den Namen im Manifest vom Namen im Aufruf und bräuchte für jedes Event und jedes Binary ein eigenes Token. Die Abbildung über den Namen braucht keinen neuen Wert: Der Autor schreibt denselben Aufruf wie bisher.
- **`capability` ohne die Signatur für `string`.** Ein vertippter Name wäre dann am Aufruf selbst ein Compiler-Fehler. Aber jeder Aufruf mit einem `string` bräche, und eine Capability, die nur eine Instanz anbietet, bräuchte eine Erweiterung des Typs im SDK. Mit der zweiten Signatur ist ein vertippter Name `unknown`, und der Fehler steht eine Stelle weiter, am ersten Zugriff auf den Wert.
- **Eine Registry von Namen auf Ein- und Ausgabetyp, die Plugins erweitern** (`interface Operations`, per `declare module` ergänzt). Der Aufruf bliebe `ctx.invoke("acme/notes.createNote", …)`. Aber der Typ stünde neben dem Schema der Operation als zweite Quelle, die niemand gegen die erste prüft, die Erweiterung wirkte global auf jedes Plugin im selben Programm, und der Core hätte zur Laufzeit nichts, woran er die Ausgabe prüfen könnte: Der Typ wäre eine Behauptung.
- **Ein Operation-Contract als Phantomtyp ohne Schemas**, wie der Service-Contract. Er käme ohne Schema im Contract aus, aber die Ausgabe wäre wieder nur behauptet. Ein Service ist ein Objekt im selben Prozess, das der Compiler gegen den Contract prüft; die Ausgabe einer Operation ist ein Wert, den erst die Laufzeit kennt.
- **Eine Funktion des SDK statt einer zweiten Signatur** (`invokeOperation(ctx, contract, …)`). Sie ließe `OperationInvoker` unverändert und bräuchte im Core keine Überladung. Aber der Autor hätte zwei Wege, eine Operation aufzurufen, an zwei Stellen dokumentiert; der eine Einstieg `ctx.invoke` verbirgt mehr.

## Folgen

- Im Kernel und im Invoker des Cores steht je eine überladene Funktion. Ihre Implementierung prüft der Compiler nicht gegen die einzelnen Signaturen: Dass der Kernel unter `database` wirklich eine `DatabaseCapability` ablegt, halten die Tests des Kernels fest, nicht der Typ. Beim Invoker ist der Weg über den Operation-Contract eine eigene, generische Funktion, deren Rückgabe aus der Validierung stammt; ungeprüft bleibt nur die Verzweigung zwischen Name und Operation-Contract.
- Die Ausgabe wird zweimal validiert, von der Pipeline gegen das Schema der Operation und vom Invoker gegen das des Operation-Contracts. Stammen beide aus derselben Definition, ist das zweite Mal überflüssig, aber billig.
- Ein `UnexpectedOperationOutputError` kommt, nachdem die Operation gelaufen ist. Ihr Savepoint ist dann schon freigegeben: Fängt der Job oder Handler den Fehler, bleibt, was sie schrieb. Fängt er ihn nicht, scheitert der Versuch mit `run_threw` oder `handler_threw` und wird wie jeder andere wiederholt, obwohl eine Wiederholung nichts ändert, solange die Versionen nicht zusammenpassen.
- Der Typ der Eingabe ist der Typ nach der Validierung (`Schema<Input>`). Bei einem Schema mit Defaults oder Transformationen verlangt `invoke` mit Operation-Contract deshalb den validierten Wert, wo die Pipeline auch den rohen annähme.
- Ein Test, der `OperationInvoker` oder `PluginContext` selbst nachbaut, braucht nun eine überladene Funktion. Im Repository gibt es keinen.
- `PluginManifest.capabilities` bleibt `readonly string[]`: Ein vertippter Name im Manifest ist weiter ein Ladefehler, kein Compiler-Fehler.
