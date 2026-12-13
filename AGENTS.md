# AGENTS.md

Die Workbench: selbst gehostete, erweiterbare Arbeitsoberfläche als Bun-Monorepo; der Core lädt Plugins, jede fachliche Funktion ist ein Plugin.

- [GLOSSARY.md](GLOSSARY.md): die Fachsprache. Namen in Code, Tests und Logs nutzen ihre Begriffe.
- `bun run check` ist das Gate: Format und Lint (Biome), Typen, alle Tests samt Architekturtests, gegen das Postgres aus `compose.dev.yaml`. Vor jedem Commit grün sehen; die CI ruft genau diesen Befehl.
- [docs/coding_standards.md](docs/coding_standards.md): die Ermessensfragen, die keine Prüfung entscheidet. Vor dem Schreiben von Code lesen.
- [docs/verification.md](docs/verification.md): wie man Datenbank und Server startet, Health, Migrationen und Ladefehler prüft, um zu zeigen, dass eine Änderung wirkt.
- [README.md](README.md): das Verhalten, das ein Betreiber sieht (Umgebungsvariablen, Log-Einträge, Ladefehler, Migrationen, Contract). Ändert sich davon etwas, im selben Commit nachziehen.
- [docs/adr/](docs/adr/): warum der Code so geschnitten ist.
- [docs/release.md](docs/release.md): wie Versionen, Tags und Kanäle entstehen. Die Regeln für Agenten stehen unten.

## Versionen und Branches

- **Base-Branch:** immer `main` (upstream first). Ein Wartungs-Branch `release/X.Y.x` bekommt eine Korrektur nur per Label `backport release/X.Y.x` am gemergten PR auf `main`; direkt gegen ihn nur, wenn es den Code auf `main` nicht mehr gibt, mit Begründung im PR. Auf Wartungs-Branches nur `fix`, `perf`, `revert`.
- **Commit-Typ bestimmt die Version:** `fix`/`perf`/`revert` → Patch, `feat` → Minor, `!` oder `BREAKING CHANGE:` → Major (vor 1.0.0 Minor). `chore`, `docs`, `style`, `refactor`, `test`, `build`, `ci` erscheinen nicht im Changelog. Einen sichtbaren Fix nie als `chore` tarnen, einen Breaking Change nie ohne `!`.
- **Keine Versionen von Hand:** `package.json`-Versionen, `.release-please-manifest.json`, `CHANGELOG.md` und Tags pflegt release-please. Keine Tags pushen.
- **Release-PRs mergen:** Patch nur bei grüner `ci` und bestandener Verifikation ([docs/verification.md](docs/verification.md)); Minor, Major, Vorabversionen und das Beenden einer Vorabphase nur nach Freigabe durch einen Menschen. Ein Release-PR bekommt `ci` nicht von selbst, siehe [docs/release.md](docs/release.md#ablauf).
- **Unfertige Funktionen** hinter ein Laufzeit-Flag nach [docs/feature-flags.md](docs/feature-flags.md); jeder Stufenwechsel ist ein `feat(<modul>):`-Commit mit Eintrag im Register.

## Agent skills

### Issue tracker

Issues live in GitHub Issues of `Cheety/workbench`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
