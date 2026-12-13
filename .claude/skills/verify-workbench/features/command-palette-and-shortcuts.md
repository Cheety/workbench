# Command palette and shortcuts

Every plugin command is reachable from the palette and can have a keyboard shortcut. Users search commands, run them, see the result in a status line and can change shortcuts.

## Sub-features

- `palette-open` button "Commands" opens the dialog "Commands" with the combobox "Commands suchen" and the listbox "Commands".
- `palette-list` the baseline lists "Layout zurücksetzen", "Links eines Objekts zeigen", "Notiz anlegen" (Alt+Shift+N), "Tastenkürzel ändern", "Zusammenfassung der Referenz zeigen".
- `palette-run` running a command closes the dialog and reports "<Command>: erledigt.".
- `shortcut-run` `Alt+Shift+N` runs "Notiz anlegen" without the palette.
- `shortcut-edit` button "Tastenkürzel" / command "Tastenkürzel ändern".

## How to get to it (user POV)

- Button "Commands" in the bottom bar; the keyboard shortcut of a command; button "Tastenkürzel".

## Driving it with drive.ts

Preconditions: baseline run, signed in; the reference plugin active (it contributes two of the commands).

- **Palette and shortcut.** Covered inside `bun $S/drive.ts <run-id> reference-notes`: opens "Commands", types "Notiz" into "Commands suchen", picks the option "Notiz anlegen", expects "Notiz anlegen: erledigt." and one more note row in the database; then presses `Alt+Shift+N` and expects another. Evidence: `command-palette`, `two-notes-added`.
- **Client command.** `bun $S/drive.ts <run-id> client-command`: opens "Commands", types "Zusammenfassung", picks "Zusammenfassung der Referenz zeigen" (`kind: client`, its `run` calls `openView("summary")`), expects the palette closed, "Zusammenfassung der Referenz zeigen: erledigt.", no "… ist gescheitert." and the summary view (heading "Referenz-Zusammenfassung", or "Zusammenfassung, kompakt" in the right sidebar); runs it a second time while the view is open and expects success again. Evidence: `command-palette`, `summary-shown`, `summary-shown-again`.
- **List of commands.** Open "Commands" and snapshot the listbox (`capture`); compare with `palette-list` above.

## Gotchas

- `Alt+Shift+N` needs focus inside the page, not in the address bar; click into the shell first when driving by hand. On touch viewports a physical keyboard is simulated by Playwright; there is no on-screen path for it.
- The baseline layout puts the summary view in the right sidebar, where it renders as "Zusammenfassung, kompakt" even at 1440.
- A client command whose `run` returns a rejected promise (reported as "<Command> ist gescheitert.") has no user path: no shipped plugin has an async `run`. Driving it needs a plugin built for it; record it as not verified.
- Not driven by a journey: the list of commands on its own, editing a shortcut ("Tastenkürzel"), conflicts between shortcuts.
