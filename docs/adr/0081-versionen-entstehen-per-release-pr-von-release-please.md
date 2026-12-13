# Versionen entstehen per Release-PR von release-please; Kanäle folgen den Tags

Bisher entsteht eine Version, indem jemand einen Tag pusht (ADR-0024, ADR-0058). Welche Nummer er wählt, ob die drei `package.json` von Core, SDK und UI dazu passen (ADR-0074) und was sich seit der letzten Version geändert hat, hält niemand fest. Agenten, die Änderungen und Korrekturen beitragen, brauchen dafür feste Regeln: aus welchen Commits welcher Sprung folgt, auf welchen Branch eine Korrektur gehört, wie eine Vorabversion entsteht und wer eine Version freigibt. Die Bedienung steht in [docs/release.md](../release.md).

## Entscheidung

**release-please im Manifest-Modus** pflegt je Branch einen Release-PR. Er sammelt die Conventional Commits seit der letzten Version, schreibt den Changelog (Features, Bug Fixes, Performance, Reverts; alles andere versteckt) und setzt die Versionen. Gemergt ist er die Freigabe; danach legt release-please Tag und GitHub-Release an. Die Action ist per Commit-SHA gepinnt.

**Zwei Komponenten:** Die Wurzel des Repositorys ohne `packages/build` ist die Workbench mit dem Tag `vX.Y.Z`; sie schreibt dieselbe Version in die `package.json` von Core, SDK und UI. `packages/build` hat eine eigene Version und den Tag `build-vX.Y.Z`. Die Tags `sdk-vX.Y.Z` und `ui-vX.Y.Z`, auf die `publish-packages.yml` hört, setzt der Workflow `release-please` auf den Commit von `vX.Y.Z`. Damit geht ADR-0074 so weit, wie es offen ließ: Die gemeinsame Version hat einen führenden Tag, die Paket-Tags folgen ihm.

**Release-PRs, Tags und Backports entstehen mit dem Token einer eigenen GitHub App** (`actions/create-github-app-token`, per SHA gepinnt), nicht mit dem `GITHUB_TOKEN`. Was der `GITHUB_TOKEN` anlegt, startet keine Workflows; mit dem App-Token bekommen Release- und Backport-PRs ihren Lauf von `ci`, und die Tags starten `release.yml` und `publish-packages.yml` über ihren Push-Trigger, genau einmal je Tag. Das Token gilt nur für dieses Repository, je Job nur mit den nötigen Rechten, und verfällt nach einer Stunde. Fehlen App-ID oder Schlüssel, scheitert der Lauf; einen Rückfall auf den `GITHUB_TOKEN` gibt es nicht. `workflow_dispatch` bleibt an beiden Workflows, um eine Version von Hand erneut zu veröffentlichen.

**Vorabversionen** schaltet `"prerelease": true` am Eintrag einer Komponente in `release-please-config.json` ein (Strategie `prerelease`, Typ `beta.1`); `release-as` setzt einen Release Candidate, das Entfernen des Schalters die stabile Version.

**Kanäle:** `main` → `edge`; eine Vorabversion → ihre Version und `alpha`, `beta` oder `rc`, solange sie die höchste ihrer Art ist; eine stabile Version → `X.Y.Z`, `X.Y` und, wenn sie die höchste stabile ist, `stable` und `latest`. Wartungs-Branches `release/X.Y.x` entstehen nur bei Bedarf; Korrekturen landen zuerst auf `main` und kommen per Label `backport release/X.Y.x` und `korthout/backport-action` dorthin.

**Freigaben:** Einen Release-PR mit Patch-Sprung darf ein Orchestrator-Agent bei grüner CI und bestandener Verifikation mergen; Minor, Major, Vorabversionen und das Beenden einer Vorabphase gibt ein Mensch frei.

## Erwogen und verworfen

