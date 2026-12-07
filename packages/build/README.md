# `@workbench/build`

Das Build-Werkzeug eines Herausgebers: Es baut die Plugins eines Monorepos zu Artefakten und beschreibt sie in `workbench-source.json` (ADR-0057).

```sh
workbench-build --output dist/artifacts --base-url https://github.com/acme/plugins/releases/download/v1.2.0/ [--repository .] [--publisher acme]
```

- `--repository`: Wurzel des Monorepos, ohne Angabe das aktuelle Verzeichnis. Plugin-Pakete sind das Repository selbst und jedes Paket der `workspaces` aus seiner `package.json`, dessen `package.json` `workbench.plugin` nennt.
- `--output`: Verzeichnis für die Artefakte und `workbench-source.json`; es wird angelegt, gleichnamige Dateien werden überschrieben.
- `--base-url`: wo die Artefakte veröffentlicht werden, `http` oder `https`. Die URL eines Artefakts ist sein Dateiname, aufgelöst gegen diese Adresse; ein fehlender abschließender `/` wird ergänzt.
- `--publisher`: baut nur die Plugins dieses Herausgebers, ohne Angabe alle. So baut ein Monorepo mit Plugins mehrerer Herausgeber je Herausgeber eine Quelle; die Instanz nutzt das für ihre eingebauten Quellen (ADR-0058).

Bei Erfolg nennt das Werkzeug je Plugin ID, Version und URL und zuletzt den Pfad von `workbench-source.json` auf der Standardausgabe und endet mit Exit-Code 0.

Jedes Plugin-Paket prüft es wie die Instanz: Deklaration in der `package.json`, Manifest des Server-Einstiegs gegen die Capabilities, die jede Instanz anbietet (`database`, `secrets`), Migrationen und Katalog. Ist ein Plugin-Paket ungültig, deklarieren zwei Pakete dieselbe Plugin-ID, stammen die Plugins ohne `--publisher` von mehreren Herausgebern oder gibt es kein Plugin-Paket (des Herausgebers aus `--publisher`), schreibt es nichts, nennt jedes Problem auf der Standardfehlerausgabe und endet mit Exit-Code 1:

```text
the artifacts could not be built:
- plugin package "@acme/plugin-tasks" has an invalid manifest: manifest.name "acme/chores" differs from the plugin ID "acme/tasks" that package.json declares
```

Fehlt `--output` oder `--base-url`, ist eine Option unbekannt oder die Basis-URL ungültig, endet es mit Exit-Code 2 und der Zeile `usage: …`.

## Artefakt

Je Plugin `<herausgeber>-<name>-<version>.tar.gz` mit:

| Pfad            | Inhalt                                                                                                                                                                                                                                                                                                           |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `artifact.json` | `format` (1), `plugin`, `version`, `server`, `migrations`, `client` (`entry`, `stylesheet`, `catalog` oder `null`); Pfade relativ zur Wurzel des Artefakts                                                                                                                                                       |
| `server/`       | der Server-Teil, gebündelt für Bun; `@workbench/sdk` bleibt extern                                                                                                                                                                                                                                               |
| `client/`       | die Chunks des Client-Teils, gebündelt für den Browser; `react`, `react-dom`, `@workbench/ui` und `@workbench/sdk/client` bleiben samt Unterpfaden extern. Dazu das Stylesheet mit den Utilities der Klassen der Module, die der Client-Teil bündelt, auf den Tokens von `@workbench/ui`, ohne die Tokens selbst |
| `migrations/`   | die SQL-Dateien unverändert                                                                                                                                                                                                                                                                                      |
| `catalog.json`  | der Katalog als Daten, wie ihn die Shell erhält                                                                                                                                                                                                                                                                  |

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
			"artifact": {
				"url": "https://github.com/acme/plugins/releases/download/v1.2.0/acme-notes-1.2.0.tar.gz",
				"sha256": "<SHA-256 der Artefakt-Datei, Hex>"
			}
		}
	],
	"signature": null
}
```

`plugins` ist nach ID sortiert. `signature` ist für eine Signatur der Quelle reserviert und bis dahin `null`.

## GitHub-Workflow

[`templates/publish-plugins.yml`](templates/publish-plugins.yml) ist eine Vorlage für das Repository eines Herausgebers. Nach `.github/workflows/` kopiert, baut sie bei jedem veröffentlichten Release die Artefakte mit `https://github.com/<repo>/releases/download/<tag>/` als Basis-URL und lädt sie samt `workbench-source.json` als Assets an das Release (`gh release upload --clobber`). Sie braucht:

- `@workbench/build` als Entwicklungsabhängigkeit des Repositorys, damit `bunx workbench-build` es findet;
- eine `.bun-version` im Repository und ein `bun.lock`, das zu `bun install --frozen-lockfile` passt;
- für den Job nur `contents: write`; die Actions sind auf Commits gepinnt.

Die Adresse der Quelle ist danach `https://github.com/<repo>/releases/download/<tag>/workbench-source.json`, für das jeweils neueste Release `https://github.com/<repo>/releases/latest/download/workbench-source.json`.
