# Reference notes

The reference plugin (`workbench/reference`) adds the views "Referenz" and "Referenz-Zusammenfassung" to the shell. In "Referenz" a user lists the notes of the workspace, creates notes, opens one and edits its content (saved by the instance) and its working copy ("Arbeitsstand der Notiz", kept only in the browser); presence shows who else is in the note.

## Sub-features

- `notes-list` the list `Notizen dieses Workspace` (or "Dieser Workspace hat noch keine Notizen.").
- `notes-create-palette` the command "Notiz anlegen" in the palette.
- `notes-create-shortcut` `Alt+Shift+N` does the same.
- `notes-edit` an opened note has the textboxes "Arbeitsstand der Notiz" and "Inhalt der Notiz".
- `notes-persist` the notes are still listed after a reload, and a reopened note shows its saved content.
- `notes-summary` the view "Referenz-Zusammenfassung" and the command "Zusammenfassung der Referenz zeigen".
- `notes-order` the setting `noteOrder` (see settings).

## How to get to it (user POV)

- Navigation `Views`: button "Referenz öffnen" (and "Referenz-Zusammenfassung öffnen").
- Palette: button "Commands", then "Notiz anlegen".
- Shortcut `Alt+Shift+N` anywhere in the shell.

## Driving it with drive.ts

Preconditions: baseline run; the plugin `workbench/reference` is active (doctor checks it) and `admin` is a member of `Verify`.

- **Create and edit, all viewports.** `bun $S/drive.ts <run-id> reference-notes`. Opens "Referenz öffnen", creates one note through the palette (`Commands` -> search "Notiz" -> option "Notiz anlegen"; status "Notiz anlegen: erledigt.") and one with `Alt+Shift+N`, checks that the count in `plugin_workbench__reference.notes` rose by one each time, opens the first note, fills "Inhalt der Notiz" with a unique text and checks that exactly one row of `plugin_workbench__reference.notes` holds it as `body`, then reloads, checks that the list still has both new notes, reopens the first note and checks that it shows that text. "Arbeitsstand der Notiz" is not filled: it is working state in the browser that the instance never saves.
- **Wide layout only for the list.** On desktop the list and the editor are driven (6 proofs). On mobile and tablet the view renders as "Referenz-Plugin, kompakt" without a list; there the journey proves only creation (status line and database, 3 proofs) and records an observation. The list, edit and reload steps are therefore not verified at 390 and 768.
- **Evidence.** `reference-view`, `command-palette`, `two-notes-added`, `note-edited`, `after-reload` (desktop); fewer on the compact viewports.
- **Second view.** `SELECT id, title, body, workspace_id, created_at FROM plugin_workbench__reference.notes ORDER BY created_at`.

## Gotchas

- New notes are titled "Notiz ohne Titel" and the journey does not change the title; assert counts or the unique content, not titles. Titles are not unique.
- The journey does not delete notes, so counts grow with each run in one instance; it compares before and after.
- The presence list ("Anwesend in dieser Notiz") shows a raw user id and a JSON-like cursor, not the user name. That is current behaviour of the reference plugin.
- The wide layout is decided by the width of the region, not only the viewport: on a narrow region of a wide window the view can also be compact.
- Is not driven: `notes-summary`, `notes-order`, a second user in the same note (presence of another user needs a second account).
