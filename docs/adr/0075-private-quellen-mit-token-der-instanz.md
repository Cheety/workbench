# Private Quellen mit einem Token der Instanz

Bisher holte die Instanz jede Quelle und jedes Artefakt ohne Zugangsdaten (#90, #91). Ein Herausgeber, der seine Plugins in einem privaten Release eines Forges anbietet, ließ sich nicht hinzufügen. #96 verlangt Quellen mit einem Token, das nie in Logs, Audit-Einträgen oder Fehlermeldungen erscheint und nicht an fremde Hosts geht, auch nicht über eine Weiterleitung. Zugleich waren Weiterleitungen im Client der Quellen bisher ungetestet (#148).

## Entscheidung

**Eine eigene Operation `core.addPrivateSource`.** Eingabe `url` und `token`, Ausgabe wie `core.addSource`. Sie holt die Quelle mit dem Token und speichert sie nur, wenn das gelingt. Sie nimmt keinen Idempotency-Key an, wie `core.setPersonalSecret`, damit kein Hash einer Eingabe mit dem Token gespeichert wird.

**Das Token ist ein Secret der Instanz.** Der Core legt es mit den bestehenden Mitteln aus ADR-0046 in `core.secrets` ab, im Scope `instance` und unter dem Namen `core.source.<Herausgeber>`. Es ist also mit AES-256-GCM unter `SECRETS_KEY` verschlüsselt und an Scope, Halter und Namen gebunden. `core.plugin_sources.token_secret` nennt diesen Namen (Migration `0072`): Die Verbindung zwischen Quelle und Secret steht ausdrücklich in einer Spalte und folgt nicht nur aus einer Namenskonvention. Die Spalte ist eindeutig und auf das Präfix `core.source.` beschränkt. Für die Instanz gilt dieselbe Obergrenze von 100 Secrets wie für einen Akteur; ist sie erreicht, scheitert die Operation mit `core.too_many_secrets`. `core.removeSource` löscht das Secret mit der Quelle.

**Das Token geht nur an den Ursprung der Quelle.** Der Client der Quellen bekommt je Abruf ein `SourceToken`, also Ursprung und Secret, und folgt Weiterleitungen selbst (`redirect: "manual"`, höchstens 5). Er sendet `Authorization: Bearer …` nur, solange die Anfrage beim Ursprung des Tokens bleibt. Verlässt eine Weiterleitung den Ursprung, verwirft er das Token für den Rest der Kette, auch wenn eine spätere Weiterleitung zurückführt. Ein Artefakt bekommt das Token also nur, wenn es unter demselben Ursprung liegt. Mehr als 5 Weiterleitungen und ein Ziel, das nicht HTTP oder HTTPS ist, meldet er als `not_served`. `core.changeSourceUrl` behält das gespeicherte Token und sendet es nur, wenn die neue URL denselben Ursprung hat wie die gespeicherte. Bei einem anderen Ursprung holt es die neue URL ohne Token und löscht das Token in derselben Transaktion wie die Änderung der URL; ob der Ursprung derselbe ist, entscheidet es gegen die URL, die beim Speichern in der Datenbank steht. Sonst erhielte, wer die URL ändern darf, das Token an einem Server seiner Wahl.

**Ohne gültiges Token ist eine Quelle nicht ausgeliefert.** 401 und 403 sind wie jeder andere Status außer 2xx und 5xx `core.source_not_served`. Ein eigener Code hätte Betreibern wenig mehr gesagt als `detail`, das den Status ohnehin nennt.

**Das Token verlässt den Core nur im Header.** Es ist durchgehend ein `Secret` (`[redacted]` in `String` und JSON) und wird nur beim Senden mit `reveal()` geöffnet. Die Eingabe-Prüfung nennt es nicht, `detail` nennt URL und Status, und Audit-Einträge nennen Herausgeber und URL. `core.listSources` meldet nur `hasToken`. Ein Test schickt Abrufe mit falschem Token, Fehlern, Weiterleitungen, Jobs und Entfernen durch und prüft, dass das Token in keinem Log-Eintrag, keinem Audit-Eintrag und keiner Antwort steht.

## Erwogen und verworfen

- **`core.changeSourceUrl` sendet das Token an den Ursprung der neuen URL.** Dann ginge das Token an jeden Server, auf den ein Instanz-Admin die URL zeigt, auch an einen fremden. Ein Token für einen neuen Ursprung gibt man ausdrücklich ein.
- **Ein optionales `token` in `core.changeSourceUrl`.** Dann speicherte der Idempotency-Key einen Hash einer Eingabe mit Token, wie bei `core.addSource`.
- **Ein optionales `token` in `core.addSource`.** Dann speicherte der Idempotency-Key einen Hash einer Eingabe, die das Token enthält, oder `core.addSource` verlöre den Idempotency-Key für alle Quellen. Zwei Operationen halten beide Fälle sauber.
- **Ein eigenes, verschlüsseltes Feld in `core.plugin_sources`.** Das wäre eine zweite Stelle mit eigener Verschlüsselung neben `core.secrets`. #96 verlangt die bestehenden Secrets der Instanz.
- **Das Secret nur über den Namen `core.source.<Herausgeber>` finden.** Das wäre eine Verdrahtung über eine Namenskonvention. Die Spalte macht die Zuordnung sichtbar und erlaubt eine Prüfung per Constraint.
- **Weiterleitungen `fetch` überlassen.** Bun entfernt `Authorization` bei einer Weiterleitung auf einen anderen Ursprung heute selbst. Die Zusage hinge dann aber an einer Laufzeit, deren Verhalten wir nicht festlegen. Wer selbst folgt, kann die Obergrenze, das Verwerfen für die ganze Kette und die erlaubten Schemas testen.
- **Ein eigener Code für 401 und 403.** Das wäre eine weitere öffentliche Unterscheidung ohne eigene Reaktion des Clients. Sie lässt sich später additiv ergänzen.

## Folgen

- Ein Plugin mit der Capability `secrets` kann das Token wie jedes Secret der Instanz lesen (`ctx.findSecret("instance", "core.source.<Herausgeber>")`). Das entspricht ADR-0046 und ADR-0070: Ein Plugin mit dieser Capability ist voll vertraut.
- Zieht eine private Quelle auf einen anderen Ursprung um, verliert sie ihr Token und wird öffentlich abgerufen. Braucht der neue Ursprung ein Token, scheitert der Umzug mit `core.source_not_served`; dann entfernt man die Quelle und fügt sie mit `core.addPrivateSource` unter der neuen URL neu hinzu.
- Ein neues Token setzt man bisher nur, indem man die Quelle entfernt und neu hinzufügt. Die installierten Plugins bleiben dabei installiert (`hasNoMoreUpdates`, bis die Quelle zurück ist). Eine Operation zum Wechseln des Tokens ist ein Follow-up.
- Die Plugin-Verwaltung der Shell kann private Quellen noch nicht hinzufügen; HTTP-API, MCP und Kommandozeile können es.
- Fehlt das Secret einer Quelle, etwa nach einem manuellen Eingriff in die Datenbank, holt die Instanz die Quelle ohne Token. Die Quelle antwortet dann mit `core.source_not_served`.
- Wer `SECRETS_KEY` wechselt, kann die Tokens privater Quellen nicht mehr öffnen, wie jedes andere Secret. Die Prüfung auf Updates meldet eine solche Quelle mit `core.source_not_served`, ohne sie abzurufen, und prüft die übrigen Quellen weiter. Ebenso scheitern Installation, Update und eine Änderung der URL innerhalb desselben Ursprungs mit `core.source_not_served`, ohne die Quelle abzurufen. Eine Änderung der URL auf einen anderen Ursprung braucht das Token nicht; sie gelingt und entfernt es.
