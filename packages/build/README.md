# `@workbench/build`

Das Build-Werkzeug eines Herausgebers: Es baut die Plugins eines Monorepos zu Artefakten und beschreibt sie in `workbench-source.json` (ADR-0057). Es erscheint als `@cheety/workbench-build` in GitHub Packages (ADR-0058) und läuft unter Bun.

## Installation

Das Werkzeug, das SDK und das Designsystem liegen in der npm-Registry von GitHub Packages:

| im Code          | veröffentlicht            |
| ---------------- | ------------------------- |
| `@workbench/sdk` | `@cheety/workbench-sdk`   |
| `@workbench/ui`  | `@cheety/workbench-ui`    |
| —                | `@cheety/workbench-build` |

Plugins importieren `@workbench/sdk` und `@workbench/ui`; die Artefakte lassen genau diese Namen offen. Das Monorepo installiert SDK und Designsystem deshalb unter einem Alias:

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

GitHub Packages verlangt zum Installieren ein Token mit `read:packages`, auch für öffentliche Pakete. Die `bunfig.toml` des Monorepos nennt die Registry für den Scope `@cheety` und liest das Token aus der Umgebung:

```toml
[install.scopes]
"@cheety" = { url = "https://npm.pkg.github.com/", token = "$GITHUB_PACKAGES_TOKEN" }
```

Lokal ist `GITHUB_PACKAGES_TOKEN` ein Personal Access Token (classic) mit `read:packages`. In GitHub Actions genügt der `GITHUB_TOKEN` des Workflows mit `packages: read`, weil die Pakete öffentlich sind; ein eigenes Secret braucht die Vorlage nicht. Wäre ein Paket privat, bräuchte das Repository des Herausgebers Lesezugriff in den Einstellungen des Pakets oder ein Secret mit einem solchen Token.

Das Werkzeug hängt vom SDK, vom Designsystem und von `@tailwindcss/cli` ab, nicht vom Core: Die Prüfregeln des Cores sind in seine CLI gebündelt. Es prüft deshalb nach den Regeln des Cores, aus dem es gepackt wurde; eine Instanz mit anderem Core kann ein Plugin trotzdem ablehnen und meldet es dann als Ladefehler.

## Aufruf

```sh
workbench-build --output dist/artifacts --base-url https://github.com/acme/plugins/releases/download/v1.2.0/ [--repository .] [--publisher acme]
```

- `--repository`: Wurzel des Monorepos, ohne Angabe das aktuelle Verzeichnis. Plugin-Pakete sind das Repository selbst und jedes Paket der `workspaces` aus seiner `package.json`, dessen `package.json` `workbench.plugin` nennt.
- `--output`: Verzeichnis für die Artefakte und `workbench-source.json`; es wird angelegt, gleichnamige Dateien werden überschrieben. Jede Datei entsteht zuerst vollständig in einem Staging-Verzeichnis `.workbench-build-*` darin und wird dann unter ihren Namen umbenannt, `workbench-source.json` zuletzt: Unter dem Namen einer Ausgabe liegt nie eine halb geschriebene Datei, und `workbench-source.json` nennt nur Artefakte, die schon an ihrem Platz liegen. Das Staging-Verzeichnis wird danach entfernt; nur ein abgebrochener Prozess hinterlässt es.
- `--base-url`: wo die Artefakte veröffentlicht werden, `http` oder `https`. Die URL eines Artefakts ist sein Dateiname, aufgelöst gegen diese Adresse; ein fehlender abschließender `/` wird ergänzt.
- `--publisher`: baut nur die Plugins dieses Herausgebers, ohne Angabe alle. So baut ein Monorepo mit Plugins mehrerer Herausgeber je Herausgeber eine Quelle; die Instanz nutzt das für ihre eingebauten Quellen (ADR-0059). Ein ungültiges Plugin-Paket eines anderen Herausgebers hält diesen Build nicht auf, sobald es eine gültige Plugin-ID deklariert, auch wenn etwa sein `entry` fehlt oder aus dem Paket zeigt; eines, dessen Herausgeber sich nicht lesen lässt (`package.json` nicht lesbar oder kein gültiges JSON, keine gültige Plugin-ID), schon.

