# knip meldet ungenutzte Exporte

Der Audit der Code-Regeln fand heuristisch 286 von 1496 Exporten, die außerhalb ihrer Datei niemand nutzt (LINT-44, YAGNI-1). Ein solcher Export macht die Sichtbarkeit breiter als nötig: Ein Leser muss annehmen, dass jemand ihn braucht, und eine Änderung scheint mehr Aufrufer zu treffen, als es gibt. Biome hat dafür keine Regel. Der Maintainer hat `knip` als neue Dev-Abhängigkeit am 2026-12-11 freigegeben.

## Entscheidung

**`knip` prüft im Gate, dass jeder Export einen Nutzer außerhalb seiner Datei hat.** `bun run check` ruft `bun run knip` nach Biome und vor `tsc` auf; ein neuer ungenutzter Export oder Typ lässt das Gate und damit die CI scheitern. Die Version ist exakt gepinnt wie die übrigen Werkzeuge.

**`knip.json` nennt die Einstiegspunkte**, die knip nicht aus den `package.json` liest: die Kommandos des Cores (`main.ts`, `cli.ts`, `dev.ts`, die `create-…`-Skripte, `build-client.ts`, `write-openapi.ts`), die Dateien der Shell, die `client-build.ts` per Pfad baut, die Einstiegsdateien aus `workbench.plugin` jedes Plugins und der Test-Plugins, sowie Hook und Skripte unter `.claude/`. Die `exports` von SDK, UI und Core und das `bin` von `@workbench/build` liest knip selbst; ihre Exporte gelten als genutzt, weil Plugins außerhalb des Repos sie importieren. Tests findet knip über sein Bun-Plugin.

**knip prüft nur Exporte und Typen** (`exports`, `types`, `nsExports`, `nsTypes`, `duplicates`). Ungenutzte Dateien und Abhängigkeiten meldet es in diesem Repo falsch, weil `client-build.ts` Dateien und Pakete per Pfad in den Build zieht.

## Erwogen und verworfen

- **Eine Biome-Regel.** Biome 2.6 hat keine, die über Dateigrenzen prüft; `noUnusedVariables` sieht nur die eigene Datei.
- **Ein eigener Architekturtest.** Er müsste Importe, Re-Exporte, Typ-Importe und die Einstiegspunkte der Pakete selbst auflösen, also knip nachbauen; der Audit zeigt mit seiner Heuristik (286 statt der 132, die knip findet), wie leicht das danebengeht.
- **`ts-unused-exports`.** Es kennt keine Workspaces und keine Einstiegspunkte aus `package.json`; jede öffentliche API müsste von Hand ausgenommen werden.

## Folgen

- Wer einen Export nur für einen Test braucht, nutzt ihn im Test; ein Export ohne jeden Nutzer verliert sein `export` oder fällt weg.
- Ein neuer Einstiegspunkt (ein Kommando, eine per Pfad gebaute Datei, ein Plugin außerhalb von `packages/plugin-*`) gehört in `knip.json`, sonst meldet knip seine Exporte.
- Die Prüfung ungenutzter Dateien und Abhängigkeiten bleibt offen; sie bräuchte eine Liste der Dateien, die `client-build.ts` per Pfad baut.
