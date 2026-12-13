# Plugin administration

The instance admin manages plugins on `/?page=plugins`: sees the installed plugins with version and state, activates, deactivates or uninstalls them, restarts the instance to apply the change, checks for updates and manages plugin sources, public ones and private ones with a token.

## Sub-features

- `plugins-list` table "Installierte Plugins" (Herausgeber, Name, Version, Zustand, Updates, Aktion).
- `plugin-toggle` buttons "workbench/<name> deaktivieren" / "aktivieren"; the state becomes "Inaktiv nach dem Neustart" and the status "Ein Neustart steht aus: ...".
- `plugin-uninstall` button "workbench/<name> deinstallieren".
- `restart` button "Instanz neu starten".
- `updates` button "Nach Updates suchen".
- `sources` region "Quellen": textbox "URL einer workbench-source.json", password field "Token (optional)", button "Quelle hinzufügen"; notices under the form in the section's `status` and `alert`; "Noch keine Quelle hinzugefügt…" while empty.
- `sources-list` one list item per source: heading = publisher, access "Öffentlich · ohne Token" or "Privat · Token hinterlegt", the URL, textbox "Neue URL der Quelle <publisher>", buttons "URL ändern (Quelle <publisher>)", "Token ändern (Quelle <publisher>)" or "Token hinterlegen (Quelle <publisher>)" for a public source, "Quelle <publisher> entfernen" (no confirmation). Below it the table "Verfügbare Plugins".
- `plugin-install` / `plugin-update` / `plugin-downgrade` in "Verfügbare Plugins" button "<publisher>/<name> installieren" (dialog "Mit vollem Zugriff installieren"), in "Installierte Plugins" after "Nach Updates suchen" button "<publisher>/<name> auf <v> aktualisieren" and "<publisher>/<name> auf <v> zurückrollen" (dialog, "Datenverlust hinnehmen und zurückrollen"). Each takes effect at the next start; the start before an update takes a Snapshot, the start after a downgrade restores it.
- `source-token-dialog` native dialog "Token der Quelle <publisher> ändern" / "Token für die Quelle <publisher> hinterlegen": password field "Neues Token", buttons "Token prüfen und speichern" and "Abbrechen"; Esc closes it.

## How to get to it (user POV)

- Link "Plugins verwalten" in the shell (instance admins); direct URL `/?page=plugins`. "Zurück zur Workbench" goes back.

## Driving it with ui-kit

Preconditions: baseline run, signed in as `admin` (listed in `INSTANCE_ADMIN_USERS`).

