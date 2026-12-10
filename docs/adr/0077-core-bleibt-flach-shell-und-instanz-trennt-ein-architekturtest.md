# Der Core bleibt flach; Shell und Instanz trennt ein Architekturtest

`packages/core/src` enthält 144 Dateien ohne Tests in einem Verzeichnis, dazu `client/` mit der Shell und `testing/` mit dem Test-Harness. Gruppiert sind die Dateien nur über ihren Namen (20 beginnen mit `plugin-`, je 4 mit `realtime-` und `core-`). Es gibt kein `index.ts`, jede Datei darf jede importieren, und bisher begründete das weder eine ADR noch `docs/coding_standards.md` (Befund STRUCT-1 in `docs/code-rules-audit.md`). Zwischen Shell und Instanz gab es keine Regel: 14 Dateien der Shell importierten 13 Dateien der Instanz, 10 Dateien der Instanz importierten 5 Dateien aus `client/`, und was beide Seiten teilen, stand nirgends (STRUCT-2, LINT-33). Die Shell läuft im Browser und wird mit `tsconfig.client.json` gegen die DOM-Typen geprüft, die Instanz mit `tsconfig.json`; eine Datei, die beide importieren, lädt und prüft alles, was sie selbst importiert, auf beiden Seiten.

## Entscheidung

**`packages/core/src` bleibt flach.** Eine Datei heißt nach dem einen Konzept, das sie enthält; was zusammengehört, teilt ein Präfix (`plugin-sources.ts`, `plugin-snapshots.ts`, `realtime-hub.ts`). Verzeichnisse gibt es nur, wo eine Grenze geprüft wird oder ein anderes Werkzeug sie braucht: `client/` für die Shell (eigene Typprüfung, eigener Build), `client/docking/` für die Docking-Engine (ADR-0033) und `testing/` für den Test-Harness (ADR-0011).

**Zwischen Shell und Instanz gehen Importe nur über benannte Dateien.** `SHARED_CORE_FILES` in `packages/architecture/src/shell-boundary.ts` nennt zwei Listen: die Dateien außerhalb von `client/`, die die Shell importieren darf, und die Dateien in `client/`, die die Instanz importieren darf. Darin steht Wissen, das beide Seiten ohne Code einer Seite halten: Namen und ihre Muster (`command-name.ts`, `setting-name.ts`, `plugin-id.ts`), die Frames des Realtime-WebSockets (`realtime-frames.ts`, `collab-sync.ts`), Werte der Antworten, die die Shell liest (`effective-level.ts`, `login-problems.ts`), der Katalog eines Client-Teils (`client/client-catalog.ts`) und die Pfade, unter denen die Instanz ausliefert, was die Shell abruft (`client/shell-release.ts`). Die Dateien bleiben, wo sie liegen; geteilt macht sie die Liste, nicht ihr Ort.

**Ein Architekturtest prüft vier Regeln** (ADR-0009), außerhalb von Tests und Test-Harness:

- Eine Datei der Shell importiert von außerhalb von `client/` nur Dateien der ersten Liste.
- Eine Datei der Instanz importiert aus `client/` nur Dateien der zweiten Liste.
- Eine geteilte Datei importiert aus dem Core nur geteilte Dateien ihrer Seite. So zieht keine von ihnen Code der Instanz in den Browser oder Code der Shell in die Instanz.
- Jede genannte Datei wird von der anderen Seite gebraucht, direkt oder über eine andere geteilte Datei. Eine Liste, die nur wächst, wäre keine Grenze.

Die Meldung nennt Datei, Modulpfad, die Liste und den Weg: Die Shell erreicht die Instanz über eine Operation; was beide brauchen, kommt in eine eigene Datei ohne Importe der einen Seite und dann auf die Liste. Ein neuer Eintrag ist eine Änderung an einer Prüfung und braucht nach `docs/coding_standards.md` eine Rückfrage.

## Erwogen und verworfen

