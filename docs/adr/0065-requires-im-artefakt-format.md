# `requires` im Artefakt-Format

Seit ADR-0062 prüft das Deaktivieren nur die Voraussetzungen der Plugins, die beim Start geladen wurden; das Aktivieren prüft keine. Die Voraussetzungen eines nicht geladenen Plugins stehen nur im Manifest seines Server-Teils, und den führt die Instanz erst beim nächsten Start aus. #126 verlangt, dass Aktivieren und Deaktivieren `requires` auch für Plugins prüfen, die beim Start nicht geladen waren; der Nutzer hat am 2026-12-08 entschieden, dass `requires` dafür ins Artefakt-Format kommt.

## Entscheidung

**Das Feld.** `artifact.json` trägt das optionale Feld `requires`: ein Objekt von Plugin-ID auf SemVer-Range, so wie das Manifest es nennt. Der Build übernimmt es aus dem geprüften Manifest und schreibt es immer, ohne Voraussetzungen als `{}`. `format` bleibt `1`: Ein Artefakt ohne das Feld bleibt gültig und nennt keine Voraussetzungen. Die Instanz prüft das Feld, wo sie das Artefakt prüft. Ein Schlüssel, der keine Plugin-ID ist, oder ein Wert, der keine SemVer-Range ist, macht das Artefakt ungültig (`invalid_artifact`).

**Die Quelle der Voraussetzungen.** Aktivieren und Deaktivieren lesen die Voraussetzungen eines installierten Plugins aus der `artifact.json` seines in `core.plugins` gespeicherten Artefakts. Nennt sie keine, weil das Artefakt älter ist, gilt das Manifest, falls das Plugin beim Start geladen wurde, sonst keine. Ein Artefakt, das die Prüfung nicht besteht, nennt keine Voraussetzungen; der Kernel lädt es ohnehin nicht.

**Aktivieren.** `core.activatePlugin` scheitert mit `core.plugin_requirements_unmet` (409), solange ein vorausgesetztes Plugin nicht installiert ist, nicht als aktiv markiert ist oder in einer Version installiert ist, die nicht zur Range passt. `detail` nennt jede solche Voraussetzung.

**Deaktivieren.** `core.deactivatePlugin` scheitert wie bisher mit `core.plugin_required` (409), jetzt für jedes als aktiv markierte Plugin, das das Ziel voraussetzt, ob geladen oder nicht.

**Nebenläufigkeit.** Beide Operationen sperren `core.plugins` zu Beginn mit `SHARE ROW EXCLUSIVE`, das mit sich selbst kollidiert. Ein gleichzeitiges Aktivieren und Deaktivieren laufen so nacheinander, und keines prüft gegen einen Stand, den das andere gerade ändert. Die Einschränkung aus ADR-0062, dass ein gleichzeitiges Aktivieren die Prüfung des Deaktivierens unterlaufen kann, entfällt damit.

## Erwogen und verworfen

- **Eine Spalte `requires` in `core.plugins`, gefüllt bei der Installation.** Die Prüfung läse dann keine Artefakte, aber das Schema einer bestehenden Tabelle änderte sich. Bestehende Zeilen bekämen ihre Voraussetzungen erst mit der nächsten Installation; bis dahin stünde dort ein Wert, der nicht stimmt. Die Artefakte liegen ohnehin in der Tabelle (ADR-0061), und das Feld in der `artifact.json` bleibt die eine Quelle.
- **Ein neues `format` 2.** Wäre ein Bruch für jede Instanz, die `format` 1 erwartet (ADR-0058). Ein optionales Feld, das ein älterer Lader ignoriert, ändert nichts an der Bedeutung der übrigen Felder.
- **Den Server-Teil eines nicht geladenen Plugins importieren, um sein Manifest zu lesen.** Führte Code eines Plugins aus, das niemand aktiviert hat (ADR-0060).
- **Zeilensperren statt der Tabellensperre.** Aktivieren und Deaktivieren sperren dann Zeilen in entgegengesetzter Reihenfolge und können sich gegenseitig blockieren. Die Operationen sind selten, die Sperre hält nur ihre Transaktion lang.

## Folgen

- Das Deaktivieren entpackt die Artefakte aller als aktiv markierten Plugins, das Aktivieren das Artefakt des Ziels. Das kostet je Artefakt so viel wie seine Prüfung beim Start und trifft nur Operationen des Instanz-Admins.
- Ob `requires` in der `artifact.json` mit dem Manifest im Server-Teil übereinstimmt, prüft nur der Build. Ein von Hand gebautes Artefakt, das andere Voraussetzungen nennt als sein Manifest, lässt die Prüfung beim Aktivieren durch. Ihm fehlt dann nach dem Neustart eine Voraussetzung, und der Kernel meldet den Ladefehler.
- Für `@workbench/build` ist das Feld ein Zusatz, kein Bruch (ADR-0058).
