# Workbench-Range und optionale Abhängigkeiten im Manifest

Seit die Instanz Plugins aus Quellen installiert (#81), laufen Plugins, die gegen eine Version von SDK und UI gebaut sind, auf Instanzen anderer Versionen. Bisher konnte ein Plugin weder sagen, zu welchen Versionen der Workbench es passt, noch, dass es ein anderes Plugin nutzt, ohne es vorauszusetzen. #95 verlangt beides, eine gemeinsame Version von Core, SDK und UI und eine Kompatibilitätsregel, die ein Plugin-Autor kennt.

## Entscheidung

**Eine Version für Core, SDK und UI.** `packages/core`, `packages/sdk` und `packages/ui` tragen dieselbe `version`, ab `0.1.0`. Die Instanz liest sie aus der `package.json` des Cores (`WORKBENCH_VERSION`), die auch im Image liegt; ein Test lässt `bun run check` scheitern, wenn die drei auseinanderlaufen. Das Werkzeug `@workbench/build` behält seine eigene Version. Damit ersetzt diese ADR für SDK und Designsystem den Abschnitt „Versionen“ von ADR-0058; dessen Bedeutung von Major, Minor und Patch gilt weiter, jetzt für die gemeinsame Version.

**Die Kompatibilitätsregel.** Innerhalb einer Major-Version ändern sich Core, SDK und UI nur additiv: Exporte, Felder von `ctx` und Tokens kommen hinzu, nichts wird entfernt oder umgedeutet. Was ein Plugin entfernen oder umdeuten muss, kommt erst mit einer neuen Major-Version. Für `0.x` gilt die Regel von Semantic Versioning: Die Minor-Version zählt als Major, wie es `^0.1.0` ausdrückt.

**`workbench` im Manifest.** Das Manifest nennt optional `workbench`, eine SemVer-Range der passenden Workbench-Versionen. Ohne Angabe passt ein Plugin zu jeder; die eingebauten Plugins nennen keine, weil sie mit der Instanz erscheinen. Der Kernel prüft die Range vor den Abhängigkeiten: Erfüllt die Version der Instanz sie nicht, scheitert nur dieses Plugin mit dem Ladefehler `incompatible_workbench`, und wer es per `requires` voraussetzt, mit `dependency_not_loaded`. `core.installPlugin` und `core.updatePlugin` lesen die Range aus der `artifact.json` des geladenen Artefakts und lehnen es mit `core.plugin_incompatible_workbench` (422) ab, bevor sie etwas speichern. `core.downgradePlugin` prüft die Range im Artefakt des Snapshots ebenso (ADR-0073).

**`optional` im Manifest.** Das Manifest nennt optional `optional`, Plugin-ID auf SemVer-Range wie `requires`. Ein Plugin darf nicht unter beiden stehen. Der Kernel löst optionale Abhängigkeiten wie vorausgesetzte auf, mit drei Unterschieden:

- Fehlt eine, ist sie nicht als aktiv markiert oder wird sie nicht geladen, gilt sie als abwesend; das abhängige Plugin lädt trotzdem, ohne Log-Eintrag.
- Erfüllt ihre Version die Range nicht, schreibt der Kernel die Warnung `optional dependency ignored` mit `reason` `optional_dependency_mismatch` und behandelt sie als abwesend. Eine solche Kante zählt auch nicht für Kreise.
- Eine passende optionale Abhängigkeit aktiviert der Kernel vor dem abhängigen Plugin. Ein Kreis, der über passende optionale Abhängigkeiten läuft, ist wie bei `requires` der Ladefehler `dependency_cycle` für jedes Plugin des Kreises; sonst gäbe es keine Reihenfolge, die beiden Seiten das Versprechen hält. Eine optionale Abhängigkeit, die unabhängig vom Kreis nicht laden kann (Ladefehler, unpassende `workbench`-Range, fehlendes oder unpassendes Pflicht-Plugin), zählt als fehlend und schließt keinen Kreis.

Die Auflösung ist eine reine Regel (`resolvePlugins`) über die geladenen Plugins, die markierten IDs und die Version der Instanz.

**Das SDK.** `PluginContext` trägt `activeOptionalDependencies: ReadonlySet<string>`, die IDs der optionalen Abhängigkeiten, die aktiv sind und deren Version passt. Der Kernel füllt die Menge beim Aktivieren; sie ändert sich bis zum nächsten Start nicht, wie die Menge der aktiven Plugins.

**Artefakt, Quelle, Katalog.** Der Build schreibt `workbench` (nur wenn das Manifest es nennt) und `optional` (immer, sonst `{}`) in die `artifact.json` und `optional` in jedes Plugin der `workbench-source.json`. `format` bleibt `1`; ein älteres Artefakt oder eine ältere Quelle ohne die Felder nennt keine (wie ADR-0065 für `requires`). Die Instanz prüft beide Felder des Artefakts wie `requires`. `core.listSources` nennt je Plugin `optional`, für Angebote, die vor dieser Änderung abgerufen wurden, `{}`; die Plugin-Verwaltung zeigt sie in einer eigenen Spalte der „Verfügbaren Plugins“.

**Installation.** Optionale Abhängigkeiten werden angeboten, nicht verlangt: Die Installation prüft sie nicht und nennt sie nicht in `missingRequirements`. Das Verhalten für vorausgesetzte Plugins aus #91 bleibt unverändert.

**Aktivierung.** `core.activatePlugin` nennt die optionalen Abhängigkeiten des Plugins in einem eigenen Feld `optionalDependencies`, getrennt von `requires`, je mit `plugin`, `range` und `state` (`active`, `inactive`, `not_installed`, `version_mismatch`). Die Zustände kommen aus `core.plugins`, nicht aus den geladenen Plugins: `active` heißt als aktiv markiert und in passender Version, geladen wird die Abhängigkeit erst mit dem nächsten Start. Keiner der Zustände lässt das Aktivieren scheitern, anders als eine fehlende Voraussetzung (`core.plugin_requirements_unmet`). Die Plugin-Verwaltung zeigt sie nach dem Aktivieren als Hinweis mit dem Kennzeichen „optional“, nicht als Fehler (#180). Verworfen: die optionalen Abhängigkeiten in die Meldung von `plugin_requirements_unmet` oder in ein gemeinsames Feld mit `requires` zu mischen; dann läse der Instanz-Admin eine fehlende optionale Abhängigkeit als Grund, nicht zu aktivieren.

## Erwogen und verworfen

- **Die Range gegen die Version des SDK prüfen, das das Plugin importiert.** Ein Artefakt bündelt das SDK nicht, es importiert das der Instanz; welche Version es beim Bauen sah, wüsste die Instanz nur aus einem zusätzlichen Feld, und die UI hätte eine dritte Version. Eine gemeinsame Version ist das, was ein Autor in einer Range ausdrücken kann.
- **`workbench` als Pflichtfeld.** Hätte jedes bestehende Plugin und Artefakt ungültig gemacht. Ohne Angabe passt ein Plugin zu jeder Version, wie ein Paket ohne `engines`.
- **Eine optionale Abhängigkeit in unpassender Version als Ladefehler des abhängigen Plugins.** Dann nähme ein Plugin, das ohne die Abhängigkeit funktioniert, deren Versionssprung mit. Die Warnung nennt den Grund, und das Plugin läuft wie ohne sie.
- **Kreise über optionale Abhängigkeiten auflösen, indem der Kernel eine Kante fallen lässt.** Welche, hinge von der Reihenfolge ab, in der er die Plugins sieht; eine Regel, die der Betreiber nicht vorhersagt, ist schlechter als ein Ladefehler mit Detail.
- **`ctx.isActive(plugin)` statt einer Menge.** Erlaubte Fragen nach Plugins, die das Manifest nicht nennt, und koppelte ein Plugin an fremde Plugins außerhalb seiner Deklaration.
- **Den Publish-Workflow auf ein gemeinsames Tag umstellen.** Berührt CI und Veröffentlichung; die Tags je Paket tragen weiter dieselbe Version. Ob sie zu einem Tag zusammengehen, bleibt eine eigene Entscheidung.

## Folgen

- Ein Release, das die Version anhebt, ändert die `package.json` von Core, SDK und UI zusammen; sonst scheitert der Test.
- Hebt ein Update der Instanz die Major-Version, fallen die Plugins mit einer Range wie `^1.2.0` mit `incompatible_workbench` aus, bis der Instanz-Admin eine passende Version installiert. Die übrigen laufen weiter (ADR-0007).
- Ob `workbench` und `optional` der `artifact.json` mit dem Manifest übereinstimmen, prüft nur der Build, wie bei `requires` (ADR-0065). Der Kernel prüft beim Laden das Manifest.