- **Unterordner je Thema mit `index.ts` und Import-Regeln** (`plugins/`, `realtime/`, `identity/`). Das gäbe jedem Thema eine öffentliche Oberfläche. Aber die Themen des Cores sind nicht unabhängig: `operation-pipeline.ts` importiert 34 Dateien, weil Audit, Rechte, Idempotenz, Events und Jobs in einer Transaktion zusammenlaufen (ADR-0014, ADR-0015, ADR-0017, ADR-0021). Ein Schnitt träfe diese Stellen, und ein `index.ts` je Ordner reichte dort fast alles durch. Barrel-Dateien verdecken außerdem, welche Datei ein Import lädt, was Biomes `noImportCycles` und die Suche nach einem Namen erschwert. Der Umbau berührte jeden Import des Cores, ohne dass ein bekannter Fehler dadurch unmöglich würde. Ein Thema, das eigene Daten, eigene Sprache und einen eigenen Änderungsrhythmus bekommt, wird ein Plugin oder ein Paket, nicht ein Ordner im Core.
- **Ein Verzeichnis für das Geteilte.** Ein Ordner wie `shared/` sagt, wo Code liegt, nicht was er ist; der Architekturtest gegen Sammelbecken lehnt den Namen ab (ADR-0009). Ein fachlicher Name für die Menge fehlt, weil sie nur gemeinsam hat, dass beide Seiten sie brauchen. Die 18 Dateien der Instanz zu verschieben änderte zudem knapp 300 Importe, ohne dass die Grenze dadurch dichter würde als mit der Liste.
- **Biome `noRestrictedImports` mit `patterns` in drei Overrides** (LINT-33). Ein Override ersetzt die Optionen der Regel, statt sie zu ergänzen: Jedes der drei müsste die Einschränkungen für `react` und `bun:test` und das Verbot relativer Pfade in ein fremdes Paket wiederholen, und die Dateien, die einen Effect importieren dürfen, bräuchten eine vierte Kombination. Die Muster hingen an der Tiefe des Verzeichnisses (`../*.ts` in `client/`, `../../*.ts` in `client/docking/`). Dass eine geteilte Datei nichts Ungeteiltes importiert und dass kein Eintrag ungenutzt bleibt, kann die Regel nicht ausdrücken.
- **Ein eigenes Paket für die Shell.** Dann trennte die Paketgrenze beide Seiten, und das Geteilte bräuchte ein drittes Paket oder Exporte des Cores. Der Build der Shell, ihre Auslieferung und der End-to-End-Test liegen im Core (ADR-0032); drei Pakete für eine Grenze, die eine Liste von 25 Dateien beschreibt, sind zu viel.
- **Tests mitprüfen.** Die Tests des Cores starten eine Instanz und treiben die Shell dagegen (`shell-end-to-end.test.ts`, `dev-panel-for-every-user.test.ts`); der Test-Harness baut Client-Teile. Sie brauchen beide Seiten, und keiner ihrer Importe erreicht den Browser oder die laufende Instanz.

## Folgen

- Wer in der Shell etwas aus der Instanz braucht, bekommt beim nächsten `bun run check` die Meldung und entscheidet: Operation aufrufen, den geteilten Teil in eine eigene Datei herauslösen oder, wenn die Datei schon nichts von der Instanz importiert, sie eintragen.
- Die Listen sind von Hand gepflegt. Wird eine geteilte Datei umbenannt, meldet der Test den neuen Namen als Verstoß und den alten als ungenutzt.
- Innerhalb der Instanz darf weiter jede Datei jede importieren. Was dort zusammengehört, zeigt nur das Präfix; Zyklen lehnt Biome ab.
- Über `owner.ts` erreichen auch `plugin-id.ts` und `schema-name.ts` die Shell, obwohl sie nur das Muster eines Namens braucht. Die Dateien importieren nichts außer einander und `quote.ts`; die Regel für geteilte Dateien hält das so.
- Die Prüfung sieht nur Importe über einen Pfad, der als Literal dasteht. Ein Import des Cores über seinen Paketnamen (`@workbench/core/…`) aus dem Core selbst entginge ihr; es gibt keinen.
