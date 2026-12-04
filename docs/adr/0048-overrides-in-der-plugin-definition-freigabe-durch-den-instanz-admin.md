# Overrides stehen in der Plugin-Definition, der Instanz-Admin gibt sie frei, die Shell setzt sie um

Stories 41 und 42 verlangen (#40), dass ein Plugin eine View oder einen Command eines anderen Plugins ersetzt, dass das erst nach Freigabe durch den Instanz-Admin wirkt und dass er die aktiven Overrides sieht und abschaltet. Das Glossar nennt das Override die vom Instanz-Admin freigegebene Ersetzung. Views und Commands stehen im Client-Teil (ADR-0037, ADR-0038); der Server kennt sie nicht.

## Deklaration in der Plugin-Definition

Ein Plugin nennt seine Overrides in `definePlugin({ overrides })`, jedes mit `defineOverride({ kind, target, replacement })` aus `@workbench/sdk`: `kind` ist `view` oder `command`, `target` der Name der ersetzten View oder des ersetzten Commands, `<plugin>.<id>`, und `replacement` die `id` der eigenen View oder des eigenen Commands im Client-Teil, beide `id` in camelCase. Der Kernel lehnt ein Plugin mit `invalid_manifest` ab, wenn ein Override keine dieser Formen hat, ein Ziel des Plugins selbst oder des Cores nennt, dasselbe Ziel zweimal ersetzt oder es mehr als 50 Overrides deklariert.

Erwogen wurden:

- die Deklaration im Client-Teil neben Views und Commands. Der Server kennte die Overrides dann nicht: Der Instanz-Admin könnte über HTTP-API, MCP und CLI nicht sehen, was er freigibt, und `core.approveOverride` nähme jedes Ziel an, auch eines, das kein Plugin ersetzen will.
- die Deklaration im Manifest als Capability. Eine Capability gibt der Kernel bei der Aktivierung; ein Override wirkt aber erst nach einer Entscheidung des Instanz-Admins zur Laufzeit, die er auch zurücknimmt.

## Freigabe

Der Core speichert jede Freigabe in `core.override_approvals` (Migration `0061_create_override_approvals.sql`), eine Zeile je Art und Ziel mit dem Plugin und dem Zeitpunkt. Der Primärschlüssel aus Art und Ziel sichert, dass höchstens ein Plugin ein Ziel ersetzt; gibt der Instanz-Admin das Override eines zweiten Plugins für dasselbe Ziel frei, lehnt der Core es mit `core.override_taken` (409) ab und nennt das Plugin, das es schon ersetzt. Erwogen wurde, mehrere Freigaben je Ziel zuzulassen und eine Reihenfolge festzulegen; welches Plugin dann gewinnt, wäre für den Instanz-Admin nicht zu sehen.

| Operation              | Was                                                                        | Wer           |
| ---------------------- | -------------------------------------------------------------------------- | ------------- |
| `core.listOverrides`   | jedes von einem aktiven Plugin deklarierte Override, mit `isApproved`      | jeder Akteur  |
| `core.approveOverride` | gibt ein deklariertes Override frei; `core.override_not_found` (404) sonst | Instanz-Admin |
| `core.revokeOverride`  | schaltet ein Override ab; idempotent, auch für ein nicht mehr deklariertes | Instanz-Admin |

Aktiv ist ein Override, das freigegeben ist und dessen Plugin es deklariert und aktiv ist. `core.listOverrides` liefert die Overrides ohne Seiten, nach Art, Ziel und Plugin: Ihre Zahl kommt aus den Definitionen der aktiven Plugins, je Plugin höchstens 50. Jeder Akteur darf sie lesen, weil die Shell jedes Nutzers die aktiven Overrides umsetzen muss; sie sagen nichts, was nicht schon `GET /api/operations` über die Plugins verrät. Erwogen wurde, die aktiven Overrides in `GET /api/plugins` mitzuliefern; die Route läse dann die Datenbank und wäre für MCP und CLI nicht zu erreichen, während eine Operation es auf allen Wegen ist.

`core.revokeOverride` verlangt keine Deklaration: Eine Freigabe eines Plugins, das nicht mehr aktiv ist, wirkt nicht, hält aber ihr Ziel; der Instanz-Admin muss sie abschalten können, um das Override eines anderen Plugins freizugeben, und `core.override_taken` nennt ihm dafür das Plugin.

Der Audit-Eintrag einer Freigabe und einer Abschaltung nennt Plugin, Art und Ziel des Overrides in eigenen Spalten (`override_plugin`, `override_kind`, `override_target`); `core.listInstanceAuditEntries` gibt sie als `override` aus.

## Umsetzung in der Shell

Die Shell fragt nach dem Login `core.listOverrides` neben `GET /api/plugins` und wendet die freigegebenen mit `applyOverrides` auf die Views und Commands an, die `loadClientPlugins` geladen hat. Eine ersetzte View behält ihren Namen und ihre erlaubten Regionen, nimmt aber Titel und Komponente der ersetzenden View: Gespeicherte Layouts und `openView` des ersetzten Plugins zeigen so die ersetzende View, ohne dass ein Layout sich ändert. Ein ersetzter Command behält seinen Namen und sein Default-Tastenkürzel, damit persönliche Tastenkürzel weiter wirken, und nimmt Titel und Aktion des ersetzenden; ruft er eine Operation auf, blendet die Shell ihn über die Operation des ersetzenden Plugins aus (ADR-0037). Fehlt ersetzte oder ersetzende View oder Command im Client-Teil, bleibt alles, wie es ist.

Erwogen wurde, die ersetzte View zu entfernen und die ersetzende unter ihrem eigenen Namen zu zeigen. Jedes gespeicherte Layout nennte dann eine fehlende View, und die Commands des ersetzten Plugins öffneten nichts mehr.

## Consequences

- Ein Override wirkt erst nach dem nächsten Laden der Shell; eine Freigabe oder Abschaltung erreicht eine offene Shell nicht.
- Die ersetzende View und der ersetzende Command bleiben auch unter ihrem eigenen Namen erreichbar.
- Die Freigabe gilt für Plugin, Art und Ziel, nicht für die `replacement`: Ändert ein Update des Plugins die ersetzende View, gilt die Freigabe weiter. Ebenso gilt sie wieder, wenn ein Plugin nach einer Deaktivierung wieder aktiv wird.
- Die Shell hat noch keinen Dialog für die Freigabe; der Instanz-Admin gibt über HTTP-API, MCP oder CLI frei.
