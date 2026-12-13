# Versionen und Veröffentlichung

Wie aus Commits Versionen werden, welche Tags und Kanäle sie bekommen und wer was freigibt. Warum es so geschnitten ist, steht in [ADR-0081](adr/0081-versionen-entstehen-per-release-pr-von-release-please.md); wie das Image gebaut, geprüft und signiert wird, in [ADR-0024](adr/0024-release-ruft-ci-als-wiederverwendbaren-workflow.md); was als Paket erscheint, in [ADR-0058](adr/0058-sdk-ui-und-build-werkzeug-in-github-packages.md).

„Release“ meint in der Fachsprache den Stand der Shell aus `bun run build` ([GLOSSARY.md](../GLOSSARY.md)). Hier geht es um etwas anderes: um **Versionen** nach Semantic Versioning, ihre **Tags**, den **GitHub-Release** zu einem Tag und den **Release-PR**, der eine Version vorschlägt. Die beiden letzten Namen kommen von GitHub und release-please.

## Komponenten und Tags

release-please verwaltet zwei Komponenten. Ihre aktuellen Versionen stehen in [`.release-please-manifest.json`](../.release-please-manifest.json), ihre Regeln in [`release-please-config.json`](../release-please-config.json).

| Komponente     | Pfad im Repo                 | Version steht in                                                                | Tags                                        | erscheint als                                                                     |
| -------------- | ---------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------- |
| Workbench      | alles außer `packages/build` | Manifest `"."`, `packages/core`, `packages/sdk`, `packages/ui` (`package.json`) | `vX.Y.Z`, dazu `sdk-vX.Y.Z` und `ui-vX.Y.Z` | Image `ghcr.io/cheety/workbench`, `@cheety/workbench-sdk`, `@cheety/workbench-ui` |
| Build-Werkzeug | `packages/build`             | Manifest `"packages/build"`, `packages/build/package.json`                      | `build-vX.Y.Z`                              | `@cheety/workbench-build`                                                         |

