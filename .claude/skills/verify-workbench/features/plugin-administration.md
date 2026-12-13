# Plugin administration

The instance admin manages plugins on `/?page=plugins`: sees the installed plugins with version and state, activates, deactivates or uninstalls them, restarts the instance to apply the change, checks for updates and adds plugin sources.

## Sub-features

- `plugins-list` table "Installierte Plugins" (Herausgeber, Name, Version, Zustand, Updates, Aktion).
- `plugin-toggle` buttons "workbench/<name> deaktivieren" / "aktivieren"; the state becomes "Inaktiv nach dem Neustart" and the status "Ein Neustart steht aus: ...".
- `plugin-uninstall` button "workbench/<name> deinstallieren".
- `restart` button "Instanz neu starten".
- `updates` button "Nach Updates suchen".
- `sources` region "Quellen": textbox "URL einer workbench-source.json", button "Quelle hinzufügen".

## How to get to it (user POV)

- Link "Plugins verwalten" in the shell (instance admins); direct URL `/?page=plugins`. "Zurück zur Workbench" goes back.

## Driving it with ui-kit

Preconditions: baseline run, signed in as `admin` (listed in `INSTANCE_ADMIN_USERS`).

- **List.** Open `/?page=plugins`; `main "Plugins"` shows the table with `workbench/default-layout` (Aktiv), `workbench/reference` (Aktiv), `workbench/tasks` (Inaktiv) and the status "Kein Neustart steht aus.". Observed manually in run `t2`; not yet a scripted journey.
- **Toggle.** Click "workbench/reference deaktivieren": the row says "Inaktiv nach dem Neustart", the status says a restart is pending. The server is not restarted.
- **Undo before ending.** Click "workbench/reference aktivieren". A deactivation left behind changes what the next start loads (the doctor then reports a plugin mismatch).

## Gotchas

- A toggle takes effect only after a restart; the running server keeps serving the old state. Check the row and the status line, not the shell views.
- NEEDS USER, `restart`: "Instanz neu starten" ends the process and relies on a restart policy (container or service manager) to bring it back. The daemon started by `launch.sh` has none, so the button would stop the instance. Not driven.
- NEEDS USER, `sources`/`updates`/install/update/downgrade: they need a plugin source that serves a `workbench-source.json` under a publisher other than `workbench` (that name is reserved for the built-in plugins). No such source exists locally; creating one means adding a plugin package to the repo or a new service, which this skill does not do. Not driven.
- `plugin-uninstall` removes data of the plugin; not driven because it cannot be undone inside one run.
- The `tasks` plugin has no client part and no screen; activating it changes nothing visible.
