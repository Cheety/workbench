# Worker-Prozesse führen die Jobs ausgewählter Job-Klassen oder Plugins aus

ADR-0016 lässt die Job-Queue in dem Prozess abarbeiten, der auch Anfragen beantwortet, einen Job nach dem anderen. Ein Plugin mit teuren Jobs, etwa Vorschaubilder oder Exporte, hält dann alle anderen Jobs auf und nimmt dem Prozess der Anfragen CPU und Speicher. #97 verlangt Worker-Prozesse aus demselben Image, die nur Jobs ausgewählter Klassen oder Plugins ausführen. Sie dürfen keinen Job einer Plugin-Version nehmen, die sie nicht geladen haben, nie migrieren, keine Snapshots nehmen und müssen sich geordnet beenden, wenn sich die Plugins ändern. Ohne Worker-Prozess soll alles bleiben, wie es ist.

## Entscheidung

**Eine Rolle je Prozess, in der Umgebung.** `PROCESS_ROLE` ist `main` (Standard) oder `worker`. Welche Jobs den Worker-Prozessen gehören, nennen `WORKER_JOB_CLASSES` (Job-Klassen, durch Kommas getrennt) und `WORKER_PLUGINS` (Plugin-IDs). Ein Job gehört den Worker-Prozessen, wenn sein Plugin in `WORKER_PLUGINS` steht oder dessen Job-Klasse in `WORKER_JOB_CLASSES`. Der Hauptprozess führt alle übrigen aus, die Jobs des Cores immer. Ein Worker-Prozess ohne beide Listen ist ein Konfigurationsfehler, und der Start bricht ab. Hauptprozess und Worker-Prozesse bekommen dieselbe Auswahl. Der Hauptprozess nimmt Jobs der Worker-Prozesse also nicht mit, auch wenn keiner läuft.

**Die Job-Klasse steht im Manifest.** `manifest.jobClass` ist ein optionaler Name aus Kleinbuchstaben, Ziffern und einzelnen Bindestrichen, höchstens 63 Zeichen. Sie gilt für alle Jobs und Cron-Jobs des Plugins. Ein ungültiger Name ist ein Ladefehler. Der Herausgeber weiß, welche Jobs teuer sind. Der Betreiber entscheidet nur, ob diese Klasse einen eigenen Prozess bekommt.

**Jeder Job trägt die Plugin-Version, die ihn eingereiht hat.** Migration `0073` ergänzt `core.jobs.plugin_version`. `enqueue` und das Einreihen der Cron-Jobs schreiben dort die Version des geladenen Plugins, bei Jobs des Cores bleibt sie leer. Ein Worker-Prozess nimmt in der Anweisung, die einen Job wählt (ADR-0016), nur Jobs, deren Version er geladen hat. Der Hauptprozess vergleicht die Version nicht: Er hat migriert und startet immer die aktive Version.

**Der Hauptprozess meldet, welche Plugins er gestartet hat.** Nach einem erfolgreichen Start schreibt er sie mit Version und Digest in `core.started_plugins`. In derselben Transaktion setzt er bei jedem offenen Job eines gestarteten Plugins die gestartete Version und sendet `NOTIFY core_installed_plugins`. Jobs, die vor einem Update eingereiht wurden, nimmt so der Worker-Prozess der neuen Version, statt dass sie liegen bleiben.

**Ein Worker-Prozess wartet auf den Hauptprozess, statt selbst zu migrieren.** Er hört auf `core_installed_plugins`. Er startet erst, wenn das Core-Schema alle Migrationen hat und `core.started_plugins` genau die aktiven Plugins in `core.plugins` nennt. Bis dahin meldet das Log einmal `waiting for the main process to start the active plugins`. Danach lädt er die aktiven Plugins. Bei den Schemas der Plugins prüft er nur, ob alle Migrationen angewandt sind, und wendet keine an. Er löscht keine Daten deinstallierter Plugins, installiert keine eingebauten Plugins, nimmt und spielt keine Snapshots zurück, legt keine Service-Accounts an, stellt keine Events zu und öffnet keinen HTTP-Port.

