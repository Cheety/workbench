# Jeder Start entpackt in ein eigenes Verzeichnis im Plugin-Cache

Seit ADR-0061 entpackt die Instanz jedes Artefakt unter seinem Digest direkt in `PLUGIN_CACHE_DIRECTORY` und nutzt eine vorhandene Entpackung wieder. #130 sammelt drei Mängel daran: Eine wiederverwendete Entpackung prüft niemand, eine veränderte Datei liefe also mit vollem Vertrauen. Zwei Instanzen mit demselben Cache ersetzen gleichzeitig den gemeinsamen Link auf das SDK und scheitern daran, und eine löscht die Entpackungen, die die andere noch ausliefert, sobald die beiden verschiedene Datenbanken nutzen. Ein abgestürztes Entpacken hinterlässt sein Verzeichnis `.extracting-…`, und keine Instanz räumt es weg.

## Entscheidung

**Ein Verzeichnis je Start.** Beim Start legt die Instanz in `PLUGIN_CACHE_DIRECTORY` ein eigenes Verzeichnis `run-<pid>-<host>-<zufall>` an, verlinkt darin `node_modules/@workbench/sdk` auf ihr SDK und entpackt jedes Artefakt der aktiven Plugins frisch unter seinem Digest dorthin. Nur diese Instanz schreibt in ihr Verzeichnis, und keine Entpackung eines früheren Starts wird wiederverwendet.

**Aufräumen nach dem Ende einer Instanz.** Vor dem Anlegen entfernt der Start die Verzeichnisse anderer Starts auf demselben Host, deren Prozess nicht mehr läuft (`kill(pid, 0)` meldet `ESRCH`). Als Host gilt der Hostname, unter Linux zusammen mit dem PID-Namespace des Prozesses: Container können denselben Hostnamen tragen, ohne die PIDs des anderen zu sehen, und löschten sonst die Verzeichnisse laufender Instanzen. Außerhalb von Containern teilen alle Prozesse den ersten PID-Namespace, dessen Kennung auf jedem Linux-Kernel gleich ist; dort unterscheidet allein der Hostname die Hosts. Rechner, die sich einen Cache teilen, etwa über NFS oder als geklonte VMs, brauchen deshalb verschiedene Hostnamen, sonst löscht einer die Verzeichnisse der laufenden Instanzen des anderen. Verzeichnisse anderer Hosts bleiben, weil ihr Prozess von hier aus nicht zu sehen ist. Ein Verzeichnis, dessen PID inzwischen ein anderer Prozess trägt, bleibt, bis auch dieser endet. Darf der Start das Verzeichnis einer beendeten Instanz nicht löschen (`EACCES`, `EPERM`), etwa weil sie unter einem anderen Benutzer lief, lässt er es liegen und startet weiter.

## Erwogen und verworfen

- **Die vorhandene Entpackung gegen das Archiv prüfen und nur bei Abweichung neu entpacken.** Behebt nur die fehlende Prüfung. Das Vergleichen liest jede Datei und kostet so viel wie das Schreiben, die Artefakte sind klein, und die Kollisionen zwischen Instanzen blieben.
- **Den Cache exklusiv einer Instanz zuordnen, mit einer Sperrdatei.** Eine zweite Instanz bräche ihren Start ab. Ob die Sperre eines abgestürzten Prozesses noch gilt, lässt sich ohne `flock` nicht sicher entscheiden, und Bun bietet `flock` nur über FFI an. Außerdem teilen sich heute Tests und Entwicklungsinstanzen einen Cache.
- **Verwaiste Verzeichnisse nach Alter löschen.** Dann hinge die Korrektheit von einer Frist ab, und eine lange laufende Instanz verlöre ihre Dateien.

## Folgen

- Ein Start entpackt alle aktiven Artefakte neu. Sie wiegen einige Kilobyte, höchstens 128 MiB (ADR-0059).
- Instanzen mit demselben Cache stören sich nicht, auch mit verschiedenen Datenbanken oder SDK-Ständen.
- Was eine beendete Instanz hinterlässt, auch nach `SIGKILL` mitten im Entpacken, entfernt der nächste Start auf demselben Host. Jeder Start eines Containers bekommt aber einen neuen PID-Namespace, nicht nur ein neu erzeugter Container, sondern auch `docker restart`, ein Neustart durch die Restart-Policy nach einem Absturz und `core.restartInstance`, bei dem der Prozess endet und der Container neu startet. Die Verzeichnisse des vorigen Starts zählen dann als anderer Host und bleiben liegen, auch die eines abgebrochenen Entpackens. Mit `compose.yaml` stört das nicht: Der Cache des Images liegt unter `/tmp`, einem `tmpfs`, den das Stoppen des Containers leert. Liegt der Cache dagegen dauerhaft auf einem Volume, wächst er mit jedem Start des Containers, bis der Betreiber ihn leert.
- Einträge im Cache aus der Zeit vor dieser Entscheidung (Digest-Verzeichnisse, `node_modules`, `.extracting-…`) räumt kein Start weg. Sie liegen nur in Entwicklungs-Caches unter `dist/plugin-cache` und verschwinden mit diesem Verzeichnis.
- ADR-0061 ist für das Entpacken und Aufräumen abgelöst. Speichern und Prüfen der Artefakte in Postgres gelten weiter.