- **List.** Open `/?page=plugins`; `main "Plugins"` shows the table with `workbench/default-layout` (Aktiv), `workbench/reference` (Aktiv), `workbench/tasks` (Inaktiv) and the status "Kein Neustart steht aus.". Observed manually in run `t2`; not yet a scripted journey.
- **Toggle.** Click "workbench/reference deaktivieren": the row says "Inaktiv nach dem Neustart", the status says a restart is pending. The server is not restarted.
- **Sources (journey `plugin-sources`).** `bun $S/drive.ts <run-id> plugin-sources` starts a fake source on `127.0.0.1` inside the journey process per viewport (a public publisher and one that answers only `Bearer <token>`, 401 otherwise) and drives: entry via "Plugins verwalten", empty state and no horizontal overflow; public add (status, "Öffentlich", `core.plugin_sources.token_secret` null, row in "Verfügbare Plugins"); private without token (alert with the token hint, nothing stored); a token with spaces/umlauts refused at the field (`aria-invalid`, focus, emptied, nothing sent); wrong token (with-token alert, nothing stored); right token (status, "Privat", both fields empty, `token_secret = core.source.<publisher>`, a row in `core.secrets`); "Token ändern" dialog (focus, refused token keeps it open with an alert and the old secret, right token closes it, focus back on the trigger, `core.secrets.updated_at` newer); "Abbrechen" and Esc change nothing; "Token hinterlegen" makes a public source private; no token in DOM, input values or web storage; removing both deletes rows and secrets; audit `core.addPrivateSource`, `core.changeSourceToken`, `core.removeSource`; no token in the server log.
- **Install, update, downgrade with Snapshot (journey `plugin-downgrade`).** Needs a fresh run and a real source: `$S/build-notes-source.sh <run-id>` builds the reference plugin, renamed to `acme/notes` (labels "Acme-Notizen", command "Acme-Notiz anlegen", view text ends "Version <v>."), as 0.1.0 and 0.2.0 with `@workbench/build`; then `bun $S/drive.ts <run-id> plugin-downgrade --viewports desktop`. The journey serves the built artifacts on `127.0.0.1` from its own process and restarts the instance with `$S/restart.sh <run-id>` where a user would press "Instanz neu starten". It drives: add source, install 0.1.0, restart; a note with content and the personal shortcut Alt+Shift+K (rows in `plugin_acme__notes.notes`, `core.shortcuts`); update to 0.2.0, restart (`core.plugin_snapshots` 0.1.0 → 0.2.0 in format 2 with `core.collab_documents`, `core.collab_updates`, `core.shortcuts`; log "plugin snapshot taken"); changed content, a second note, shortcut Alt+Shift+J; downgrade from a second tab, restart (log "plugin snapshot restored", no format-1 warning); the first tab, still holding the note open, reloads and shows 0.1.0, only the note from the Snapshot with its content, a new `document_id`, an edit builds on the Snapshot, the shortcut dialog shows Alt+Shift+K; audit `core.installPlugin`, `core.updatePlugin`, `core.downgradePlugin`.
- **Undo before ending.** Click "workbench/reference aktivieren". A deactivation left behind changes what the next start loads (the doctor then reports a plugin mismatch).

## Gotchas

- A toggle takes effect only after a restart; the running server keeps serving the old state. Check the row and the status line, not the shell views.
- NEEDS USER, `restart`: "Instanz neu starten" ends the process and relies on a restart policy (container or service manager) to bring it back. The daemon started by `launch.sh` has none, so the button would stop the instance. Not driven.
- The fake source of `plugin-sources` only serves `workbench-source.json` documents; its plugin's artifact URL is never fetched. A real forge (GitHub release with a token) is not driven.
- Each attempt uses its own publishers (`acme-<viewport>-<random>`), because a failed attempt leaves its sources behind and a publisher is unique per instance. Leftovers do not disturb the doctor, but the empty-state proof needs a sources list without them: remove them with "Quelle … entfernen" first.
- `plugin-downgrade` runs at desktop only and once per run: install, update and downgrade cannot be repeated on one instance. Mobile and tablet only record an observation. Start a fresh run for every attempt; afterwards `doctor.sh` reports a plugin mismatch, because `acme/notes` stays active. The run is then no baseline for other journeys either: `plugin-sources` finds the `acme` source and `reference-notes` finds two commands matching "Notiz anlegen". Drive those on a separate run.
- A downgrade changes the plugin's client chunk, so an open tab reloads itself when its WebSocket reconnects (`useReloadOnOtherPlugins` in the shell). The journey proves that the reloaded tab holds the Snapshot's state and pushes no old state back; a tab that keeps its Y.Doc across the restore (the `document_replaced` refusal path) is not reachable through the UI this way.
- Override approvals and event deliveries in the Snapshot are not driven: `acme/notes` has no overrides and no event handlers. The PR's tests cover them.
- A built-in plugin refreshed by `bun dev` never takes a Snapshot; only an update from a source does (`core.plugins.replaced_version`).
- The source lists real artifacts only for `acme/notes`; a private forge with a token is not driven.
- `plugin-uninstall` removes data of the plugin; not driven because it cannot be undone inside one run.
- The `tasks` plugin has no client part and no screen; activating it changes nothing visible.