**Ändern sich die aktiven Plugins, beendet sich ein Worker-Prozess.** Jede Operation, die `core.plugins` ändert (aktivieren, deaktivieren, aktualisieren, zurückstufen, deinstallieren), sendet `NOTIFY core_installed_plugins` in ihrer Transaktion. Dasselbe tut der Hauptprozess beim Start, bevor er die Schemas der Plugins migriert. Auf jede Benachrichtigung und nach jedem Wiederverbinden vergleicht der Worker-Prozess die aktiven Plugins mit denen, die er geladen hat. Weichen sie ab, meldet das Log `active plugins changed, shutting down worker`, und er fährt herunter wie bei `SIGTERM`, mit Exit-Code 0. Neu gestartet wartet er, bis der Hauptprozess die neuen Plugins gestartet hat.

## Erwogen und verworfen

- **Ein Trigger auf `core.plugins`, der `NOTIFY` sendet.** Er erfasste jede Änderung, auch eine von Hand. Aber eine Wirkung, die keine Operation nennt, stünde nur im Schema. Die Regeln verlangen explizite Verdrahtung statt globaler Hooks.
- **Worker-Prozesse melden sich in einer Tabelle an, und der Hauptprozess nimmt Jobs, die keiner nimmt.** Das bräuchte Herzschläge, Fristen und eine Entscheidung, wann ein Worker-Prozess tot ist. Ein Job hätte außerdem je nach Lage einen anderen Prozess. Mit einer festen Auswahl ist eindeutig, welcher Prozess einen Job ausführt.
- **Die Job-Klasse je Job statt je Plugin.** Das wäre feiner, aber ein Plugin mit teuren und billigen Jobs ist bisher nicht bekannt. Ein Feld je Job lässt sich additiv ergänzen. Für die Auswahl ganzer Plugins gibt es schon `WORKER_PLUGINS`.
- **Die Klasse nur in der Umgebung, als Zuordnung von Plugin zu Klasse.** Dann müsste jeder Betreiber für jedes Plugin selbst herausfinden, welche Jobs teuer sind.
- **Der Hauptprozess prüft die Version wie ein Worker-Prozess.** Sie stimmt bei ihm immer, außer für Jobs aus der Zeit vor einem Update. Die hebt die Meldung nach dem Start auf die neue Version. Ein Vergleich nähme ihm Jobs, die er ausführen kann.
- **Der Digest statt der Version.** Er unterschiede zwei Artefakte derselben Version. Eine Version mit anderem Inhalt beendet den Worker-Prozess aber ohnehin, weil sich der Digest der aktiven Plugins ändert. Die Version im Job ist für Betreiber lesbar.
- **Der Worker-Prozess migriert selbst unter der Sperre der Migrationen.** Dann migrierten mehrere Prozesse mit verschiedenen Plugin-Versionen gegeneinander. #97 verlangt ausdrücklich, dass nur der Hauptprozess migriert.

## Folgen

- Ändern sich die Plugins, warten die Jobs der Worker-Prozesse, bis der Hauptprozess neu gestartet ist und die neuen Plugins gestartet hat. Die übrigen Jobs laufen im Hauptprozess weiter.
- Die Benachrichtigung vor dem Migrieren beendet Worker-Prozesse einer älteren Version, wartet aber nicht auf sie. Ein Job, der gerade läuft, kann deshalb noch gegen ein Schema laufen, das der Hauptprozess schon migriert. Das gilt nur für Updates eingebauter Plugins beim Start. Über die Operationen beenden sich Worker-Prozesse schon bei der Änderung, lange vor dem nächsten Start.
- Hauptprozess und Worker-Prozesse brauchen dieselbe Auswahl. Fehlt sie dem Hauptprozess, führt er die Jobs mit aus. Fehlt sie einem Worker-Prozess, startet er nicht. Läuft kein Worker-Prozess, bleiben dessen Jobs liegen, und das Log nennt es nicht.
- Die Cron-Jobs der Worker-Prozesse reihen nur Worker-Prozesse ein. Läuft keiner, entfallen Fälligkeiten über die zehn hinaus, die ADR-0016 nachholt.
- Ein Worker-Prozess startet die Plugins wie der Hauptprozess, mit ihren Hooks zum Start. Ein Plugin, das dabei Daten schreibt, tut das in jedem Prozess.
- Ein Job, der vor dem ersten Start mit dieser Migration eingereiht wurde, hat keine Version. Der erste Start des Hauptprozesses setzt sie für alle offenen Jobs aktiver Plugins.
- Ein Worker-Prozess hat keinen Health-Endpunkt. Ob er läuft, zeigt das Log (`worker started`, `instance started`) oder der Prozess selbst.
