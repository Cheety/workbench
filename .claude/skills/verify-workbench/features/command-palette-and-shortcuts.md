# Command palette and shortcuts

Every plugin command is reachable from the palette and can have a keyboard shortcut. Users search commands, run them, see the result in a status line and can change shortcuts.

## Sub-features

- `palette-open` button "Commands" or `Ctrl+K` opens the dialog "Commands" with the combobox "Commands suchen" and the listbox "Commands".
- `palette-list` the baseline, with the workspace `Verify` open, lists "Layout zurücksetzen", "Links eines Objekts zeigen", "Notiz anlegen" (Alt+Shift+N), "Tastenkürzel ändern", "Zusammenfassung der Referenz zeigen".
- `palette-run` running a command closes the dialog and reports "<Command>: erledigt.".
- `shortcut-run` `Alt+Shift+N` runs "Notiz anlegen" without the palette.
- `shortcut-edit` button "Tastenkürzel" / command "Tastenkürzel ändern" opens the dialog "Tastenkürzel": per command its key ("Keins", the default, or "<key>, dein eigenes") and the buttons "Tastenkürzel von <Command> ändern" (records the next key; Escape or Tab cancels), "… entfernen" and "Default-Kürzel von <Command> verwenden". A saved key says "Das Tastenkürzel ist gespeichert." and is stored in `core.shortcuts`; a key without Ctrl, Alt or Meta that is no function key ("Ein Tastenkürzel hält Strg (Ctrl), Alt oder Meta oder ist eine Funktionstaste."), a key another command holds ("<key> ist schon das Tastenkürzel von <Command>.") and `Ctrl+K` ("Ctrl+K öffnet die Commands und lässt sich nicht wählen.") are refused.

## How to get to it (user POV)

- Button "Commands" or `Ctrl+K`; the keyboard shortcut of a command; button "Tastenkürzel", all in the section "Commands und Einstellungen der Shell". "Layout zurücksetzen" is also a button in "Workspace und Layout".

## Driving it with drive.ts

Preconditions: baseline run, signed in; the reference plugin active (it contributes two of the commands).

- **Palette and shortcut.** Covered inside `bun $S/drive.ts <run-id> reference-notes`: opens "Commands", types "Notiz" into "Commands suchen", picks the option "Notiz anlegen", expects "Notiz anlegen: erledigt." and one more note row in the database; then presses `Alt+Shift+N` and expects another. Evidence: `command-palette`, `two-notes-added`.
- **Client command.** `bun $S/drive.ts <run-id> client-command`: opens "Commands", types "Zusammenfassung", picks "Zusammenfassung der Referenz zeigen" (`kind: client`, its `run` calls `openView("summary")`), expects the palette closed, "Zusammenfassung der Referenz zeigen: erledigt.", no "… ist gescheitert." and the summary view (heading "Referenz-Zusammenfassung", or "Zusammenfassung, kompakt" in the right sidebar); runs it a second time while the view is open and expects success again. Evidence: `command-palette`, `summary-shown`, `summary-shown-again`.
- **Shortcut dialog and Ctrl+K, all viewports.** `bun $S/drive.ts <run-id> shortcuts-dialog`: `Ctrl+K` opens the palette; the dialog "Tastenkürzel" lists "Notiz anlegen" with `Alt+Shift+N`; recording `Alt+Shift+M` saves it ("Alt+Shift+M, dein eigenes", the row in `core.shortcuts`); recording `Alt+Shift+M` for "Zusammenfassung der Referenz zeigen" is refused as taken and `Ctrl+K` as reserved; after closing, `Alt+Shift+M` runs "Notiz anlegen" (status line, one more note row); "Default-Kürzel von Notiz anlegen verwenden" removes the row and shows `Alt+Shift+N` again. Twice, with the own key saved and with the refused keys shown, it proves that no element of the dialog reaches past its left or right edge, none overflows itself and neither the dialog nor the page scrolls horizontally (WCAG 2.2 SC 1.4.10); at desktop it also proves every button label stays on one line. Nine proofs per viewport, ten at desktop; it ends with the default key, so it repeats. Add `--viewports mobile,tablet,desktop,reflow` for the 320 px reflow width. If an earlier run left an own key behind, the journey first clicks "Default-Kürzel von Notiz anlegen verwenden" (noted as an observation in `result.json`). Evidence: `palette-by-ctrl-k`, `shortcuts-dialog`, `own-shortcut-saved`, `keys-refused`, `run-by-own-shortcut`, `default-restored`.
- **List of commands.** Open "Commands" and snapshot the listbox (`capture`); compare with `palette-list` above.

## Gotchas

- **Undo before ending.** A failed `shortcuts-dialog` can leave the own key `Alt+Shift+M` for "Notiz anlegen" in `core.shortcuts`: open "Tastenkürzel" and click "Default-Kürzel von Notiz anlegen verwenden" before the next drive. An own key left behind replaces `Alt+Shift+N`, so `reference-notes` fails its `Alt+Shift+N` proof; `shortcuts-dialog` itself restores the default at its start.
- A shortcut runs only with the focus inside the page and outside text fields and dialogs, and only once the personal shortcuts are loaded; `Ctrl+K` works in text fields too. Click a plain text (the journeys click "Angemeldet als admin") before pressing a key. On touch viewports a physical keyboard is simulated by Playwright; there is no on-screen path for it.
- The baseline layout puts the summary view in the right sidebar, where it renders as "Zusammenfassung, kompakt" even at 1440.
- A client command whose `run` returns a rejected promise (reported as "<Command> ist gescheitert.") has no user path: no shipped plugin has an async `run`. Driving it needs a plugin built for it; record it as not verified.
- The buttons of "Tastenkürzel" name their command, so their labels are longer than a 320 or 390 px dialog; they wrap onto several lines there (issue #219). Before that fix the longest label set the width of the list and reached 92 px (390) and 162 px (320) past the dialog edge; the reflow proofs catch it.
- Not driven by a journey: the list of commands on its own, "Tastenkürzel von <Command> entfernen", a key without a modifier.
