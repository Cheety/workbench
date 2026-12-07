# Ein Herausgeber baut seine Plugins mit `@workbench/build` zu Artefakten und beschreibt sie in `workbench-source.json`

Bisher baut die Instanz jeden Client-Teil selbst: `bun run build` bündelt die Shell und alle Plugin-Pakete des Repositorys in einem `Bun.build` (ADR-0032, ADR-0056). Ein Plugin außerhalb dieses Repositorys kann so nicht in eine Instanz gelangen. #81 verlangt, dass ein Herausgeber seine Plugins selbst baut und veröffentlicht und eine Instanz sie aus einer Quelle installiert. #85 ist der erste Schritt: ein Build-Werkzeug, das die Plugins eines Monorepos zu Artefakten baut und die Quelle beschreibt. Das Installieren in der Instanz folgt in eigenen Issues.

## Das Werkzeug

`@workbench/build` ist ein eigenes Paket neben dem SDK mit der CLI `workbench-build`:

```sh
workbench-build --repository . --output dist/artifacts --base-url https://github.com/acme/plugins/releases/download/v1.2.0/
```

Es sucht die Plugin-Pakete in den Workspaces aus der `package.json` des Repositorys (und dem Repository selbst) über `workbench.plugin`, wie die Instanz es tut. Jedes Plugin-Paket prüft es mit `checkPluginPackage` aus `@workbench/core/plugin-package-check`: die Deklaration in der `package.json`, das Manifest gegen die Capabilities, die jede Instanz anbietet, die Namen der Migrationen und den Katalog gegen das Schema der Shell. Das ist dieselbe Prüfung, mit der die Instanz ein Plugin ablehnt; ein Herausgeber erfährt beim Bauen, was die Instanz später melden würde. Ein ungültiges Plugin-Paket, zwei Pakete mit derselben Plugin-ID, Plugins mehrerer Herausgeber oder ein Repository ohne Plugin lassen den Build scheitern. Das Werkzeug nennt dann jedes Problem und schreibt keine Datei: Es baut alle Artefakte erst in ein temporäres Verzeichnis und schreibt sie erst, wenn alle gelungen sind.

Erwogen wurden:

- **(a) die Prüfung im Werkzeug nachzubauen.** Das Werkzeug bliebe ohne `@workbench/core`, aber Manifest- und Katalogregeln stünden an zwei Stellen und drifteten auseinander. Ein Artefakt, das das Werkzeug annimmt und die Instanz ablehnt, ist genau der Fehler, den der Build verhindern soll.
- **(b) die Prüfung aus `@workbench/core` über einen schmalen Export zu nutzen**, gewählt. `@workbench/core/plugin-package-check` ist der einzige Export des Cores, den das Werkzeug importiert. Der Preis: Wer das Werkzeug installiert, installiert den Core mit. Solange beide nur im Repository leben, kostet das nichts. Wird das Werkzeug veröffentlicht, wandern die Prüfregeln in ein eigenes Paket, das beide nutzen.

Überholt durch ADR-0058: Die Prüfregeln bleiben im Core, und das veröffentlichte Werkzeug bündelt sie in seine CLI, statt den Core als Abhängigkeit zu nennen.

## Das Artefakt

Ein Artefakt ist ein `tar.gz` je Plugin und Version mit dem Namen `<herausgeber>-<name>-<version>.tar.gz`. Darin liegen:

- `artifact.json`, die Beschreibung des Artefakts:

  ```json
  {
  	"format": 1,
  	"plugin": "acme/notes",
  	"version": "1.2.0",
  	"server": "server/plugin.js",
  	"migrations": ["migrations/0001_create_notes.sql"],
  	"client": {
  		"entry": "client/index-3x7k2c9a.js",
  		"stylesheet": "client/styles-1p8s0v2.css",
  		"catalog": "catalog.json"
  	}
  }
  ```

  Alle Pfade sind relativ zur Wurzel des Artefakts und nutzen `/`. `client` ist `null`, wenn das Plugin keinen Client-Teil hat; `migrations` ist leer, wenn es keine hat, sonst in der Reihenfolge, in der der Kernel sie anwendet. `format` steigt nur, wenn eine Instanz das Artefakt des vorigen Formats nicht mehr lesen kann; neue Felder kommen ohne neues Format hinzu, und ein Leser ignoriert Felder, die er nicht kennt.
