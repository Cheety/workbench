# Snapshots halten Kollaborations-Dokumente, Tastenkürzel, Freigaben von Overrides und Zustellungen

Ein Snapshot (ADR-0072) hielt das Schema eines Plugins und seine Zeilen in `core.migrations`, im Objekt-Register, in den Links seiner Link-Typen, in Werten und Sperren seiner Settings und in seinen Jobs. Nicht darin standen die Kollaborations-Dokumente seiner Objekte, die persönlichen Tastenkürzel seiner Commands, die Freigaben seiner Overrides und die Zustellungen an seine Event-Handler. Nach einem Downgrade (ADR-0073) gingen Schema und Objekte auf den Stand des Snapshots, die Dokumente dieser Objekte behielten ihren jetzigen Inhalt: Die Projektion im Schema passte nicht mehr zum Dokument. ADR-0073 ließ das als offene Produktfrage stehen (#93, F5); #173 entscheidet sie: Ein Snapshot nimmt diese Daten mit, ein Downgrade setzt sie zurück.

## Entscheidung

**Was zum Snapshot eines Plugins gehört.** Neben den Zeilen aus ADR-0072 hält der Start, in derselben Transaktion, als `jsonb` je Zeile in `core.plugin_snapshot_rows` fest:

- `core.collab_documents` mit `plugin` gleich der Plugin-ID und deren `core.collab_updates`,
- `core.shortcuts` mit einem Command des Plugins (`command` beginnt mit `<plugin>.`),
- `core.override_approvals` mit `plugin` gleich der Plugin-ID, also die Freigaben, mit denen das Plugin Views oder Commands anderer Plugins ersetzt,
- `core.event_deliveries` mit `subscriber` gleich der Plugin-ID.

**Jeder Snapshot nennt sein Format.** `core.plugin_snapshots.format` (Migration `0075`) ist `1` für einen Snapshot nach ADR-0072 und `2` für einen mit diesen Zeilen. Die Migration gibt jedem bestehenden Snapshot `1`; ein neuer bekommt `2`. Das Format sagt, ob ein Snapshot keine Tastenkürzel hatte oder keine festhalten konnte; aus den Zeilen allein ist das nicht zu unterscheiden.

**Zurückspielen je Tabelle.** Nach den Core-Zeilen aus ADR-0073 und in derselben Transaktion behandelt der Start einen Snapshot im Format `2` so:

- **Kollaborations-Dokumente werden ersetzt.** Alle Dokumente des Plugins werden gelöscht, mit ihnen per `ON DELETE CASCADE` ihre Updates; die Dokumente des Snapshots werden mit einer neuen `document_id` eingefügt, ein Dokument nur, wenn sein Objekt nach dem Zurückspielen besteht. Ihre Updates werden über den Schlüssel des Objekts (`plugin`, `type`, `id`) dem neuen Dokument zugeordnet und behalten ihre `sequence` per `OVERRIDING SYSTEM VALUE`, ein Update nur zu einem eingefügten Dokument. Eine Identity vergibt keinen Wert zweimal, deshalb gehört keine dieser Sequenzen inzwischen einem anderen Plugin. Ein Dokument, das nach dem Snapshot an ein Objekt gebunden wurde, verschwindet; Inhalt, `stored_bytes` und `stored_updates` stehen wieder auf dem Stand des Snapshots, wie die Projektion im Schema.
- **Tastenkürzel werden ersetzt.** Alle Tastenkürzel auf Commands des Plugins werden gelöscht und die des Snapshots eingefügt, die eines gelöschten Nutzers nicht. Hat ein Akteur die Tastenkombination seitdem einem Command eines anderen Plugins gegeben, bleibt sie dort (`ON CONFLICT DO NOTHING`), und der Command des Plugins fällt auf sein Default-Tastenkürzel zurück.
- **Freigaben von Overrides werden nur entzogen, nie erteilt.** Eine Freigabe des Plugins bleibt nur, wenn auch der Snapshot sie hat. Was der Instanz-Admin seit dem Snapshot freigegeben hat, ist danach entzogen; was er seitdem entzogen hat, bleibt entzogen.
- **Eine Zustellung, die seitdem gelungen ist, bleibt gelungen.** Eine Zustellung an das Plugin, die jetzt nicht zugestellt ist (offen oder im Dead-Letter) und die der Snapshot kennt, bekommt `attempts`, `next_attempt_at`, `delivered_at`, `dead_lettered_at` und `failure_reason` aus dem Snapshot. Eine zugestellte bleibt zugestellt; eine Zustellung, die der Snapshot nicht kennt, bleibt, wie sie ist; eine, die es nicht mehr gibt, etwa weil die Aufbewahrung ihr Event gelöscht hat, kommt nicht wieder.

Daten anderer Plugins bleiben unberührt: Jede Anweisung trifft nur Zeilen des Plugins, und wo eine Zeile des Snapshots mit einer eines anderen Plugins kollidiert (Tastenkombination), gewinnt die andere. Wie in ADR-0073 kommt keine Zeile eines gelöschten Workspaces oder Nutzers zurück: Dokumente hängen an bestehenden Objekten, die nur in bestehenden Workspaces zurückkommen, Tastenkürzel brauchen einen bestehenden Nutzer.

**Ein offenes Dokument erfährt, dass es ersetzt wurde.** Ein Browser-Tab, der ein Dokument über den Downgrade offen hält, kennt Updates, die der Core gelöscht hat. Yjs-Updates sind kommutativ und idempotent; öffnete der Tab nach dem Neustart mit seinem Zustandsvektor neu, schickte er genau die gelöschten Updates als fehlende Änderungen nach, und der Inhalt des Snapshots wäre wieder überschrieben. Deshalb nennt die `document_id` die Generation eines Dokuments:

- `document_opened` trägt `documentId`, die `document_id` des gespeicherten Dokuments als undurchsichtigen String. `open_document` und `edit_document` tragen die `documentId`, die der Client zuletzt erhielt.
- Nennt `open_document` ein anderes Dokument als das gespeicherte, gilt sein Zustandsvektor nicht: `update` in `document_opened` bringt den ganzen gespeicherten Stand.
- Nennt `edit_document` ein anderes Dokument als das gespeicherte, lehnt der Core das Update mit `document_replaced` ab und speichert nichts davon; der Client öffnet das Dokument neu.
- Erhält der Client in `document_opened` eine andere `documentId` als die, deren Stand er hält, ersetzt er sein `Y.Doc` durch ein neues mit dem gespeicherten Stand und schickt nichts vom alten nach. Änderungen, die er am alten Dokument offline gemacht hat, gehen verloren, wie alles, was seit dem Snapshot geschrieben wurde. Die Shell meldet der View danach erneut `opened`; `DocumentSession.doc` ist deshalb ein Getter, den eine View bei jedem Status neu liest.
- Das Feld ist in allen drei Frames optional: Ein Frame ohne `documentId`, etwa von einer Shell aus der Zeit davor, gilt wie bisher, ohne Prüfung der Generation.

**Ein Snapshot im Format `1` bleibt zurückspielbar.** Der Start spielt ihn wie bisher zurück und lässt Dokumente, Tastenkürzel, Freigaben und Zustellungen, wie sie sind; nach `plugin snapshot restored` meldet er `plugin snapshot restored without documents, shortcuts, override approvals and event deliveries` (`warn`) mit `plugin`, `version` und `takenAt`.

## Erwogen und verworfen

- **Zustellungen ganz auf den Stand des Snapshots setzen.** Eine Zustellung, die im Snapshot offen war und seitdem gelungen ist, liefe dann erneut. Das Schema stünde wieder vor diesem Event, die Projektion wäre also stimmig; aber was der Handler außerhalb der Datenbank bewirkt hat (eine Mail, ein Aufruf eines Fremdsystems), geschähe zweimal, und anders als bei Jobs (ADR-0073, #152) hat ein Handler keinen Job, dessen `id` er als Idempotency-Key weiterreichen könnte, der den Downgrade übersteht. Der Downgrade bestätigt Datenverlust, nicht doppelte Wirkung: Das Plugin verliert die Wirkung dieses Events auf sein Schema, so wie es alles andere verliert, was es seit dem Snapshot geschrieben hat.
- **Zustellungen nicht festhalten.** Dann bliebe im Dead-Letter, was die neuere Version nicht verarbeiten konnte, oft der Grund für den Downgrade, und der Betreiber müsste jede Zustellung von Hand erneut anstoßen. Mit dem Snapshot nimmt die ältere Version sie mit ihren Versuchen von damals wieder auf.
- **Freigaben von Overrides auf den Stand des Snapshots setzen.** Ein Downgrade erteilte dann eine Freigabe erneut, die der Instanz-Admin nach dem Snapshot entzogen hat, ohne Audit-Eintrag und ohne dass er sie gesehen hätte. Eine Freigabe ist eine Entscheidung über Vertrauen (ADR-0070); ein Downgrade, der Datenverlust bestätigt, soll sie nur zurücknehmen, nie geben. Eine seitdem erteilte Freigabe galt einem Override der neueren Version; nach einem erneuten Update gibt der Instanz-Admin sie wieder frei.
- **Ein Dokument behalten, das nach dem Snapshot gebunden wurde.** Es hätte keine Projektion im zurückgespielten Schema, und sein Recht zum Lesen und Bearbeiten stammte von der neueren Version.
- **Eine eigene Spalte für die Generation eines Dokuments**, etwa `generation` in `core.collab_documents` per neuer Migration, die das Zurückspielen hochzählt. Sie sagte dasselbe wie eine neue `document_id`, bräuchte aber eine Migration und eine zweite Quelle für die Identität eines Dokuments; die Identity der `document_id` vergibt ohnehin keinen Wert zweimal.
- **Das `Y.Doc` des Clients an Ort und Stelle zurücksetzen**, statt es zu ersetzen. Yjs kann angewandte Updates nicht vergessen: Gelöschter Text bleibt als Tombstone, und die Uhren der Clients stehen hinter dem alten Stand, sodass der Server-Stand nicht als Differenz einspielbar ist. Nur ein neues `Y.Doc` hält genau den gespeicherten Stand.
- **Das Format aus den Zeilen erraten**, etwa aus dem Zeitpunkt des Snapshots oder aus vorhandenen Zeilen der neuen Tabellen. Ein Plugin ohne Tastenkürzel hätte im neuen Format dieselben Zeilen wie im alten; nur eine Spalte unterscheidet „keine“ von „nicht festgehalten“.

## Folgen

- Löst die erste Folge von ADR-0073 ab: Snapshots im Format `2` setzen Dokumente, Tastenkürzel, Freigaben und Zustellungen zurück.
- Ein Snapshot wird um die Updates der Dokumente größer; für sehr große Plugins gilt dieselbe Folgearbeit wie für das Festhalten und Zurückspielen (ADR-0072, ADR-0073).
- Ein Akteur kann nach dem Zurückspielen mehr persönliche Tastenkürzel haben als die Obergrenze, wenn er seit dem Snapshot welche für Commands anderer Plugins angelegt hat; die Grenze gilt nur beim Anlegen.
- Eine wieder geöffnete Zustellung kann nach einer späteren laufen, die seitdem gelungen ist; die Reihenfolge nach `event_sequence` gilt dann nur unter den offenen Zustellungen.
- Freigaben, die der Instanz-Admin seit dem Snapshot erteilt hat, erteilt er nach einem erneuten Update wieder.
- Ein offener Browser-Tab bekommt nach einem Downgrade den Inhalt des Snapshots; was er am alten Dokument offline geändert hat, verwirft er. Ein Editor, der an ein `Y.Doc` gebunden ist, muss sich nach `opened` an das neue binden.
- Die `document_id` ist im Protokoll sichtbar, als undurchsichtiger String ohne zugesicherte Form.
- Ein Client, der kein `documentId` schickt, ist nicht geschützt: Er kann gelöschte Updates eines ersetzten Dokuments nachschicken. Die Shell schickt es mit, sobald sie es kennt. `document_edited` trägt keins, weil der Hub nur gespeicherte Updates des gespeicherten Dokuments weitergibt.
