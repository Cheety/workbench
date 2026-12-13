# SDK, Designsystem und Build-Werkzeug erscheinen in GitHub Packages; das Werkzeug bündelt die Prüfregeln des Cores

#85 verlangt das Build-Werkzeug „als veröffentlichtes Paket neben dem SDK“. Mit ADR-0057 liegt es als `@workbench/build` im Repository, aber privat und mit `@workbench/core`, `@workbench/ui` und `@workbench/sdk` als Workspace-Abhängigkeiten. Ein Herausgeber, der die Vorlage `publish-plugins.yml` kopiert, kann es nicht installieren (#116). Diese ADR legt fest, wo und unter welchen Namen das Werkzeug und seine Workbench-Abhängigkeiten erscheinen, wie die Prüfregeln ohne den Core ins Werkzeug kommen, wie versioniert und wie veröffentlicht wird.

## Registry und Namen

Die Pakete erscheinen in der npm-Registry von GitHub Packages (`https://npm.pkg.github.com`), wo auch die Images der Instanz liegen (`ghcr.io/cheety/workbench`). Dort muss der Scope eines Pakets der Besitzer des Repositorys sein. Die Pakete heißen deshalb:

| im Repository      | veröffentlicht            |
| ------------------ | ------------------------- |
| `@workbench/sdk`   | `@cheety/workbench-sdk`   |
| `@workbench/ui`    | `@cheety/workbench-ui`    |
| `@workbench/build` | `@cheety/workbench-build` |

Im Code bleiben die Namen `@workbench/sdk` und `@workbench/ui`: Plugins importieren sie unter diesem Namen, und ein Artefakt lässt genau diese Imports offen, damit die Instanz sie bereitstellt (ADR-0057). Ein Herausgeber installiert die Pakete deshalb über einen Alias:

```json
{
	"dependencies": {
		"@workbench/sdk": "npm:@cheety/workbench-sdk@^0.1.0",
		"@workbench/ui": "npm:@cheety/workbench-ui@^0.1.0"
	},
	"devDependencies": {
		"@cheety/workbench-build": "^0.1.0"
	}
}
```

und nennt die Registry für den Scope (`bunfig.toml`, `[install.scopes]`, oder `.npmrc`, `@cheety:registry=https://npm.pkg.github.com`). GitHub Packages verlangt auch zum Installieren öffentlicher Pakete ein Token mit `read:packages`. Ob dafür in einem fremden Repository der `GITHUB_TOKEN` genügt oder die Vorlage ein eigenes Secret braucht, klärt die Umsetzung; die Vorlage und das README des Werkzeugs nennen das Ergebnis.

Im Repository heißen die Pakete weiter `@workbench/*`. Der Release-Workflow setzt beim Packen den veröffentlichten Namen ein und ersetzt `workspace:*` bei Workbench-Abhängigkeiten durch den Alias auf die veröffentlichte Version (`"@workbench/sdk": "npm:@cheety/workbench-sdk@^0.1.0"`).

Erwogen wurden:

- **npm unter `@workbench`.** Installieren ginge ohne Token, und Import- und Paketname wären gleich. Verworfen zugunsten von GitHub Packages, wo Images, Releases und Rechte schon liegen; ob der Scope `@workbench` auf npm frei wäre, ist zudem offen.
- **Die Pakete auch im Repository `@cheety/workbench-*` zu nennen.** Dann entfiele das Umschreiben beim Packen, aber jeder Import in Core, Plugins, Tests und die offenen Imports der Artefakte trügen den Namen eines GitHub-Kontos statt der Fachsprache, und ein Umzug der Registry änderte den Contract der Artefakte.

## Was erscheint

- **`@cheety/workbench-sdk`**: der Contract der Plugins, wie bisher mit `.` und `./client`.
- **`@cheety/workbench-ui`**: das Designsystem mit seinen bisherigen Exports, darunter `theme.css`, auf dessen Tokens das Werkzeug die Stylesheets der Client-Teile baut. Es hängt vom SDK ab.
- **`@cheety/workbench-build`**: das Werkzeug mit der CLI `workbench-build`. Es hängt vom SDK, vom Designsystem und von `@tailwindcss/cli` ab, nicht vom Core.

Der Core erscheint nicht; die Instanz bleibt ein Image.

SDK und Designsystem erscheinen als TypeScript-Quellen, wie ihre Exports heute auf `src/*.ts` zeigen. Wer sie nutzt, baut mit Bun: die Instanz und das Werkzeug, das Server- und Client-Teile mit `Bun.build` bündelt. Ein Kompilieren nach JavaScript mit Deklarationsdateien bräuchte einen eigenen Build und eine eigene `tsconfig` für die Ausgabe, ohne dass ein Nutzer ohne Bun absehbar ist.

## Die Prüfregeln

ADR-0057 sah vor, dass die Prüfregeln aus `@workbench/core/plugin-package-check` in ein eigenes Paket wandern, sobald das Werkzeug erscheint. Das ersetzt diese ADR: Die Regeln bleiben im Core, und das Werkzeug bündelt sie beim Packen in seine CLI. Was der Pack-Schritt aus dem Repository bündelt, ist allein der Code des Cores; SDK, Designsystem und fremde Bibliotheken bleiben Abhängigkeiten des Pakets. `@workbench/core` steht danach nicht mehr in den Abhängigkeiten des veröffentlichten Werkzeugs.

