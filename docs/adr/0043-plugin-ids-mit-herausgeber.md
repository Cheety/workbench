# Plugin-IDs mit Herausgeber: `herausgeber/name`, Schema `plugin_<herausgeber>__<name>`, Namen für HTTP, MCP und CLI aus der vollen ID

Stories 44 bis 47 verlangen (#84, Spec #81), dass zwei Plugins gleichen Namens von verschiedenen Herausgebern nebeneinander laufen. Ein Plugin heißt deshalb `herausgeber/name`; die eingebauten Plugins heißen `workbench/…`. Bisher hieß ein Plugin nur `name` (`[a-z][a-z0-9-]*`), sein Schema `plugin_<name>`. Die Umstellung ist eine Massenänderung über alle Plugins und den Core, freigegeben in #81 am 2026-12-02. Weil noch kein Deployment läuft, gibt es keine Übergangsphase: Der alte Name ist ab sofort ungültig.

## Format der ID

Eine Plugin-ID ist `<herausgeber>/<name>`. Herausgeber und Name bestehen je aus Kleinbuchstaben und Ziffern, Bindestriche nur einzeln zwischen ihnen: `[a-z0-9]+(-[a-z0-9]+)*`. Ein Abschnitt beginnt und endet also nicht mit `-` und enthält kein `--`. Die Regel steht einmal in `packages/core/src/plugin-id.ts`; `owner.ts` leitet daraus das Muster für `core` oder eine Plugin-ID ab, das die Namen von Operationen, Rechten, Events, Settings, Commands und Jobs vor ihrem Punkt tragen.

Die Abschnittsregel macht den Schema-Namen eindeutig. Der Schema-Name ersetzt `-` durch `_`; erlaubte die ID `-` am Rand eines Abschnitts oder doppelt, fielen `a-/b` und `a/-b` oder `a--b/c` und `a/b-c` auf denselben Schema-Namen. So steht `_` im Schema-Namen nur einzeln zwischen zwei Zeichen eines Abschnitts, und das erste `__` ist immer die Grenze zwischen Herausgeber und Name.

Ein Abschnitt darf mit einer Ziffer beginnen (`4tune/2do`), wie ein npm-Scope. Den Buchstaben am Anfang, den Postgres für einen Bezeichner ohne Anführungszeichen verlangt, liefert das Präfix `plugin_`.

Erwogen wurden:

- `[a-z0-9-]+` je Abschnitt, wie das Ticket es knapp nennt, mit `_` statt `-` im Schema. Dann fallen verschiedene IDs auf dasselbe Schema, und ein Plugin läse die Tabellen eines anderen.
- ein Herausgeber, der mit einem Buchstaben beginnen muss, wie bisher der Plugin-Name. Das schließt Herausgeber aus, deren Name mit einer Ziffer beginnt, ohne dass Postgres oder ein Transport es verlangt.
- `@herausgeber/name` wie ein npm-Paket. Das `@` trägt keine Information, kommt in keinem Transport ohne Kodierung durch und verwechselt die Plugin-ID mit dem Namen des Plugin-Pakets.
- `herausgeber.name`. Der Punkt trennt schon das Plugin von der Operation, dem Recht, dem Event und dem Setting (`reference.createNote`); mit ihm in der ID ließe sich der Name nicht mehr an seinem ersten Punkt teilen.

## Schema-Name `plugin_<herausgeber>__<name>` innerhalb von 63 Bytes

Das Schema eines Plugins heißt `plugin_<herausgeber>__<name>`, `-` jeweils durch `_` ersetzt: `workbench/reference` hat `plugin_workbench__reference`, `acme/sticky-notes` `plugin_acme__sticky_notes`. Postgres kürzt einen Bezeichner über 63 Bytes still; zwei lange IDs teilten sich sonst ein Schema. Eine ID, deren Schema-Name länger wäre, ist deshalb ungültig. Weil die ID nur ASCII enthält, sind Bytes Zeichen: Herausgeber und Name haben zusammen höchstens 54 Zeichen (63 − `plugin_` − `__`), die ID samt `/` höchstens 55. Bildung und Prüfung sind reine Funktionen (`pluginSchemaName()` in `schema-name.ts`, `pluginIdProblem()` in `plugin-id.ts`) und ohne Datenbank getestet.

Erwogen wurde, einen zu langen Schema-Namen mit einem Hash zu kürzen. Dann wäre der Name nicht mehr aus der ID abzulesen, ein Betreiber fände das Schema eines Plugins nicht ohne Werkzeug, und die Grenze verschöbe sich nur.

## Namen in der Fachsprache tragen die volle ID

Alles, was bisher `<plugin>.` vorne trug, trägt jetzt die volle ID: Operationen `<herausgeber>/<name>.<verbObjekt>` (`workbench/reference.createNote`), Rechte (`workbench/reference.note.read`), Events (`workbench/reference.NoteCreated`) samt Event-Abo `event:workbench/reference.NoteCreated`, Settings (`workbench/reference.noteOrder`), Commands, Jobs und Fehlercodes einer Operation (`workbench/reference.<code>`). Logs, Ladefehler (`plugin`), Audit (`operation`, Rechte, Settings), `PLUGINS`, `requires` und `layoutPlugin` nennen ebenfalls die volle ID. Der Core heißt weiter `core`, ohne Herausgeber; weil eine Plugin-ID immer `/` enthält, kann kein Plugin mehr `core` heißen, und die eigene Prüfung darauf entfällt.

Die CHECKs der Spalten in `core`, die diese Namen halten (`role_rights`, Settings und Sperren, `audit_entries.setting`, `shortcuts`, `objects`, `layouts`, `workspace_layouts`, `service_accounts.plugin`), ersetzt die neue Migration `0057_name_plugins_with_publisher.sql`; angewandte Migrationen bleiben unverändert (ADR-0008). Sie wandelt keine bestehenden Zeilen um: Es gibt kein Deployment, und die Entwicklungsdatenbank aus `compose.dev.yaml` hält alles nur im Arbeitsspeicher.

## HTTP-Pfad: die ID mit ihrem `/` im Pfad

Der Pfad einer Operation enthält ihren Namen unverändert: `POST /api/workspaces/{workspace}/operations/workbench/reference.createNote`, auf der Instanz `POST /api/operations/<operation>`. Der Name einer Operation eines Plugins belegt damit zwei Segmente, die des Cores eines. Der Router nimmt nach `operations/` ein oder zwei Segmente; ein als `%2F` kodierter Schrägstrich führt zur selben Operation. Das CLI kodiert jedes Segment einzeln und schickt den Schrägstrich unkodiert. Im API-Vertrag (`docs/openapi.json`) steht jede Operation unter genau diesem Pfad, ihre `operationId` ist ihr Name.

Erwogen wurden:

- `/` als `%2F` in einem Segment. Viele Proxys und Server dekodieren `%2F` vor dem Routing oder lehnen es ab (nginx, Apache mit `AllowEncodedSlashes Off`); der Pfad hinge vom Weg zur Instanz ab.
- ein eigenes Segment für den Herausgeber, etwa `/operations/{herausgeber}/{name}.{operation}` im Vertrag. Der Core hat keinen Herausgeber und bräuchte eine zweite Form; der Pfad wiche vom Namen der Operation ab, den Liste, Audit und Fehler nennen.
- `/` durch ein anderes Zeichen ersetzen (`workbench~reference.createNote`). Dann gäbe es neben dem Namen eine zweite Schreibweise, die jeder Client kennen müsste.

## MCP-Tool: `__` für `/`, `_` für `.`, höchstens 64 Zeichen

MCP-Clients nehmen in einem Tool-Namen nur Buchstaben, Ziffern, `_` und `-` sicher an, viele höchstens 64 Zeichen. Der Name eines Tools ist der Name der Operation mit `__` statt `/` und `_` statt `.`: `workbench__reference_createNote`, für den Core weiter `core_listWorkspaces`. Kein Teil eines Operationsnamens enthält `_` (ID ohne `_`, Operation in camelCase), deshalb ist die Abbildung umkehrbar und zwei Operationen bekommen nie denselben Tool-Namen; `__` kommt nur in Tools von Plugins vor. Eine Operation, deren Tool-Name länger als 64 Zeichen wäre, macht das Manifest ungültig (`invalid_manifest`), statt im Client still zu fehlen; bei der längsten ID (55 Zeichen) bleiben 8 Zeichen für die Operation, bei üblichen IDs weit mehr.

Erwogen wurden:

- `_` für `/` wie für `.` (`workbench_reference_createNote`). Das wäre ebenfalls eindeutig und ein Zeichen kürzer, aber die Grenze zwischen Herausgeber und Name sähe aus wie die zur Operation; `__` steht an derselben Stelle wie im Schema-Namen.
- `-` für `/`. Herausgeber und Name enthalten selbst `-`; `acme-x/y` und `acme/x-y` hätten denselben Tool-Namen.
- lange Tool-Namen mit einem Hash kürzen. Ein Mensch, der Tools in einem Client sieht, erkennte die Operation nicht mehr; die Prüfung beim Laden zeigt das Problem dem Autor des Plugins, bevor ein Client es sieht.
- `.` und `/` im Tool-Namen lassen, wie es neuere Fassungen der MCP-Spezifikation teils erlauben. Verbreitete Clients und Modell-APIs lehnen beides ab.

## CLI: die ID als erstes Wort

Das CLI-Kommando einer Operation ist die ID und der Name der Operation in kebab-case: `workbench workbench/reference create-note`, für den Core weiter `workbench core list-workspaces`. Der Schrägstrich ist in einem Shell-Wort ohne Anführungszeichen erlaubt; Herausgeber und Name in zwei Wörter zu teilen, gäbe dem Core und den Plugins verschieden viele Wörter.

## Ladefehler `invalid_plugin_id`

Eine ungültige Plugin-ID (ohne Herausgeber, mit anderen Zeichen als oben oder mit einem Schema-Namen über 63 Bytes) ist ein Ladefehler mit dem eigenen Grund `invalid_plugin_id`, statt `invalid_manifest` oder eines Abbruchs des Starts: Das ist nach der Umstellung der häufigste Fehler eines bestehenden Plugins und seiner Instanz-Config, und der Betreiber erkennt ihn am Grund, während die übrigen Plugins starten. Der Kernel prüft die ID an zwei Stellen:

- Ein Eintrag in `PLUGINS`, der keine Plugin-ID ist (etwa `reference` statt `workbench/reference`), wird beim Laden mit `invalid_plugin_id` abgelehnt. Die Instanz-Config lehnt nur noch leere Einträge ab.
- Fehlt `manifest.name` oder ist es keine Plugin-ID, wird das Plugin mit `invalid_plugin_id` abgelehnt, auch wenn das Manifest weitere Mängel hat.

`workbench.plugin.name` in der `package.json` wird selbst kein Ladefehler: Ein Ladefehler gehört zu einem in `PLUGINS` aktivierten Plugin (GLOSSARY.md, README), und ein Paket mit ungültiger ID kann nur unter genau diesem ungültigen Namen aktiviert sein. Der Kernel überspringt es deshalb wie bisher (`plugin package ignored` mit Verzeichnis und Grund), und wer es unter diesem Namen aktiviert, erhält für den Eintrag `invalid_plugin_id`; zusammen nennen beide das Paket und den Grund.

Erwogen wurden:

- ein Paket mit ungültiger ID entdecken und seinen Ladefehler melden, auch ohne dass `PLUGINS` es nennt. Das widerspricht der Regel, dass Mängel eines nicht aktivierten Plugins kein Ladefehler sind und von ihm kein Code läuft; eine Instanz mit vielen Paketen im Image meldete Fehler für Plugins, die niemand gewählt hat.
- eine ungültige ID in `PLUGINS` weiter als ungültige Umgebungsvariable behandeln. Dann bricht der Start einer Instanz ab, die nach der Umstellung nur noch `reference` statt `workbench/reference` nennt, und der eigene Grund erschiene nie für die Instanz-Config.

## Generator

`bun run create-plugin --name <herausgeber>/<name>` legt das Verzeichnis `packages/plugin-<herausgeber>--<name>` mit dem Paket `@<herausgeber>/plugin-<name>` an, für `acme/sticky-notes` also `packages/plugin-acme--sticky-notes` mit `@acme/plugin-sticky-notes`. Weil kein Abschnitt einer ID `--` enthält, ist `--` die Grenze zwischen Herausgeber und Name, und zwei Plugins gleichen Namens verschiedener Herausgeber (Story 45) bekommen verschiedene Verzeichnisse; der Paketname trennt sie über den Scope. Gibt es das Verzeichnis schon, schreibt der Generator wie bisher nichts (`package_exists`, ADR-0041).

Die eingebauten Plugin-Pakete behalten ihre Verzeichnisse `packages/plugin-reference` und `packages/plugin-default-layout`; nach der Regel hießen sie `plugin-workbench--reference` und `plugin-workbench--default-layout`. Sie sind nicht generiert, und kein Code leitet aus dem Verzeichnis eine ID ab: Die ID steht in der `package.json`. Ihre Paketnamen `@workbench/plugin-reference` und `@workbench/plugin-default-layout` folgen der Regel.

Erwogen wurden:

- `packages/plugin-<name>` ohne Herausgeber. Dann kollidiert `other/notes` mit `acme/notes` im selben Repository.
- `packages/plugin-<herausgeber>-<name>`. Herausgeber und Name enthalten selbst `-`; `a-b/c` und `a/b-c` fielen auf dasselbe Verzeichnis.
- `packages/<herausgeber>/plugin-<name>`. Das Repository sucht Plugin-Pakete und Workspaces nur eine Ebene tief unter `packages/` (`packages/*`); eine zweite Ebene bräuchte eine geänderte Workspace-Konfiguration.

## Consequences

- Jeder Name, den ein Aufrufer sieht, ändert sich: Pfade, Tool-Namen, CLI-Kommandos, Rechte in eigenen Rollen, Settings, Tastenkürzel, Fehlercodes. Gespeicherte Werte unter alten Namen gibt es nicht, weil kein Deployment läuft; eine lokale Datenbank mit alten Zeilen bricht beim Prüfen der neuen CHECKs ab und ist neu anzulegen.
- Listen nach Namen sortiert (Operationen, Settings) führen Plugins eines Herausgebers vor `c` jetzt vor dem Core.
- Die Grenze von 64 Zeichen für Tool-Namen gilt auch für ein Plugin, das niemand über MCP ruft.
- Dass der Herausgeber `workbench` den eingebauten Plugins vorbehalten ist (Story 8), prüft bisher nur der Generator: Er legt kein Paket mit diesem Herausgeber an (`reserved_publisher`). Beim Laden prüft der Core es nicht, weil jedes Plugin aus einem Paket des Repositorys kommt und eingebaute sich von anderen nicht unterscheiden; eine Quelle, die `workbench` beansprucht, lehnt der Core mit den Quellen ab (#90).
