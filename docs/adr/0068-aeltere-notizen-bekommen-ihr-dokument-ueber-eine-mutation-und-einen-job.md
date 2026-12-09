# Ältere Notizen bekommen ihr Dokument über eine Mutation des Referenz-Plugins und einen Job

Seit ADR-0054 bindet `createNote` jeder neuen Notiz ein Kollaborations-Dokument. Notizen von davor haben keins, und Notizen von vor ADR-0042 stehen bis zum nächsten Umbenennen nicht im Objekt-Register, an dem `bind` hängt (#133). Das soll in Batches und idempotent nachgeholt werden, ohne Änderung an Core oder SDK.

## Entscheidung

**Merken im eigenen Schema.** Die Spalte `notes.has_document` (Migration `0005_record_document_of_notes.sql`, für bestehende Zeilen `false`) hält fest, welche Notiz ein Dokument hat; `createNote` setzt sie auf `true`. Ein Teilindex auf `(workspace_id, id) WHERE NOT has_document` findet die offenen Notizen eines Workspace, ohne seine übrigen zu lesen.

**Eine Mutation, die sich per Job fortsetzt.** `workbench/reference.bindNoteDocuments` sperrt bis zu 100 Notizen des Workspace ohne Dokument nach ID, meldet sie mit Titel an, bindet ihnen ein Dokument mit `note.read` und `note.edit` und setzt `has_document`. Bleiben weitere, reiht sie `bindRemainingNoteDocuments` ein, der dieselbe Mutation über `ctx.invoke` im Namen des Aufrufers erneut aufruft. Jeder Batch ist eine Transaktion; ein gescheiterter Versuch hinterlässt nichts, ein wiederholter findet nur die noch offenen Notizen. Anmelden und Binden sind Upserts; ein gleichzeitiger zweiter Aufruf wartet auf die Sperren und sieht die gebundenen Notizen danach nicht mehr.

**Nur `owner`.** Das Recht `workbench/reference.note.bind-documents` hat nur die Startrolle `owner`: Der Aufruf schreibt für viele Notizen auf einmal und ist eine Aufgabe des Betriebs, keine des Alltags.

## Erwogen und verworfen

- **Eine Migration des Plugins.** Sie darf nur ins eigene Schema schreiben, nicht in `core.objects` und `core.collab_documents` (ADR-0042).
- **Ein Cron-Job oder ein Haken beim Aktivieren.** Er liefe als Plugin-Service-Account, der ohne Mitgliedschaft in keinem Workspace eine Operation aufrufen darf; ein Haken beim Aktivieren bräuchte eine Änderung am SDK.
- **Eine Mutation, die nur einreiht, und eine zweite, nur für den Job.** Der Core kennt keine Operation, die nur Jobs aufrufen dürfen; die zweite wäre also genauso öffentlich, und der erste Batch liefe ohne Not später.
- **Gebundene Notizen am Register oder an `core.collab_documents` erkennen.** Das Plugin liest keine Tabellen des Cores.

## Folgen

- Ein `owner` ruft die Mutation nach dem Upgrade einmal je Workspace auf; die Instanz holt es nicht von selbst nach.
- Notizen, die zwischen `0004` und `0005` angelegt wurden, haben schon ein Dokument, gelten aber als offen; der Aufruf bindet sie ohne Wirkung erneut.
- `notes` erlaubt einen Titel nur aus Leerraum, `register` lehnt ihn ab; eine solche Notiz ließe jeden Batch mit ihr scheitern. Die Mutation meldet sie deshalb mit ihrer ID als Titel an, bis ein Umbenennen ihr einen gültigen gibt.
- Landet der Job im Dead-Letter, bevor alle Batches gelaufen sind, mit `access_denied`, weil der Aufrufer das Recht verloren hat, oder nach drei gescheiterten Versuchen, bleibt das Nachholen unvollständig; ein `owner` setzt mit einem neuen Aufruf fort.