Core, SDK und UI tragen eine gemeinsame Version (ADR-0074); ein Test hält die drei `package.json` gleich. Das Werkzeug hat eine eigene (ADR-0058). Den Tag `vX.Y.Z` legt release-please an, die Tags `sdk-v…` und `ui-v…` auf denselben Commit der Workflow `release-please` (siehe [Ablauf](#ablauf)). Die Changelogs stehen in `CHANGELOG.md` und `packages/build/CHANGELOG.md`; release-please legt sie mit dem ersten Release-PR an.

## Commit-Typen und Versionssprung

Commits folgen Conventional Commits mit dem Modul als Scope (`fix(chat): …`). Gemergt wird mit Merge-Commits; release-please liest die Commits des Branches, nicht den Titel des PRs. Den Sprung bestimmt der stärkste Commit seit der letzten Version der Komponente:

| Commit                                                      | ab 1.0.0 | vor 1.0.0 | im Changelog      |
| ----------------------------------------------------------- | -------- | --------- | ----------------- |
| `fix:`                                                      | Patch    | Patch     | Bug Fixes         |
| `perf:`                                                     | Patch    | Patch     | Performance       |
| `revert:`                                                   | Patch    | Patch     | Reverts           |
| `feat:`                                                     | Minor    | Minor     | Features          |
| `feat!:`, `fix!:` oder Footer `BREAKING CHANGE: …`          | Major    | Minor     | in seiner Sektion |
| `chore`, `docs`, `style`, `refactor`, `test`, `build`, `ci` | Patch    | Patch     | versteckt         |

Vor 1.0.0 erhöht ein Breaking Change die Minor-Version (`bump-minor-pre-major`), wie ADR-0058 es für `0.x` festlegt. Auch versteckte Typen lösen einen Release-PR aus; enthält er nur sie, schlägt er einen Patch mit leerem Changelog vor, und man lässt ihn offen, bis etwas Sichtbares dazukommt. Ein Commit gehört zu der Komponente, deren Pfad er berührt; einer, der beide berührt, zählt für beide.

## Branches, Tags und Kanäle

| Ref                                  | Image-Tags                                                                                             | npm-Dist-Tag | GitHub-Release           |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------ | ------------ | ------------------------ |
| Push auf `main`                      | `edge`                                                                                                 | –            | –                        |
| `vX.Y.Z-alpha.N`, `-beta.N`, `-rc.N` | `X.Y.Z-beta.N` (exakt); `alpha`, `beta` oder `rc`, solange sie die höchste ihrer Art ist               | `next`       | als Pre-Release markiert |
| `vX.Y.Z`                             | `X.Y.Z`; `X.Y` für den höchsten Patch der Linie; `stable` und `latest` für die höchste stabile Version | `latest`     | stabil                   |

`stable` und `latest` landen nie auf einer Vorabversion, und ein Patch einer älteren Linie nimmt sie der neuesten nicht weg: Das entscheidet der Schritt `versions` in `release.yml` anhand aller Tags. Ein Tag `sha-…` für Commits auf `main` gibt es nicht; `edge` zeigt immer auf den Kopf von `main`.

Ein Wartungs-Branch `release/X.Y.x` entsteht nur bei Bedarf, wenn eine Korrektur für eine Linie erscheinen muss, auf der `main` schon weiter ist. Er wird vom höchsten Tag der Linie abgezweigt, also von `vX.Y.0` oder dem letzten Patch, der noch aus `main` erschien:

```sh
git push origin vX.Y.Z:refs/heads/release/X.Y.x
```

Danach bekommt er einen ersten PR auf sich selbst, der in seiner `release-please-config.json` `"versioning": "always-bump-patch"` und `"make-latest": false` setzt: Auf der Linie erscheinen nur Patches, und ihr GitHub-Release verdrängt nicht den der neuesten Version. Auf dem Branch selbst ist `"prerelease"` immer `false`. Für die Pakete gilt das noch nicht: `pack.ts` vergibt jeder stabilen Version den Dist-Tag `latest`, ein Patch auf einem Wartungs-Branch setzt ihn also auf die ältere Linie zurück.

## Welcher Base-Branch

**Upstream first:** Jede Änderung landet zuerst auf `main`. Ein Wartungs-Branch bekommt sie nur per Backport.

| Änderung                                                     | Base-Branch     | danach                                          |
| ------------------------------------------------------------ | --------------- | ----------------------------------------------- |
| Feature, Refactoring, Doku, CI                               | `main`          | –                                               |
| Korrektur, die nur die aktuelle Linie betrifft               | `main`          | –                                               |
| Korrektur, die auch eine gepflegte ältere Linie braucht      | `main`          | Label `backport release/X.Y.x`                  |
| Korrektur, die es auf `main` nicht mehr gibt (Code entfernt) | `release/X.Y.x` | im PR begründen, warum `main` sie nicht braucht |
| Feature-Flag-Stufe wechseln                                  | `main`          | –                                               |

Auf einen Wartungs-Branch kommen nur `fix:`, `perf:` und `revert:`, nie `feat:`.

## Backport

Ein gemergter PR mit dem Label `backport release/X.Y.x` wird von [`backport.yml`](../.github/workflows/backport.yml) per `korthout/backport-action` auf `release/X.Y.x` gepickt; das Ergebnis ist ein neuer PR gegen den Wartungs-Branch. Das Label muss im Repository existieren, bevor man es setzt (`gh label create "backport release/X.Y.x"`). Es darf vor oder nach dem Merge gesetzt werden: Labels, die beim Merge schon da sind, ergeben je einen PR; ein nachträglich gesetztes Label ergibt nur den PR für seinen Branch, frühere Labels werden nicht noch einmal verarbeitet. Ein Label, das mit `backport ` beginnt, aber nicht genau `backport <branch>` lautet, lässt den Lauf mit einer Fehlermeldung scheitern. Lässt sich der Commit nicht konfliktfrei picken, kommentiert die Action den ursprünglichen PR; dann von Hand mit `git cherry-pick -x` einen PR gegen den Branch öffnen. PRs aus Forks werden nicht automatisch zurückportiert. Die Labels legt ein Maintainer pro Wartungs-Branch einmal an.

## Ablauf

1. Jeder Push auf `main` oder `release/X.Y.x` startet [`release-please.yml`](../.github/workflows/release-please.yml). release-please öffnet oder aktualisiert je Branch einen Release-PR pro Komponente mit Changelog, neuer Version im Manifest und in den `package.json`.
2. Wer den Release-PR mergt, gibt die Version frei (siehe [Freigaben](#freigaben)).
3. Auf den Merge hin legt release-please Tag und GitHub-Release an. Für die Workbench setzt der Workflow danach `sdk-vX.Y.Z` und `ui-vX.Y.Z` auf denselben Commit.
4. Die neuen Tags starten `release.yml` (`vX.Y.Z`) und `publish-packages.yml` (`sdk-v…`, `ui-v…`, `build-v…`) über ihren Push-Trigger, genau einmal je Tag: `ci` als Gate, dann Bauen, Prüfen, Signieren und Veröffentlichen.

Release-PRs, Tags und Backport-PRs entstehen mit einem Installations-Token der Release-App (siehe [Einmalig einzurichten](#einmalig-einzurichten)), nicht mit dem `GITHUB_TOKEN`: Was ein Workflow mit dem `GITHUB_TOKEN` anlegt, startet keine weiteren Workflows. Mit dem App-Token bekommen Release- und Backport-PRs ihren Lauf von `ci`, und die Tags starten die Veröffentlichung wie ein von Hand gepushter Tag. Fehlen Variable oder Secret der App, scheitert der Lauf am Schritt `app-token`; einen Rückfall auf den `GITHUB_TOKEN` gibt es nicht.

Um eine Version erneut zu veröffentlichen, etwa nach einem gescheiterten Lauf, startet ein Maintainer `release.yml` oder `publish-packages.yml` von Hand (_Run workflow_) mit dem Tag als Ref. Ein von Hand gepushter Tag veröffentlicht ebenfalls, bekommt aber keinen GitHub-Release.

Erscheinen Workbench und Werkzeug aus demselben Merge, kann der Lauf für `build-v…` an der Prüfung scheitern, dass SDK und UI in der Registry liegen, weil deren Läufe noch nicht fertig sind. Dann den Lauf des Werkzeugs neu starten, sobald SDK und UI erschienen sind.

## Vorabversionen

Die Config setzt dauerhaft `"versioning": "prerelease"` und `"prerelease-type": "beta.1"`; ob eine Komponente Vorabversionen bekommt, schaltet allein `"prerelease"` an ihrem Eintrag unter `packages`. So läuft eine Beta-Phase der Workbench:

1. **Beta beginnen:** Ein PR setzt in `release-please-config.json` unter `packages["."]` `"prerelease": true`. Der nächste Release-PR schlägt statt `0.3.0` dann `0.3.0-beta.1` vor; jeder weitere gemergte Release-PR zählt hoch (`-beta.2`, …), auch bei `feat:` oder Breaking Changes.
2. **Release Candidate:** Ein PR setzt am selben Eintrag `"release-as": "0.3.0-rc.1"`. Der nächste Release-PR schlägt diese Version vor. Der PR, der die Phase danach fortsetzt oder beendet, entfernt `release-as` wieder; weitere Versionen zählen dann `-rc.2`, `-rc.3` hoch.
3. **Alpha** statt Beta: `"prerelease-type": "alpha.1"` am Eintrag, vor dem ersten Release-PR der Phase.
4. **Stabil setzen:** Ein PR entfernt `"prerelease": true` wieder (und ein noch gesetztes `release-as`). Der nächste Release-PR schlägt `0.3.0` vor, also die Version ohne Vorabkennung.

Ein GitHub-Release mit Vorabkennung wird als Pre-Release markiert, sein Image bekommt den Kanal-Tag (`beta`), seine Pakete den Dist-Tag `next`. Für das Werkzeug gilt dasselbe an `packages["packages/build"]`.

## Freigaben

| Was                                                       | wer darf mergen                                                                                                                 |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Release-PR mit Patch-Sprung                               | auch ein Orchestrator-Agent, wenn `ci` grün ist und die Verifikation nach [docs/verification.md](verification.md) bestanden hat |
| Release-PR mit Minor- oder Major-Sprung                   | nur ein Mensch                                                                                                                  |
| Release-PR einer Vorabversion                             | nur ein Mensch                                                                                                                  |
| PR, der eine Vorabphase beendet (`"prerelease"` entfernt) | nur ein Mensch                                                                                                                  |

Vor einer Minor- oder Major-Version wird eine Vorabphase empfohlen, damit das Image unter `beta` oder `rc` laufen kann, bevor `stable` wechselt.

## Feature-Flags

Unfertige Funktionen landen hinter einem Laufzeit-Flag auf `main`, statt auf einem langlebigen Branch zu warten. Stufen, Regeln und das Register stehen in [docs/feature-flags.md](feature-flags.md).

## Einmalig einzurichten

Diese Schritte macht ein Maintainer; kein Workflow tut sie:

- **Release-App:** eine GitHub App, die nur in diesem Repository installiert ist, mit den Repository-Rechten _Contents_, _Pull requests_ und _Issues_ je Lesen und Schreiben (_Metadata_ Lesen kommt automatisch), ohne Webhook. _Actions_ braucht sie nicht. Ihre App-ID steht in der Repository-Variable `RELEASE_APP_ID`, ihr privater Schlüssel (PEM) im Repository-Secret `RELEASE_APP_PRIVATE_KEY`. Die Workflows fordern je Job nur die Rechte an, die er braucht: release-please _Contents_, _Issues_, _Pull requests_; das Setzen der Paket-Tags _Contents_; der Backport _Contents_ und _Pull requests_. Das Token gilt nur für dieses Repository und verfällt nach spätestens einer Stunde.
- **Schlüssel rotieren:** In den Einstellungen der App einen neuen privaten Schlüssel erzeugen, `RELEASE_APP_PRIVATE_KEY` ersetzen, einen Lauf von `release-please` abwarten (etwa nach dem nächsten Merge auf `main`) und danach den alten Schlüssel in der App löschen. Ist ein Schlüssel kompromittiert, ihn sofort löschen; bis das Secret ersetzt ist, scheitern die Läufe.
- **Labels** `backport release/X.Y.x` je Wartungs-Branch, angelegt mit `gh label create "backport release/X.Y.x"`.
- **Branch-Schutz** für `main` und `release/*.x`, sofern gewünscht: Release-PRs und Backports gehen als PR durch denselben Schutz wie jeder andere PR, die App braucht nur dann einen Bypass, wenn eine Regel das Anlegen oder Aktualisieren von Branches unter `release-please--*` oder `backport-*` verbietet. Eine Regel für Tags muss der App das Anlegen von `v*`, `sdk-v*`, `ui-v*` und `build-v*` erlauben, etwa als Eintrag in der Bypass-Liste des Rulesets.

Der Startpunkt steht in der Config: Beide Komponenten beginnen bei `0.1.0`, und `bootstrap-sha` begrenzt die Suche nach Commits auf die Zeit nach dem Stand von `main`, auf dem dieser Ablauf entstand. Der erste Release-PR erscheint mit dem Merge, der ihn einführt, und schlägt `0.1.1` vor, weil bis dahin nur versteckte Typen dazugekommen sind.
