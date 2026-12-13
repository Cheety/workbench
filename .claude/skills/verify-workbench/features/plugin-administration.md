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
- `source-token-dialog` native dialog "Token der Quelle <publisher> ändern" / "Token für die Quelle <publisher> hinterlegen": password field "Neues Token", buttons "Token prüfen und speichern" and "Abbrechen"; Esc closes it.

## How to get to it (user POV)

- Link "Plugins verwalten" in the shell (instance admins); direct URL `/?page=plugins`. "Zurück zur Workbench" goes back.

## Driving it with ui-kit

Preconditions: baseline run, signed in as `admin` (listed in `INSTANCE_ADMIN_USERS`).

- **List.** Open `/?page=plugins`; `main "Plugins"` shows the table with `workbench/default-layout` (Aktiv), `workbench/reference` (Aktiv), `workbench/tasks` (Inaktiv) and the status "Kein Neustart steht aus.". Observed manually in run `t2`; not yet a scripted journey.
- **Toggle.** Click "workbench/reference deaktivieren": the row says "Inaktiv nach dem Neustart", the status says a restart is pending. The server is not restarted.
- **Sources (journey `plugin-sources`).** `bun $S/drive.ts <run-id> plugin-sources` starts a fake source on `127.0.0.1` inside the journey process per viewport (a public publisher and one that answers only `Bearer <token>`, 401 otherwise) and drives: entry via "Plugins verwalten", empty state and no horizontal overflow; public add (status, "Öffentlich", `core.plugin_sources.token_secret` null, row in "Verfügbare Plugins"); private without token (alert with the token hint, nothing stored); a token with spaces/umlauts refused at the field (`aria-invalid`, focus, emptied, nothing sent); wrong token (with-token alert, nothing stored); right token (status, "Privat", both fields empty, `token_secret = core.source.<publisher>`, a row in `core.secrets`); "Token ändern" dialog (focus, refused token keeps it open with an alert and the old secret, right token closes it, focus back on the trigger, `core.secrets.updated_at` newer); "Abbrechen" and Esc change nothing; "Token hinterlegen" makes a public source private; no token in DOM, input values or web storage; removing both deletes rows and secrets; audit `core.addPrivateSource`, `core.changeSourceToken`, `core.removeSource`; no token in the server log.
- **Undo before ending.** Click "workbench/reference aktivieren". A deactivation left behind changes what the next start loads (the doctor then reports a plugin mismatch).

## Gotchas

- A toggle takes effect only after a restart; the running server keeps serving the old state. Check the row and the status line, not the shell views.
- NEEDS USER, `restart`: "Instanz neu starten" ends the process and relies on a restart policy (container or service manager) to bring it back. The daemon started by `launch.sh` has none, so the button would stop the instance. Not driven.
- The fake source of `plugin-sources` only serves `workbench-source.json` documents; its plugin's artifact URL is never fetched. A real forge (GitHub release with a token) is not driven.
- Each attempt uses its own publishers (`acme-<viewport>-<random>`), because a failed attempt leaves its sources behind and a publisher is unique per instance. Leftovers do not disturb the doctor, but the empty-state proof needs a sources list without them: remove them with "Quelle … entfernen" first.
- NEEDS USER, `updates`/install/update/downgrade: they need a source whose artifacts are real plugin packages built with `@workbench/build`; the fake source does not build any. Not driven.
- `plugin-uninstall` removes data of the plugin; not driven because it cannot be undone inside one run.
- The `tasks` plugin has no client part and no screen; activating it changes nothing visible.
