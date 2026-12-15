# Reference notes

The reference plugin (`workbench/reference`) adds the views "Referenz" and "Referenz-Zusammenfassung" to the shell. In "Referenz" a user lists the notes of the workspace, creates notes, opens one and edits its content (saved by the instance) and its working copy ("Arbeitsstand der Notiz", kept only in the browser); presence shows who else is in the note.

## Sub-features

- `notes-list` the list `Notizen dieses Workspace` (or "Dieser Workspace hat noch keine Notizen.").
- `notes-create-palette` the command "Notiz anlegen" in the palette.
- `notes-create-shortcut` `Alt+Shift+N` does the same.
- `notes-edit` an opened note has the textboxes "Arbeitsstand der Notiz" and "Inhalt der Notiz", the list "Anwesend in dieser Notiz" and the button "Notiz verlassen".
- `notes-persist` the notes are still listed after a reload, and a reopened note shows its saved content.
- `notes-summary` the view "Referenz-Zusammenfassung" and the command "Zusammenfassung der Referenz zeigen".
- `notes-order` the setting `noteOrder` (see settings).

## How to get to it (user POV)

- Navigation `Views`: button "Referenz öffnen" (and "Referenz-Zusammenfassung öffnen").
- Palette: button "Commands", then "Notiz anlegen".
- Shortcut `Alt+Shift+N` in the shell, unless the focus is in a text field or a dialog, or the user gave "Notiz anlegen" another key (see command-palette-and-shortcuts).

## Driving it with drive.ts

Preconditions: baseline run; the plugin `workbench/reference` is active (doctor checks it), `admin` is a member of `Verify`, and `noteOrder` has its default "Neueste zuerst" (`newestFirst`; no journey changes it). Under "Älteste zuerst" the on-top proofs fail.

- **Create and edit, all viewports.** `bun $S/drive.ts <run-id> reference-notes`. Opens "Referenz öffnen" and requires the list, or "Dieser Workspace hat noch keine Notizen." only while `Verify` has no row in `plugin_workbench__reference.notes`; the compact form is accepted only at tablet. Creates one note through the palette (`Commands` -> search "Notiz" -> option "Notiz anlegen"; status "Notiz anlegen: erledigt.") and one with `Alt+Shift+N`. After each it checks that the count of the workspace's rows rose by one and that the former top row of the list is now the second, so the new note came on top. It then opens the top note, fills "Inhalt der Notiz" with a unique text and checks that exactly one row holds it as `body` and that this row is the newest note of `Verify` (`ORDER BY created_at DESC, id DESC`), so the shortcut note is the one on top and edited. After a reload it checks the list count, reopens the top note and checks that it shows that text. "Arbeitsstand der Notiz" is not filled: it is working state in the browser that the instance never saves.
- **Wide layout only for the list.** On mobile (one column, full width) and desktop the list and the editor are driven (6 proofs). On tablet the main region is below 320 px wide and the view renders as "Referenz-Plugin, kompakt" without a list; there the journey proves only creation (status line and database, 3 proofs) and records an observation. The list, edit and reload steps are therefore not verified at 768.
- **Evidence.** `reference-view`, `command-palette`, `two-notes-added`, `note-edited`, `after-reload` (desktop); fewer on the compact viewports.
- **Second view.** `SELECT id, title, body, workspace_id, created_at FROM plugin_workbench__reference.notes ORDER BY created_at`.

## Gotchas

- New notes are titled "Notiz ohne Titel" and the journey does not change the title; assert counts or the unique content, not titles. Titles are not unique.
- The journey does not delete notes, so counts grow with each run in one instance: six per `reference-notes` drive at three viewports, and other journeys add notes to `Verify` too (`shortcuts-dialog` runs "Notiz anlegen"); it compares before and after. The Referenz view lists at most 20 notes (`LISTED_NOTES` in `packages/plugin-reference/src/client/live-notes.ts`), so any journey adding notes can fill it. Once full, the count stays at 20 and proves nothing about new notes; a new note then shows only as the former top row moving down by one. Rows all read "Notiz ohne Titel", so the palette note cannot be told apart from older rows; that the shortcut note is on top is proven by the edit landing in the newest row. The journey records an observation when the list is full.
- The presence list ("Anwesend in dieser Notiz") shows a raw user id and a JSON-like cursor, not the user name. That is current behaviour of the reference plugin.
- The wide layout is decided by the size of the view's panel, not the viewport: below 320 px wide or 160 px high (`isCompactSize` in `packages/core/src/client/docking/region-dock.tsx`) the view is compact, so a narrow region of a wide window shows it compact too.
- Is not driven here: `notes-summary` (see `client-command`), `notes-order`, "Notiz verlassen", a second user in the same note (presence of another user needs a second account).
