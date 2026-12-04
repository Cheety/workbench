# Binaries als Capability `exec:<name>`, gestartet per `ctx.exec` ohne Shell und mit Frist

Story 40 verlangt (#39), dass Plugins im Manifest deklarierte Binaries über `ctx.exec` starten, mit Argumenten als Liste statt Shell-String und mit Timeout. Ein Plugin der Forge etwa ruft `git`. Ein nicht deklariertes Binary soll abgelehnt werden, kein Argument darf über eine Shell interpretiert werden, und ein Aufruf über dem Timeout wird abgebrochen.

## Deklaration: je Binary eine Capability

Ein Plugin deklariert jedes Binary als Capability `exec:<name>` in `manifest.capabilities`, etwa `exec:git`; `execCapability("git")` aus `@workbench/sdk` bildet den Namen. Das folgt dem Event-Abo `event:<plugin>.<Event>` (ADR-0015): Der Kernel bietet jede Capability `exec:<name>` an, deren Name ein bloßer Dateiname ist (Buchstaben, Ziffern, `_`, `.`, `+`, `-`, nicht mit `.` oder `-` am Anfang, höchstens 255 Zeichen), und lehnt jede andere mit `invalid_manifest` ab, etwa `exec:/bin/sh` oder `exec:../git`. Den Pfad sucht der Core erst beim Aufruf im `PATH` der Instanz; welches `git` ein Plugin erhält, bestimmt so der Betreiber mit dem Image, nicht das Plugin.

Erwogen wurden:

- ein eigenes Feld `manifest.binaries`. Es wäre ein zweiter Ort für dasselbe Vermögen; das Glossar nennt das ausführbare Binary schon als Capability, und die Prüfung im Kernel, die Ladefehler und der `UndeclaredCapabilityError` gelten so unverändert.
- eine Capability `exec` für alle Binaries. Dann sähe der Instanz-Admin im Manifest nicht, was ein Plugin startet, und ein Plugin, das `git` braucht, dürfte auch `curl` oder `sh` starten.
- absolute Pfade wie `exec:/usr/bin/git`. Das Plugin bände sich an das Layout eines Images, und `exec:/bin/sh` ließe sich nicht vom harmlosen Fall unterscheiden.

## Aufruf: `ctx.exec(binary, args, { timeoutMs })` in einer Operation

Eine Operation startet ein Binary mit `ctx.exec(binary, args, { timeoutMs })` und erhält `{ exitCode, stdout, stderr }`, die Ausgaben als UTF-8-Text. Ein Exit-Code ungleich 0 ist ein Ergebnis, kein Fehler; was er bedeutet, entscheidet das Plugin. Wie `ctx.findSecret` (ADR-0046) prüft `ctx.exec` die Capabilities des Plugins, dem die Operation gehört: Fehlt `exec:<name>`, wirft es den `UndeclaredCapabilityError`, bevor ein Prozess startet.

Der Core übergibt Binary und Argumente als Liste an `Bun.spawn`, das sie per `execve` ohne Shell an den Prozess reicht; `$(…)`, `;`, `|`, `*` und Leerzeichen kommen so unverändert an. Der Prozess erhält eine leere Umgebung, kein stdin und als Arbeitsverzeichnis das der Instanz: Die Umgebung der Instanz enthält `DATABASE_URL` und `SECRETS_KEY` (ADR-0020, ADR-0046), und ein Binary soll beides nicht sehen. Braucht ein Plugin später Variablen oder ein Verzeichnis, kommen sie als ausdrückliche Optionen hinzu.

Erwogen wurden:

- ein Befehl als String. Ihn zu zerlegen hieße, eine Shell nachzubauen oder eine zu starten; beides ist der Fehler, den das Ticket ausschließt.
- `ctx.capability("exec:git")` in `activate`, das einen Starter liefert. Dort gibt es weder Akteur noch Workspace; ein Plugin startete Binaries außerhalb einer Operation, an Rechten, Audit und Token-Scope vorbei, und müsste den Starter in Modulzustand halten.
- die Umgebung der Instanz weiterreichen. Ein Binary sähe die Secrets der Instanz und könnte sie in seine Ausgabe schreiben.

## Frist und Grenzen

`timeoutMs` ist Pflicht, eine ganze Zahl von 1 bis 60 000 (`MAX_EXEC_TIMEOUT_MS`); jeder andere Wert wirft einen `InvalidExecTimeoutError`. 60 s ist die Grenze, die auch eine Anweisung in Postgres hat, denn die Operation hält währenddessen ihre Transaktion offen. Läuft die Frist ab, beendet der Core die Prozessgruppe des Binarys mit `SIGKILL`, wartet auf ihr Ende und wirft einen `ExecTimedOutError`. Der Prozess startet dafür in einer eigenen Prozessgruppe, damit auch Kindprozesse enden, etwa die eines `git`, das `ssh` startet. Die Frist kommt als `SetTimer` (`hook-timeout.ts`) in die Pipeline, damit ein Test sie auslöst, statt sie abzuwarten.

stdout und stderr sind je auf 1 MiB begrenzt (`MAX_EXEC_OUTPUT_BYTES`); schreibt ein Binary mehr, beendet der Core es ebenso und wirft einen `ExecOutputTooLargeError`. Findet der Core das Binary nicht im `PATH`, wirft er einen `BinaryNotFoundError`. Alle Fehler stammen aus `@workbench/sdk`, damit ein Plugin sie fangen kann; fängt es sie nicht, scheitert die Operation mit `internal`.

Erwogen wurden:

- das `timeout` von `Bun.spawn`. Es tötet nur den Prozess selbst, nicht seine Kinder, und ein Test müsste die Frist abwarten.
- eine Frist der Instanz statt einer je Aufruf. Ein `git status` und ein `git clone` brauchen verschiedene Fristen, und nur das Plugin kennt seinen Aufruf.
- eine unbegrenzte Ausgabe. Ein Binary, das endlos schreibt, füllte den Speicher der Instanz.

## Consequences

- Die Capability ist eine Sperre im Contract von `ctx`, keine Isolation, wie bei Secrets (ADR-0046): Ein Plugin läuft im Prozess der Instanz und könnte `Bun.spawn` selbst rufen. Sie hält ein vertrauenswürdiges Plugin davon ab, ein Binary versehentlich zu starten, und macht im Manifest sichtbar, welche es startet.
- Ein Binary läuft mit den Rechten des Prozesses der Instanz, im Container als Nutzer `1000` mit schreibgeschütztem Dateisystem außer `/tmp`. Welche Binaries das Image enthält, entscheidet der Betreiber; fehlt eines, scheitert erst der Aufruf, nicht das Laden des Plugins.
- Während das Binary läuft, hält die Operation eine Verbindung und ihre Transaktion offen, bis zu 60 s. Längere Arbeit gehört in einen Job, der eine Operation aufruft (ADR-0030); ein Aufruf außerhalb der Transaktion braucht eine eigene Entscheidung.
- Ein Kindprozess, der seine Prozessgruppe verlässt (`setsid`), überlebt den Abbruch.
- Die Ausgabe ist Text; Bytes, die kein gültiges UTF-8 sind, werden zu `U+FFFD`.