`checkPluginPackage` zieht über `validatePlugin` das Plugin-Modell des Cores nach sich: Manifest, Plugin-Discovery und die Registries für Contributions, Events, Operations, Jobs, Services und Settings, zusammen rund 30 Module. Dasselbe `validatePlugin` prüft jedes Plugin, wenn die Instanz es lädt; die Prüfung im Werkzeug ist eine Vorabprüfung beim Herausgeber, entscheiden tut die Instanz.

Erwogen wurden:

- **Ein eigenes Paket mit den Prüfregeln**, wie ADR-0057 es vorsah. Das Plugin-Modell des Cores zöge in ein veröffentlichtes Paket um; mehrere dieser Module nutzen Typen aus Interna des Cores (`kernel`, `config`, `logger`), die erst zu entflechten wären, und jede Registry würde öffentliche API mit Versionen und Deprecations. Das lohnt erst, wenn ein zweiter Nutzer außerhalb des Repositorys die Regeln braucht, etwa ein Dienst, der Quellen prüft.
- **Die Prüfregeln ins SDK.** Das SDK ist der Contract für Plugin-Autoren; die Validierung ist Wissen des Cores. Das SDK wüchse um das Plugin-Modell und zod als Laufzeitabhängigkeit, und Herausgeber bänden sich an Regeln, die sich frei ändern können sollen.

Der Preis: Das Werkzeug prüft nach den Regeln des Cores, aus dem es gepackt wurde. Eine Instanz mit anderem Core kann ein Plugin ablehnen, das das Werkzeug angenommen hat; sie meldet es dann als Ladefehler.

## Laufzeit

Das Werkzeug läuft unter Bun; es nutzt `Bun.build` und `Bun.resolveSync` und baut Server-Teile für Bun. Sein `bin` zeigt auf die gebündelte CLI unter `dist/` mit `#!/usr/bin/env bun`, nicht mehr auf `src/cli.ts`. Das veröffentlichte Paket enthält nur `dist/`, die Vorlage und das README.

## Versionen

SDK, Designsystem und Werkzeug haben je eine eigene Version nach Semantic Versioning, unabhängig voneinander und von der Version der Instanz.

Für SDK und Designsystem abgelöst durch ADR-0074: Core, SDK und UI tragen eine gemeinsame Version, gegen die die Instanz die Range `workbench` eines Plugins prüft. Das Werkzeug behält seine eigene.

- **Major** heißt: Wer das Paket nutzt, muss sich ändern, um mit der neuen Version weiter zu funktionieren. Beim SDK und beim Designsystem ist das ein entfernter, umbenannter oder umgedeuteter Export, eine geänderte Signatur oder ein Token, der wegfällt. Beim Werkzeug ist es eine geänderte oder entfernte Option der CLI, ein neues `format` von `artifact.json` oder `workbench-source.json` oder eine Prüfregel, die ein bisher angenommenes Plugin-Paket ablehnt.
- **Minor**: etwas kommt hinzu, Bestehendes funktioniert unverändert.
- **Patch**: eine Korrektur ohne Änderung der API.

Die Pakete beginnen bei `0.1.0`. Solange die Instanz noch nicht aus Quellen installiert (#81), gilt die Regel von Semantic Versioning für `0.x`: Ein Breaking Change erhöht die Minor-Version. `1.0.0` folgt, wenn eine Instanz Artefakte installiert und damit ein Nutzer außerhalb des Repositorys feststeht.

## Veröffentlichen

Überholt durch ADR-0081: Die Tags `sdk-v…`, `ui-v…` und `build-v…` entstehen beim Merge eines Release-PRs von release-please; SDK und UI tragen dabei die Version des Tags `vX.Y.Z`. Die Tags entstehen mit dem Token einer GitHub App und starten `publish-packages.yml` über den Push-Trigger; `workflow_dispatch` erlaubt, eine Version von Hand erneut zu veröffentlichen.

Ein eigener Workflow `.github/workflows/publish-packages.yml` veröffentlicht, getrennt von `release.yml`, das die Images baut. Er startet bei einem Tag `<paket>-v<version>` (`sdk-v0.1.0`, `ui-v0.1.0`, `build-v0.1.0`) und

1. ruft wie `release.yml` den CI-Workflow auf,
2. prüft, dass die Version im Tag der in der `package.json` des Pakets entspricht,
3. packt das Paket mit veröffentlichtem Namen und Aliasen,
4. installiert beim Werkzeug das gepackte Paket in ein Beispiel-Monorepo außerhalb des Workspaces und baut dessen Plugins,
5. veröffentlicht mit dem `GITHUB_TOKEN` und `packages: write` nur an diesem Job. Ein weiteres Secret gibt es nicht.

Eine Version, die schon erschienen ist, weist die Registry ab; ein Tag ein zweites Mal anzustoßen ändert nichts. Weil das Werkzeug SDK und Designsystem als Abhängigkeiten nennt, erscheinen sie vor dem Werkzeug, auf das sie sich beziehen. Für den Workflow gelten dieselben Regeln wie für die anderen: gepinnte Actions, Rechte nur am Job.

## Folgen

- ADR-0057 gilt weiter bis auf den Satz zu den Prüfregeln.
- Der Architekturtest zu den Workflows (ADR-0024) lässt Jobs mit `packages: write` außer in `release.yml` auch in `publish-packages.yml` zu, mit denselben Bedingungen: Sie brauchen den CI-Workflow und starten nicht trotz gescheitertem Vorgänger.
- Die Vorlage `publish-plugins.yml` und das README des Werkzeugs beschreiben die Installation aus GitHub Packages samt Alias und Token.
- Ein Herausgeber braucht ein GitHub-Token, um die Pakete zu installieren, auch für öffentliche Pakete.
