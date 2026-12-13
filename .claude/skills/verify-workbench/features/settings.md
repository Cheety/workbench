# Settings

The settings dialog lets a user set values that apply to themselves, to a workspace or to the instance. In the baseline it holds two settings: "Theme" (Hell/Dunkel) from the shell and "Reihenfolge der Notizen" from the reference plugin. A saved theme sets `data-theme` on `<html>`.

## Sub-features

- `settings-open` button "Settings" opens the dialog "Settings".
- `theme-user` group "Theme": combobox "Dein Wert", button "Deinen Wert speichern", status "Das Setting ist gespeichert.".
- `note-order-user` group "Reihenfolge der Notizen": comboboxes "Wert des Workspace" and "Dein Wert" ("Neueste zuerst"/"Älteste zuerst").
- `instance-values` button "Werte der Instanz und Sperren verwalten" (instance admin: set instance values and locks).

## How to get to it (user POV)

- Button "Settings" in the bottom bar of the shell; "Schließen" closes the dialog.

## Driving it with drive.ts

Preconditions: baseline run, signed in as `admin`.

- **Theme, all viewports.** `bun $S/drive.ts <run-id> settings-theme`. Opens "Settings", selects "Dunkel" in the Theme group, saves, expects "Das Setting ist gespeichert.", the admin's `core.theme` row in `core.user_setting_values` with value `dark` and a newer `set_at`, and `html[data-theme="dark"]`. It then clears `localStorage` (the browser's theme hint for the next load) and reloads, and expects `data-theme="dark"` again, so only the stored value can name dark. It reopens the dialog, selects "Hell", saves and expects a fresh confirmation in the reloaded dialog, the stored value `light` with a newer `set_at`, and the attribute gone from `dark`. Four proofs per viewport. The journey ends in the light theme so it can be repeated.
- **Evidence.** `settings-dialog`, `theme-dark`, `theme-dark-after-reload`, `theme-light` per viewport.
- **Dark screens elsewhere.** Pass `--theme-attr data-theme` to ui-kit `capture.ts`/`a11y.ts`; for a persisted dark theme drive the dialog first.

## Gotchas

- The dialog is modal: the status line and the rest of the shell are behind it; query inside `getByRole("dialog", { name: "Settings" })`.
- The theme is a setting stored on the server for the user, so it survives a reload and a new context. Reset it ("Hell") or the next journey starts dark.
- Not driven: workspace and instance values, locks ("Werte der Instanz und Sperren verwalten"), `noteOrder` effect on the list order.