- **semantic-release.** Veröffentlicht bei jedem Push auf den Release-Branch ohne Zwischenschritt; eine Freigabe durch Menschen für Minor und Major wäre ein eigener Mechanismus. Monorepos mit mehreren Komponenten deckt es nur über Plugins ab, und seine Vorabversionen hängen an eigenen Branches (`beta`, `next`), die neben `main` gepflegt werden müssten.
- **changesets.** Die Version wählt der Autor je PR in einer Changeset-Datei statt sie aus den Commits abzuleiten. Das ist eine zweite Quelle neben den Conventional Commits, die das Repo schon nutzt, und braucht ein npm-Paket als Abhängigkeit.
- **release-plz.** Folgt demselben Release-PR-Modell, ist aber für Cargo-Workspaces gebaut und kennt keine `package.json`.
- **Das Plugin `linked-versions` für Core, SDK und UI als eigene Komponenten.** Die Workbench braucht den Tag `vX.Y.Z` ohne Komponente; eine solche Komponente ignoriert das Plugin, sodass die Versionen nicht gekoppelt wären. Eine einzige Komponente mit `extra-files` hält sie gleich, ohne dass ein Commit in `packages/sdk` anders zählt als einer im Core.
- **`release.yml` als wiederverwendbaren Workflow (`workflow_call`) aufrufen, mit dem Tag als Eingabe.** Der aufgerufene Workflow liefe im Kontext des Pushs auf `main`: `github.ref` wäre `main`, die Tags des Images, `pack.ts --tag` und die Identität der Signatur bräuchten die Version als zusätzliche Eingabe statt aus dem Tag. Der aufrufende Job bräuchte zudem `packages: write` und `id-token: write` außerhalb von `release.yml` und `publish-packages.yml`, was der Architekturtest aus ADR-0024 verbietet.
- **Beim `GITHUB_TOKEN` bleiben und `release.yml` und `publish-packages.yml` per `workflow_dispatch` auf den neuen Tag starten.** Das braucht kein Secret und veröffentlicht ebenfalls, aber Release- und Backport-PRs bekämen keinen Lauf von `ci`; ihn müsste vor jedem Merge jemand von Hand anstoßen, und ein vergessener Anstoß fällt bei einem Patch, den ein Agent mergen darf, niemandem auf.
- **Ein Personal Access Token.** Es hängt an einer Person: Verlässt sie das Projekt, bricht der Ablauf, und ihre Rechte reichen meist über dieses Repository hinaus. Ein feingranulares Token ließe sich begrenzen, läuft aber spätestens nach einem Jahr ab und muss von Hand erneuert werden. Die App ist unabhängig von Personen, ihr Token kurzlebig und je Job auf Rechte begrenzt; dafür ist ihr privater Schlüssel ein Secret, das gepflegt und rotiert werden muss.
- **Ein Tag `sha-…` je Commit auf `main`.** Bisher gibt es nur `edge`; wer einen bestimmten Stand braucht, nimmt den Digest. Das bleibt so.

## Folgen

- Das Repository braucht die Release-App mit der Variable `RELEASE_APP_ID` und dem Secret `RELEASE_APP_PRIVATE_KEY`; ohne sie entsteht keine Version. Tag-Regeln müssen der App das Anlegen der Tags erlauben.
- Wer den privaten Schlüssel der App hat, kann im Repository Code pushen, Tags setzen und damit Veröffentlichungen auslösen. Der Schlüssel liegt nur im Secret; rotiert wird nach [docs/release.md](../release.md#einmalig-einzurichten).
- Release-PRs und Backport-PRs erscheinen als Werk der App, nicht von `github-actions[bot]`.
- Jeder Merge auf `main` hält einen Release-PR offen, auch wenn nur versteckte Typen dazukamen.
- Der Merge eines Release-PRs baut neben der Version auch `edge` neu.
- Ein Commit im Core, der die Prüfregeln ändert, die das Werkzeug bündelt (ADR-0058), zählt nur für die Workbench. Soll das Werkzeug mit den neuen Regeln erscheinen, braucht es einen eigenen Commit in `packages/build`.
- Erscheinen Workbench und Werkzeug aus demselben Merge, kann der Lauf des Werkzeugs scheitern, bis SDK und UI in der Registry liegen; er wird dann neu gestartet.
- `pack.ts` vergibt den Dist-Tag `latest` an jede stabile Version; ein Patch auf einem Wartungs-Branch setzt ihn deshalb in der npm-Registry auf die ältere Linie zurück.
- ADR-0024 und ADR-0058 gelten weiter; ein von Hand gepushter Tag veröffentlicht wie bisher, bekommt aber keinen GitHub-Release.