Bei Erfolg nennt das Werkzeug je Plugin ID, Version und URL und zuletzt den Pfad von `workbench-source.json` auf der Standardausgabe und endet mit Exit-Code 0.

Jedes Plugin-Paket prüft es wie die Instanz: Deklaration in der `package.json`, Manifest des Server-Einstiegs gegen die Capabilities, die jede Instanz anbietet (`database`, `secrets`), Migrationen und Katalog. Ist ein Plugin-Paket ungültig oder deklarieren zwei Pakete dieselbe Plugin-ID (mit `--publisher` nur, wenn es um Pakete dieses Herausgebers oder ohne lesbaren Herausgeber geht), stammen die Plugins ohne `--publisher` von mehreren Herausgebern oder gibt es kein Plugin-Paket (des Herausgebers aus `--publisher`), schreibt es nichts, nennt jedes Problem auf der Standardfehlerausgabe und endet mit Exit-Code 1:

```text
the artifacts could not be built:
- plugin package "@acme/plugin-tasks" has an invalid manifest: manifest.name "acme/chores" differs from the plugin ID "acme/tasks" that package.json declares
```

Lässt sich eine Ausgabe nicht schreiben, endet es ebenso mit Exit-Code 1 und nennt die Datei (`- <pfad> cannot be written: <grund>`); was schon an seinem Platz lag, bleibt, eine ältere `workbench-source.json` bleibt dann unverändert.

Fehlt `--output` oder `--base-url`, ist eine Option unbekannt oder die Basis-URL ungültig, endet es mit Exit-Code 2 und der Zeile `usage: …`.

## Artefakt

Je Plugin `<herausgeber>-<name>-<version>.tar.gz` mit:

| Pfad            | Inhalt                                                                                                                                                                                                                                                                                                                                                          |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `artifact.json` | `format` (1), `plugin`, `version`, `essential`, `workbench` (SemVer-Range der passenden Workbench-Versionen wie im Manifest, fehlt ohne Angabe), `requires` und `optional` (je Plugin-ID auf SemVer-Range wie im Manifest, sonst `{}`), `server`, `migrations`, `client` (`entry`, `stylesheet`, `catalog` oder `null`); Pfade relativ zur Wurzel des Artefakts |
| `server/`       | der Server-Teil, gebündelt für Bun; `@workbench/sdk` bleibt extern                                                                                                                                                                                                                                                                                              |
| `client/`       | die Chunks des Client-Teils, gebündelt für den Browser; `react`, `react-dom`, `@workbench/ui` und `@workbench/sdk/client` bleiben samt Unterpfaden extern. Dazu das Stylesheet mit den Utilities der Klassen der Module, die der Client-Teil bündelt, auf den Tokens von `@workbench/ui`, ohne die Tokens selbst                                                |
| `migrations/`   | die SQL-Dateien unverändert                                                                                                                                                                                                                                                                                                                                     |
| `catalog.json`  | der Katalog als Daten, wie ihn die Shell erhält                                                                                                                                                                                                                                                                                                                 |

Die Einträge liegen nach Pfad sortiert, ohne Besitzer und Zeitstempel des Baus: Derselbe Stand ergibt dieselben Bytes und damit denselben Digest.

## `workbench-source.json`

```json
{
	"format": 1,
	"publisher": "acme",
	"plugins": [
		{
			"id": "acme/notes",
			"version": "1.2.0",
			"description": "Notizen mit Titel und Text",
			"requires": { "acme/tags": "^2.0.0" },
			"optional": { "acme/maps": "^1.0.0" },
			"artifact": {
				"url": "https://github.com/acme/plugins/releases/download/v1.2.0/acme-notes-1.2.0.tar.gz",
				"sha256": "<SHA-256 der Artefakt-Datei, Hex>"
			}
		}
	],
	"signature": null
}
```

`plugins` ist nach ID sortiert. `version` ist eine SemVer-Version wie im Manifest (`1.2.0`, `2.0.0-rc.1`), kein Kanal wie `nightly` oder `latest`; eine Instanz lehnt eine Quelle mit einer anderen als `core.source_invalid` ab. `description` ist die `description` der `package.json` des Plugin-Pakets und fehlt, wenn sie keine nennt; `requires` sind die Plugins, die das Manifest verlangt, mit ihrem Versionsbereich, `{}` für keine; `optional` ebenso die Plugins, die das Manifest nutzt, wenn sie da sind. Eine Instanz zeigt alle drei in der Liste der verfügbaren Plugins; fehlt `requires` oder `optional` in einer älteren Quelle, gilt das als keines (ADR-0065, ADR-0074). `signature` ist für eine Signatur der Quelle reserviert und bis dahin `null`.

