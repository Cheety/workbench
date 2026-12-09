# Plugins wirken erst nach einem Neustart, den der Instanz-Admin auslöst

Seit ADR-0060 bestimmt die Markierung in `core.plugins`, welche Plugins der Kernel beim Start lädt; geändert hat sie bisher nur der Betreiber per SQL. #88 verlangt, dass der Instanz-Admin ein installiertes Plugin über die API aktiviert und deaktiviert und die Instanz neu startet, damit die Änderung wirkt.

## Entscheidung

**Markieren statt laden.** `core.activatePlugin` und `core.deactivatePlugin` ändern nur `active` in `core.plugins`. Der Kernel lädt Plugins weiterhin ausschließlich beim Start; eine laufende Instanz lädt und entlädt nie. Jede Antwort nennt mit `isRestartPending`, ob die Markierung von dem abweicht, was seit dem Start läuft.

**Abhängige Plugins.** Deaktivieren scheitert mit `core.plugin_required` (409), solange ein Plugin, das beim Start geladen wurde und noch als aktiv markiert ist, das Ziel per `requires` voraussetzt; die Meldung nennt diese Plugins. Die Voraussetzungen kennt die Instanz aus den Manifesten der geladenen Plugins. Die Prüfung garantiert nicht, dass nach ihr kein aktives Plugin eine inaktive Voraussetzung hat: Ein Aktivieren, auch ein gleichzeitiges, kann ein solches Plugin wieder als aktiv markieren.

Überholt durch ADR-0065: Die Voraussetzungen stehen als `requires` in der `artifact.json`; Aktivieren und Deaktivieren prüfen sie für jedes installierte Plugin, ob geladen oder nicht, und laufen unter einer Sperre von `core.plugins` nacheinander.

**Neustart.** `core.restartInstance` fordert den Neustart im Kontext der Operation an; die Pipeline meldet ihn erst nach dem Commit, eine zurückgerollte Operation startet nichts neu. Ein verschachtelter Aufruf aus einem Job oder Event-Handler läuft in einem Savepoint; seinen Neustart meldet die Pipeline erst, wenn die äußere Transaktion committet ist und den Job abgeschlossen oder das Event zugestellt hat. Der Prozess antwortet, wartet etwa 1 s, damit die Antwort den Client erreicht, und endet dann über denselben geordneten Shutdown wie bei `SIGTERM` mit Exit-Code 0. Den neuen Start übernimmt die Restart-Policy des Containers (`restart: unless-stopped` in `compose.yaml`).

**Signale während des Shutdowns.** Ein Shutdown beginnt genau einmal. Ein `SIGTERM` oder `SIGINT`, das kommt, während die Instanz schon herunterfährt, nach einem Signal oder einem Neustart, beendet den Prozess nicht vorzeitig; die Instanz meldet `signal ignored, already shutting down` mit `signal`. Kommt ein Signal, nachdem ein Neustart angefordert wurde, aber vor Ablauf seiner Verzögerung, beginnt der Shutdown sofort mit diesem Signal, und die abgelaufene Verzögerung tut danach nichts.

**Rechte und Audit.** Die Operationen gehören der Instanz und verlangen den Instanz-Admin (`core.plugin.manage`, `core.instance.restart`, ohne Standardrollen). Der Audit-Eintrag eines Aktivierens oder Deaktivierens nennt Plugin-ID, Version und Digest in drei neuen Spalten von `core.audit_entries` (Migration `0067`), die nur gemeinsam und nur bei `succeeded` gesetzt sind.

## Erwogen und verworfen

- **Plugins zur Laufzeit laden und entladen.** Routen, Event-Abos, Jobs und Migrationen eines Plugins hängen am Start; ein Entladen im Betrieb bräuchte für jedes davon einen Rückbau. Der Neustart ist einfach und für den Instanz-Admin sichtbar.
- **`requires` in der `artifact.json` speichern** und so auch Plugins prüfen, die seit dem Start nicht geladen sind. Brauchte eine Erweiterung des Artefaktformats und des Builds; bis dahin reicht der Ladefehler, den der Kernel beim nächsten Start meldet. Folgearbeit.
- **Den Prozess sich selbst ein `SIGTERM` schicken lassen.** Indirekt und schwer zu testen; der direkte Aufruf des Shutdowns tut dasselbe.
- **Sofort beenden, ohne Verzögerung.** Das Stoppen des Servers schließt offene Verbindungen; der Client erhielte keine Antwort.
- **Ein zweites Signal beendet den Prozess sofort** (`process.once`, danach die Standardbehandlung). Im Container läuft Bun als PID 1, dort ignoriert der Kernel ein unbehandeltes `SIGTERM`; das Verhalten wiche also im und außerhalb des Containers ab. Der Shutdown ist durch die Fristen der Hooks ohnehin begrenzt, und `SIGKILL`, etwa nach der Wartezeit von `docker stop`, beendet ihn weiterhin sofort.

## Folgen

- Die Folge „per SQL aktivieren“ aus ADR-0060 ist abgelöst: Der Instanz-Admin markiert über HTTP, MCP oder die Kommandozeile.
- Ein Plugin, das seit dem Start aktiviert wurde, wird beim Deaktivieren seiner Voraussetzungen nicht berücksichtigt; fehlt ihm nach dem Neustart eine, meldet der Kernel einen Ladefehler.
- Aktivieren prüft nicht, ob die Voraussetzungen des Plugins aktiv sind; auch das zeigt erst der Ladefehler nach dem Neustart. Diese Prüfung beim Aktivieren ist Folgearbeit.
- Ohne Restart-Policy, etwa unter `bun dev`, bleibt die Instanz nach `core.restartInstance` beendet.
- Der Log-Eintrag `shutting down` trägt nach einem Neustart `"reason":"restart"` statt `signal`.
- Ob die Instanz insgesamt auf einen Neustart wartet, beantwortet die Abfrage `core.getRestartStatus` (#132), mit demselben Recht `core.plugin.manage` wie das Markieren, weil sie zeigt, welche Markierungen noch nicht wirken: Sie nennt jedes installierte Plugin, dessen Markierung nach derselben Regel wie `isRestartPending` von dem abweicht, was seit dem Start läuft.
