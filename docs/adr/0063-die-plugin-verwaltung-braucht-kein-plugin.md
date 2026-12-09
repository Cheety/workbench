# Die Plugin-Verwaltung der Shell braucht kein Plugin

Seit ADR-0062 aktiviert und deaktiviert der Instanz-Admin Plugins und startet die Instanz neu, bisher nur über HTTP, MCP und die Kommandozeile. #89 verlangt dafür eine Seite in der Shell, die auch dann erreichbar ist, wenn kein Layout-Plugin aktiv ist oder das Layout nicht lädt, und dass eine offene Shell nach dem Neustart neu lädt, wenn sich die Plugins geändert haben.

## Entscheidung

**Eine Seite der Shell, kein Teil eines Layouts.** Die Plugin-Verwaltung liegt unter `/?page=plugins` und rendert anstelle der Plugins: Die Shell lädt für sie keinen Client-Teil. Erreichbar ist sie über einen Link in der Leiste unter dem Layout, die die Shell auch bei einem gescheiterten Layout zeigt, und über den Hinweis, dass kein Layout aktiv ist.

**Die Session sagt, ob der Nutzer Instanz-Admin ist.** `GET /api/session` und die Anmeldung antworten mit `isInstanceAdmin`. Ohne dieses Feld müsste die Shell eine Instanz-Operation probehalber aufrufen; jede Ablehnung hinterlässt einen Audit-Eintrag `denied`. Das Feld ändert kein Recht: Jede Operation prüft den Akteur weiterhin selbst.

**Neu laden nach dem Wiederverbinden.** Jede Shell öffnet ihren WebSocket auf `/api/realtime` gleich nach der Anmeldung. Endet der Prozess, reißt er ab; öffnet die Shell ihn wieder, fragt sie `GET /api/plugins` und lädt die Seite neu, wenn Plugins oder Chunks von denen abweichen, mit denen sie gestartet ist. Die Plugin-Verwaltung listet nach dem Wiederverbinden neu und zeigt so, dass kein Neustart mehr aussteht.

## Erwogen und verworfen

- **Die Seite als View eines Plugins.** Ohne aktives oder ladbares Layout wäre sie nicht erreichbar, und ein Plugin, das sich selbst deaktiviert, nimmt seine Verwaltung mit.
- **Ein Event „Plugins geändert“ über den Kanal.** Die alte Instanz sendet vor dem Ende nichts Verlässliches, und die neue weiß nicht, welche Shells mit welchen Plugins offen sind; der Vergleich nach dem Wiederverbinden braucht keinen neuen Kanal.
- **`GET /api/plugins` regelmäßig abfragen.** Last ohne Anlass und eine Verzögerung bis zur nächsten Abfrage; das Wiederverbinden ist ohnehin das Zeichen, dass der Prozess neu ist.
- **Bei jedem Wiederverbinden neu laden.** Ein Netzaussetzer würde ungespeicherte Eingaben verwerfen, obwohl sich nichts geändert hat.

## Folgen

- Jede angemeldete Shell hält einen WebSocket, auch ohne Abo; der Hub zählt sie als Verbindung.
- Die Liste der installierten Plugins ist nicht paginiert; eine Instanz hat wenige Plugins.
- Lädt eine Shell neu, gehen ungespeicherte Eingaben in Views verloren; der Neustart beendet ohnehin jede Verbindung.
