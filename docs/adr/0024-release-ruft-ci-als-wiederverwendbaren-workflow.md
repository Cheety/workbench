# Der Workflow `release` ruft `ci` als wiederverwendbaren Workflow, prüft den gepushten Digest und veröffentlicht genau ihn

Das Image aus ADR-0020 kommt als `ghcr.io/cheety/workbench` in die GitHub Container Registry (ADR-0006, Stories 76, 87, 88, 89): `edge` bei jedem Push auf `main`, `X.Y.Z`, `X.Y` und `latest` bei jedem Tag `vX.Y.Z`, für `linux/amd64` und `linux/arm64`, mit SBOM und Build-Provenance. Veröffentlicht wird nur, was `bun run check` und `scripts/smoke-test.sh` bestanden hat, und zwar genau das Image, das der Smoke-Test geprüft hat.

## Auslöser und Gate

Überholt durch ADR-0081: Die Tags `vX.Y.Z` legt release-please beim Merge eines Release-PRs an und startet `release` per `workflow_dispatch` auf dem Tag, weil mit dem `GITHUB_TOKEN` angelegte Tags keinen Push-Trigger auslösen; der Trigger für gepushte Tags bleibt. Die höchste stabile Version bekommt neben `latest` auch `stable`, eine Vorabversion `vX.Y.Z-alpha.N`, `-beta.N` oder `-rc.N` den Tag ihrer Art, solange sie die höchste dieser Art ist.

Der Workflow `release` läuft bei Push auf `main` und bei Tags `v[0-9]+.[0-9]+.[0-9]+` und `v[0-9]+.[0-9]+.[0-9]+-*` (etwa `v1.2.3` und `v1.2.3-rc.1`) und ruft als ersten Job `ci.yml` per `workflow_call` auf; alle weiteren Jobs brauchen ihn direkt oder über andere Jobs. `ci` selbst läuft nur noch für Pull-Requests und als aufgerufener Workflow, sonst liefe er bei jedem Push auf `main` zweimal. Erwogen wurde `workflow_run`, ausgelöst vom Abschluss von `ci`. Dann liefe `release` immer mit der Workflow-Datei und dem Kontext des Default-Branches: `github.ref` ist dort `main`, auch für einen Tag, sodass die Tags nicht aus dem Ereignis abgeleitet, sondern aus `head_branch` von Hand gebildet würden, und ein Tag bekäme ohne eigenen Trigger in `ci` gar keinen Lauf. Erwogen wurde auch, die Jobs von `ci` in `release` zu kopieren; dann gäbe es zwei Stellen, an denen das Gate stehen müsste, und eine davon veraltete.

## Bauen per Digest, prüfen, signieren, Tags anhängen

`release` hat nach `ci` vier Jobs:

1. `build` baut mit Buildx und QEMU auf einem amd64-Runner beide Plattformen in einem Lauf und pusht den Image-Index nur unter seinem Digest (`push-by-digest`), ohne Tag. SBOM (SPDX, Scanner `docker/buildkit-syft-scanner` per Version und Digest gepinnt) und Provenance (`provenance: mode=max`, SLSA) hängen als Attestations von BuildKit am Index.
2. `smoke-test` lädt diesen Digest auf `ubuntu-24.04` und `ubuntu-24.04-arm` und lässt `scripts/smoke-test.sh` mit `SMOKE_TEST_PULL_IMAGE` darauf laufen, statt neu zu bauen. Jede Plattform wird so nativ geprüft.
3. `sign` signiert den Digest schlüssellos mit Sigstore cosign; das Zertifikat stellt Fulcio auf die OIDC-Identität des Workflows `release.yml` und seiner Ref aus, der Eintrag landet im öffentlichen Transparenzlog Rekor, die Signatur neben dem Image in GHCR.
4. `promote` hängt mit `docker buildx imagetools create` die Tags an denselben Digest und prüft danach, dass jeder Tag auf ihn zeigt. `imagetools create` mit einer einzigen Quelle und ohne Annotationen schreibt den Index unverändert, die Attestations bleiben daran.

Erwogen wurde, wie bisher nach dem Smoke-Test ein zweites Mal für beide Plattformen zu bauen und mit Tags zu pushen. Dann war das veröffentlichte Image nicht byte-gleich mit dem geprüften, und arm64 prüfte niemand. Erwogen wurde, vor dem Push zu prüfen, mit `--load` in den lokalen Docker; der lädt nur eine Plattform und ohne Attestations, sodass der Push wieder ein anderes Artefakt wäre. Erwogen wurden native arm64-Runner mit einem Build je Plattform und einem Zusammenführen der Manifeste; das sind weitere Jobs und ein Weg, Digests zwischen ihnen zu reichen, für ein Image, dessen Build kaum mehr als `bun install` ist. Für die Signatur erwogen wurde `actions/attest-build-provenance`, das in den Attestations von GitHub ablegt; geprüft wird das mit `gh attestation verify`, also mit einem Konto bei GitHub. cosign legt die Signatur in der Registry ab, und `cosign verify` prüft sie gegen Identität und Aussteller ohne Konto.

