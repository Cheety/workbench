# Fehlt ein Chunk nach einem Release, bietet die Shell Neuladen an

Ein Tab, der über ein Release offen bleibt, kennt die Chunk-Pfade aus dem `GET /api/plugins` seines Starts. Hat ein Plugin inzwischen ein anderes Artefakt, liefert die Instanz den alten Chunk nicht mehr (ADR-0059, ADR-0061), und das Laden scheitert. Bisher zeigte die Shell dann „Das Plugin konnte nicht geladen werden.“ wie bei jedem anderen Ladefehler, obwohl nur ein Neuladen hilft (#125, Befund F1 aus #114).

## Entscheidung

**Alte Chunks werden nicht aufbewahrt.** Die Instanz liefert nur die Chunks der Artefakte, die sie kennt. Stattdessen bietet die Shell an der Stelle der View, des Beitrags oder des Layouts „Die Workbench wurde aktualisiert. Lade die Seite neu, um dieses Plugin zu laden.“ mit der Schaltfläche „Neu laden“ an; sie lädt die Seite neu und damit den Katalog des neuen Release. Entschieden vom Nutzer am 2026-12-08.

**Fehlen per Nachfrage erkennen.** Ein gescheitertes `import()` nennt keinen HTTP-Status, und ein fehlender Chunk sieht im Browser aus wie ein Netzfehler. Scheitert das Laden, fragt `PluginChunks` deshalb per `HEAD` mit `cache: "no-store"` bei der Instanz nach; der Service Worker lässt `HEAD` unberührt ans Netz. Nur 404 gilt als fehlender Chunk (`missing`); solange die Instanz nicht gestartet ist, kennt sie ihre Chunks noch nicht und antwortet unter `/plugins/` deshalb mit 503 statt 404. Scheitert auch die Nachfrage, etwa ohne Netz, oder liefert die Instanz den Chunk, bleibt es ein Ladefehler (`failed`) mit dem bisherigen Hinweis; ebenso, wenn der Chunk lädt, aber keinen gültigen Client-Teil exportiert. Ein fehlender Chunk ist kein Defekt und geht nicht an `reportError`.

## Erwogen und verworfen

- **Chunks früherer Artefakte aufbewahren.** Hielte alte Tabs lauffähig, aber gegen eine Instanz, deren Server-Teil schon neu ist; Operationen und Contracts passten nicht mehr zum Client. Dazu Aufbewahrung und Aufräumen alter Artefakte. Vom Nutzer verworfen.
- **Automatisch neu laden.** Verwirft ungespeicherte Eingaben in anderen Views ohne Rückfrage.
- **Release-Hash der Shell vergleichen** (etwa über den Service Worker oder einen Header). Sagt, dass sich etwas geändert hat, nicht, ob gerade dieser Chunk fehlt; ein Plugin ohne neues Artefakt liefe weiter, und ohne Service Worker (HTTP) fehlte das Signal.
- **Fehlermeldung des Browsers auswerten.** Text und Typ des Fehlers von `import()` unterscheiden sich je Browser und unterscheiden 404 nicht von einem Netzfehler.

## Folgen

- Jeder gescheiterte Chunk kostet eine zusätzliche `HEAD`-Anfrage.
- Ein Command hat keinen eigenen Platz im Layout; fehlt sein Chunk, nennt die Statusmeldung der Commands das Command vor demselben Hinweis und bietet daneben dieselbe Schaltfläche „Neu laden“ an (#169).