## GitHub-Workflow

[`templates/publish-plugins.yml`](templates/publish-plugins.yml) ist eine Vorlage für das Repository eines Herausgebers. Nach `.github/workflows/` kopiert, baut sie bei jedem veröffentlichten Release die Artefakte mit `https://github.com/<repo>/releases/download/<tag>/` als Basis-URL und lädt sie samt `workbench-source.json` als Assets an das Release (`gh release upload --clobber`). Sie braucht:

- `@cheety/workbench-build` als Entwicklungsabhängigkeit und die `bunfig.toml` aus [Installation](#installation), damit `bun install` das Werkzeug aus GitHub Packages holt und `bunx workbench-build` es findet; die Vorlage setzt `GITHUB_PACKAGES_TOKEN` auf den `GITHUB_TOKEN` des Workflows;
- eine `.bun-version` im Repository und ein `bun.lock`, das zu `bun install --frozen-lockfile` passt;
- für den Job nur `contents: write` und `packages: read`; die Actions sind auf Commits gepinnt.

Die Adresse der Quelle ist danach `https://github.com/<repo>/releases/download/<tag>/workbench-source.json`, für das jeweils neueste Release `https://github.com/<repo>/releases/latest/download/workbench-source.json`.

## Veröffentlichen

SDK, Designsystem und Werkzeug haben je eine eigene Version in ihrer `package.json` (ADR-0058). Ein Tag `<paket>-v<version>` (`sdk-v0.1.0`, `ui-v0.1.0`, `build-v0.1.0`) startet `.github/workflows/publish-packages.yml`: Nach dem CI-Workflow packt `bun packages/build/src/release/pack.ts --tag <tag> --output <verzeichnis>` das Paket unter seinem veröffentlichten Namen, ersetzt `workspace:*` durch den Alias auf die veröffentlichte Version und bündelt beim Werkzeug den Core in `dist/cli.js`. Auf der Standardausgabe stehen, als Ausgaben eines Workflow-Schritts, der Pfad des Tarballs (`tarball=<datei>`) und der Dist-Tag (`dist-tag=latest`, bei einer Vorabversion wie `0.2.0-rc.1` `dist-tag=next`, damit eine Installation ohne Version sie nicht nimmt). Nennt der Tag ein anderes Paket oder eine andere Version als die `package.json`, endet es mit Exit-Code 1; fehlt `--tag` oder `--output` oder ist eine Option unbekannt, mit Exit-Code 2 und der Zeile `usage: …`. Danach prüft `bun packages/build/src/release/check-dependencies.ts --tarball <datei> --registry https://npm.pkg.github.com` mit dem Token aus `NPM_CONFIG_TOKEN`, dass GitHub Packages jede Version von SDK oder Designsystem anbietet, auf die der Tarball per Alias verweist; fehlt eine oder antwortet die Registry nicht binnen 30 s, endet es mit Exit-Code 1 und einer Meldung wie `@cheety/workbench-build depends on @cheety/workbench-sdk 0.2.0, which https://npm.pkg.github.com does not offer; publish it first`, bei falschem Aufruf mit Exit-Code 2. Beim Werkzeug installiert der Workflow anschließend genau diesen Tarball mit SDK und Designsystem aus dem Workspace in ein Beispiel-Monorepo außerhalb des Workspaces und baut dessen Plugins (`bun packages/build/src/release/check-install.ts --tarball <datei>`, Exit-Code 1, wenn Installation oder Build scheitern, 2 bei falschem Aufruf), dann veröffentlicht er mit dem `GITHUB_TOKEN` unter diesem Dist-Tag. SDK und Designsystem erscheinen vor dem Werkzeug, das auf sie verweist; erscheint das Werkzeug zuerst, bricht der Workflow vor dem Veröffentlichen ab, und der gescheiterte Lauf lässt sich erneut starten, sobald sie erschienen sind.