- `server/`: der Server-Teil, mit `Bun.build` für Bun als ESM gebündelt. `@workbench/sdk` bleibt extern, weil die Instanz es bereitstellt; alles andere, auch die Contract-Pakete fremder Plugins, liegt im Bundle.
- `client/`: die Chunks des Client-Teils, für den Browser als ESM gebündelt, minifiziert, mit dem Hash des Inhalts im Namen, dazu das Stylesheet. `react`, `react-dom`, `@workbench/ui` und `@workbench/sdk/client` bleiben samt ihrer Unterpfade (`react/jsx-runtime`) als nackte Imports im Code: Alle Plugins einer Instanz teilen ein React und ein Designsystem, und die Shell muss sie den Chunks bereitstellen (etwa über eine Import-Map). Das ist Sache der Installation.
- Das Stylesheet enthält nur die Utilities der Klassen, die der Client-Teil nutzt: `@tailwindcss/cli` durchsucht genau die Module des Plugin-Pakets, die das Bundle des Client-Teils enthält, nicht den Server-Teil und nicht `@workbench/ui`. Es baut auf den Tokens von `@workbench/ui` (`var(--primary)`), definiert sie aber nicht: `@tailwindcss/cli` importiert das Theme von Tailwind und `@workbench/ui/theme.css` nur als Referenz. Die Tokens definiert das Stylesheet der Shell einmal für alle Plugins, damit Themes (hell, dunkel) auch für Plugins gelten. Dafür liegen die Tokens von `@workbench/ui` jetzt in `theme.css`, das `styles.css` importiert.
- `migrations/`: die SQL-Dateien unverändert.
- `catalog.json`: der Katalog als Daten, wie ihn die Shell erhält (ADR-0056): nur die Texte, die er nennt, fehlende Felder mit ihren Standardwerten.

Erwogen wurde ein Verzeichnis statt eines Archivs. Ein Archiv ist eine Datei mit einem Digest, die sich als Release-Asset hochladen und vor dem Entpacken prüfen lässt.

## `workbench-source.json`

Neben den Artefakten schreibt das Werkzeug `workbench-source.json`, die Beschreibung der Quelle:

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
				"sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
			}
		}
	],
	"signature": null
}
```

- `publisher` ist der Herausgeber aller Plugins der Quelle; eine Quelle hat genau einen.
- `plugins` ist nach Plugin-ID sortiert, damit derselbe Stand dieselbe Datei ergibt.
- `url` ist der Dateiname des Artefakts, aufgelöst gegen `--base-url`; das Werkzeug ergänzt dort einen fehlenden abschließenden `/` und nimmt nur `http` und `https` an.
- `sha256` ist der SHA-256 der Artefakt-Datei in Kleinbuchstaben-Hex. Eine Instanz installiert ein Artefakt nur, wenn der Digest stimmt.
- `signature` ist für eine Signatur über die Quelle reserviert und bis dahin `null`. Welches Verfahren signiert und was genau unterschrieben wird, legt eine eigene ADR fest; ein Leser dieses Formats ignoriert das Feld.
- Für `format` und unbekannte Felder gilt dasselbe wie im Artefakt.

## Veröffentlichen

`packages/build/templates/publish-plugins.yml` ist eine Vorlage für einen GitHub-Workflow, die ein Herausgeber in sein Repository kopiert: Bei einem Release baut sie die Artefakte mit der Release-URL als Basis und lädt sie samt `workbench-source.json` als Assets an das Release. Sie liegt nicht unter `.github/workflows`, weil sie im Repository der Workbench nichts veröffentlichen soll; sie folgt trotzdem denselben Regeln wie die Workflows dort (gepinnte Actions, Rechte nur am Job).

## Folgen

Mit dem Installieren aus einer Quelle (#81) wird ADR-0032 abgelöst: Die Instanz bündelt dann keine Client-Teile mehr beim eigenen Build, sondern lädt Artefakte, und die Shell stellt den Chunks React, `@workbench/ui` und `@workbench/sdk/client` bereit. Bis dahin gilt ADR-0032 mit ADR-0056 weiter; das Werkzeug ändert am Build der Instanz nichts.

Überholt durch ADR-0059: Schon vor #81 kommen die eingebauten Plugins als Artefakte aus einer eingebauten Quelle, die `bun run build` mit dem Werkzeug baut; ADR-0032 ist abgelöst, und die Shell stellt den Chunks die geteilten Module über eine Import Map bereit.
