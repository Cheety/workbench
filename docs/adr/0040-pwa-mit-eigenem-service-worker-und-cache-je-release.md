# Die Shell ist eine PWA mit eigenem Service Worker, der nur die Dateien eines Releases cacht

Story 68 verlangt (#33), dass die Shell als PWA installierbar ist, ein Service Worker sie cacht und der Nutzer ohne Verbindung einen klaren Offline-Hinweis sieht; Bearbeiten ohne Netz ist ausgeschlossen. API-Antworten und personenbezogene Daten darf der Service Worker nicht cachen, und ein neues Release muss den Cache ersetzen.

## Service Worker

`bun run build` bündelt `packages/core/src/client/service-worker.ts` mit der Liste der Dateien des Releases zu `service-worker.js` neben `index.html` und schreibt das Web-App-Manifest `manifest.webmanifest` dazu; die Icons liegen als PNG unter `src/client/icons/` und landen mit dem Hash ihres Inhalts im Namen unter `assets/`. Die Instanz liefert Service Worker und Web-App-Manifest unter der Wurzel aus, weil ein Service Worker nur Pfade unter seinem eigenen steuert. Ohne eine der beiden Dateien gilt der gebaute Client als unvollständig (`client bundle missing`).

Der Service Worker cacht genau die Dateien eines Releases: die Seiten `/` und `/popout`, das Web-App-Manifest und jede Datei unter `/assets/`. Er tut das beim Installieren, nicht beim Abrufen. Was nicht in der Liste steht, reicht er nicht durch `respondWith`, es geht also unverändert ans Netz; damit erreicht keine Antwort der API, keine Session und kein Wert eines Nutzers je einen Cache. Die Seiten fragt er bei einer Navigation zuerst beim Netz, damit eine offene Instanz ein neues Release sofort ausliefert, und nimmt die gecachte Seite nur bei einem Netzfehler; antwortet ein Proxy vor der Instanz mit einem Fehler, zeigt der Browser dessen Antwort. Die übrigen Dateien tragen den Hash im Namen und ändern sich nie, sie kommen aus dem Cache.

Der Cache heißt `workbench-shell-<hash>`, der Hash über die Seite der Shell, das Web-App-Manifest und die Namen der Assets. Ein neues Release ergibt einen anderen Service Worker; der Browser findet ihn, weil die Instanz ihn mit `no-cache` ausliefert, er übernimmt mit `skipWaiting()` und `clients.claim()` und löscht jeden anderen Cache mit dem Präfix. Eine schon offene Seite läuft mit ihrem alten Code weiter, bis sie neu lädt; sie lädt keine Dateien nach, außer den Client-Teilen der Plugins, und die liegen im neuen Release unter neuem Namen, im alten Cache aber nicht mehr. Lädt eine alte Seite einen solchen Chunk, nachdem der neue Service Worker übernommen hat, geht die Anfrage ans Netz, wo die Instanz des neuen Releases ihn nicht mehr hat. Das galt ohne Service Worker genauso.

Überholt durch ADR-0056: Der Build trennt die Dateien des Releases in die der Shell und die Chunks der Client-Teile. Beim Installieren cacht der Service Worker nur Seiten, Web-App-Manifest und die Dateien der Shell; einen Chunk legt er in denselben Cache, wenn die Shell ihn zum ersten Mal abruft und das Netz ihn mit Erfolg liefert, und liefert ihn danach aus dem Cache. Die Allowlist bleibt: Was in keiner der beiden Listen des Builds steht, geht weiter unverändert ans Netz. Ohne Netz zeigt die Shell nur die Views, deren Chunk sie in diesem Release schon geladen hat.

Erwogen wurden:

- Workbox. Es wäre eine weitere, nicht freigegebene Abhängigkeit, und die Regeln hier sind wenige Zeilen.
- ein Cache, der Antworten beim Abrufen sammelt (stale-while-revalidate für alles außer `/api/`). Dann entschiede eine Denylist, was nicht in den Cache darf; jeder neue Pfad mit personenbezogenen Daten müsste dort nachgetragen werden. Die Allowlist aus dem Build kann das nicht übersehen.
- die Seite `/` aus dem Cache zu liefern und im Hintergrund zu erneuern. Dann sähe der Nutzer nach einem Release einmal die alte Shell, deren Assets der neue Service Worker gerade gelöscht hat.

## Typen des Service Workers

Der Code im Browser wird mit der Bibliothek `DOM` geprüft (ADR-0032); sie kennt `CacheStorage`, aber nicht den Scope eines Service Workers. `service-worker.ts` beschreibt die Teile, die er nutzt, als eigenen Typ `ServiceWorkerScope`, und der erzeugte Einstieg übergibt `self`. Erwogen wurde, die Bibliothek `WebWorker` per `/// <reference lib>` dazuzunehmen; sie gälte dann für jede Datei unter `src/client/` und deklarierte Globals wie `self` und `onmessage` anders als `DOM`. Ein eigener `tsconfig` für den Service Worker hätte die Werkzeugkonfiguration geändert.

## Offline-Hinweis

Die Shell liest `navigator.onLine` und die Ereignisse `online` und `offline`. Ohne Verbindung zeigt sie statt der Anmeldung, des Ladens oder der Meldung „konnte nicht geladen werden“ den Offline-Hinweis; eine schon geladene Shell bleibt stehen und blendet denselben Hinweis oben ein, bis ein Aufruf scheitert, den sie zum Anzeigen braucht (etwa beim Wechsel des Workspace); dann zeigt sie wie bei jedem solchen Fehler statt des Layouts den Hinweis, ohne Netz eben den Offline-Hinweis. Kommt die Verbindung zurück und war das Laden gescheitert, fragt sie die Session neu. Erwogen wurde, einen Netzfehler am `TypeError` von `fetch` zu erkennen; der unterscheidet nicht zwischen fehlendem Netz und einer Instanz, die nicht antwortet, und für Letzteres bleibt die bisherige Meldung richtig.

## Consequences

- Ein Betreiber muss die Instanz über HTTPS erreichbar machen, damit Browser die Shell installieren und offline laden; auf `localhost` geht es auch ohne. Über reines HTTP läuft die Shell wie bisher.
- Der Name im Web-App-Manifest ist der englische Titel der Shell; ein Web-App-Manifest kennt nur eine Sprache.