Die Tags bildet `docker/metadata-action` im Job `promote`. `latest` und `X.Y` entscheidet ein Schritt davor: Er holt alle Tags (`fetch-depth: 0`), sortiert sie mit `git tag --sort=-v:refname` und gibt `latest` nur der höchsten Version ohne Vorabkennung, `X.Y` nur dem höchsten Patch der Linie; das Ergebnis geht als `flavor: latest=…` und als `enable=` des Tags `X.Y` hinein. Erwogen wurde, das metadata-action allein zu überlassen; es setzt `latest` und `X.Y` für jeden Tag ohne Vorabkennung, sodass ein später gepushter Patch einer älteren Linie `latest` zurücksetzte. Entschieden wird erst in `promote`, nicht in `build`, damit ein Tag, der während Bau und Prüfung gepusht wurde, mitzählt.

## Nebenläufigkeit

`concurrency` steht nur am Job `promote` (`release-promote-<ref>`, ohne Abbruch laufender Jobs), nicht am Workflow. Am Workflow ersetzte ein neuer wartender Lauf den alten, sodass ein Commit, auf den schnell ein weiterer folgte, weder geprüft noch veröffentlicht wurde; jetzt laufen `ci`, Bau, Smoke-Test und Signatur für jeden Commit. `ci.yml` gruppiert seine Läufe nur für Pull-Requests nach Ref und bricht dort ältere ab; als aufgerufener Workflow bekommt jeder Lauf eine eigene Gruppe. Bevor `promote` auf `main` `edge` setzt, fragt es per `git ls-remote` den Kopf von `main` ab; ist der Commit nicht mehr der Kopf, bekommt sein Image keinen Tag, damit ein älterer Lauf, der spät fertig wird, `edge` nicht hinter einen neueren zurücksetzt.

## Rechte und Architekturtest

`packages: write` haben `build`, `sign` und `promote`, `id-token: write` nur `sign`; `smoke-test` liest das Paket nur (`packages: read`), solange es privat ist. Dass die Workflows so bleiben, prüft ein Architekturtest in `packages/architecture/src/workflows.ts` (ADR-0009): Jede Action und jeder fremde wiederverwendbare Workflow ist auf einen vollständigen Commit-SHA gepinnt, eine Container-Action auf einen Digest; jeder Workflow setzt `permissions: {}` und gibt Rechte nur je Job; jeder Job mit `packages: write` oder `id-token: write` steht in `release.yml` und braucht direkt oder über andere Jobs den Aufruf von `ci.yml`; weder er noch ein Job, den er braucht, trägt eine Bedingung mit `always()`, `failure()` oder `cancelled()`, die ihn trotz gescheitertem Vorgänger starten ließe.

## Consequences

- Das veröffentlichte Image ist byte-gleich mit dem geprüften, auf beiden Plattformen. Dafür trägt die Image-Konfiguration nur die Labels `org.opencontainers.image.source` und `org.opencontainers.image.revision`: Version und Tags stehen beim Bau noch nicht fest, und Annotationen beim Anhängen der Tags änderten den Digest.
- Ein Digest, dessen Smoke-Test oder Signatur scheitert, bleibt ohne Tag in GHCR liegen; aufgeräumt wird er nicht automatisch.
- Für jeden Commit auf `main` und jeden Tag läuft der Smoke-Test dreimal: einmal in `ci` gegen einen lokalen Bau, je einmal gegen den Digest auf amd64 und arm64. Der Lauf in `ci` bleibt, weil er auch für Pull-Requests gilt und `ci` überall dasselbe Gate ist.
- Ein Lauf auf `main` erscheint in GitHub als `release / ci / check` und `release / ci / smoke-test`, nicht mehr als Workflow `ci`.
- Wartet ein `promote` auf `main` noch, wenn ein neueres dazukommt, ersetzt GitHub das wartende; der ältere Lauf endet als abgebrochen, sein Image bleibt ohne Tag. Läufe zweier Tags haben verschiedene Gruppen; pushen zwei Versionen fast gleichzeitig, kann zwischen Entscheidung und `imagetools create` des einen das andere `latest` setzen. Das Fenster ist Sekunden groß.
- Die Version von cosign ist die, die der gepinnte `sigstore/cosign-installer` als Standard installiert; sie ändert sich erst mit einem neuen Pin.
- Das Paket in GHCR legt der erste Lauf privat an; öffentlich stellt es der Besitzer des Repositorys einmal von Hand.
