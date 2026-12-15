# Shell and navigation

After sign-in the shell lays out regions around the main area: banner with "Abmelden", `navigation "Navigation"` with the heading "Views" and the list of views, `main`, `complementary "Rechte Sidebar"`, and a footer (`contentinfo`) with "Angemeldet als <name>". Below them are two sections: "Workspace und Layout" (combobox "Workspace", "Layout zurücksetzen", the links of the Workspace-Layouts, the publish form) and "Commands und Einstellungen der Shell" (buttons Settings, Commands, Tastenkürzel, Links, Dev-Panel and the link "Plugins verwalten"). "Plugins verwalten" is shown to instance admins only; "Links", the combobox "Workspace" and the publish form only while a workspace is open. Views come from plugins and can be moved between regions with their layout actions.

## Sub-features

- `shell-regions` all landmarks are present and "Angemeldet als <name>" is shown.
- `views-open` "Referenz öffnen" / "Referenz-Zusammenfassung öffnen" put the view into the main region or the sidebar.
- `workspace-switch` the combobox "Workspace" (option "Verify").
- `layout-actions` per view the button "Layout-Aktionen für <View>" (move, split right or below, float or dock, pop out, "View schließen"); for the whole layout "Layout zurücksetzen" and "Layout veröffentlichen" with a name in the section "Workspace und Layout".
- `no-workspace` without a membership: "Du bist in keinem Workspace Mitglied, deshalb wird dein Layout nicht gespeichert."
- `responsive` below 768 px the regions stack in one column; no width from 320 px overflows horizontally, "Abmelden" stays in the viewport, long layout names wrap; a view whose panel is below 320×160 px renders compactly ("Referenz-Plugin, kompakt", "Zusammenfassung, kompakt").

## How to get to it (user POV)

- Sign in; the shell is `/`. The plugin administration is `/?page=plugins` (see plugin-administration).

## Driving it with ui-kit

Preconditions: baseline run. The scripted journey is `bun $S/drive.ts <run-id> shell-reflow`; for anything else log in with `login.ts` (see SKILL.md, Drive) and use the ui-kit with `--theme-attr data-theme`.

- **Reflow journey.** `shell-reflow`, nine proofs per viewport: landmarks, "Angemeldet als admin" and the combobox "Workspace"; the fit check (document `scrollWidth` equals the viewport, "Abmelden" fully in the viewport and the element a pointer at its centre hits, no visible button, link, input or select outside the viewport, no "… öffnen" button outside `navigation "Navigation"`) on the bare shell, with "Referenz öffnen" and "Referenz-Zusammenfassung öffnen" clicked, after publishing a layout named `Reflow-<viewport>-xxx…` (100 characters, the input's `maxLength`) with one row in `core.workspace_layouts`, and with that layout opened from its link in `navigation "Workspace-Layouts"` ("Als Kopie übernehmen" shown); finally "Plugins verwalten" leads to `/?page=plugins`. Each viewport publishes its own layout, so the list of layout links grows within a run.

- **Regions.** Open `http://localhost:<port>/` with the storage state; expect the landmarks above (`getByRole("navigation", { name: "Navigation" })`, `getByRole("complementary", { name: "Rechte Sidebar" })`, `getByText("Angemeldet als admin")`). Observed in a manual exploration of run `t2` and in the screenshots of `sign-in-sign-out` (`03-signed-in-shell`); no scripted journey asserts the full list yet.
- **Open a view.** Click "Referenz öffnen"; region "Referenz" with the tab "Referenz" appears in `main` (covered by `reference-notes`).
- **Responsive.** `bun /home/s3m/.t3/orchestrator/tools/ui-kit/responsive.ts --fail --spec shots.json --storage-state "$AUTH"` for every width from 320 to 1920 px, after opening the views so the regions have content.

## Gotchas

- Below 768 px the stacked shell grows taller than the viewport and scrolls vertically (WCAG 1.4.10 allows that); publishing scrolls the page to the layout bar at the bottom, so "Abmelden" in the banner leaves the viewport. The fit check in `shell-reflow` scrolls "Abmelden" into view before it probes the pointer hit, and the `layout-published` shot scrolls to the confirmation first.
- With more notes than the stacked main region holds (below 768 px), `responsive.ts` reports the note buttons of the Referenz view overlapping the sidebar tab "Referenz-Zusammenfassung". That is a false positive: the list sits in the panel's `overflow-auto` container, is clipped at the region edge, and scrolls.
- On `/?page=plugins` at 320 and 390 px the buttons "Aktivieren" and "Deinstallieren" lie outside the viewport inside their row, without document overflow: the table "Installierte Plugins" scrolls horizontally in its own container (a data table, which WCAG 1.4.10 exempts). `responsive.ts` on the page finds no gaps from 320 to 1920 px, and `plugin-activation-notice` reaches the buttons at 390. `shell-reflow` checks only that the link leads there.
- A fresh run has no workspace; `launch.sh` seeds `Verify` and an owner membership via the API because the shell has no UI to create a workspace.
- The layout is saved per user and workspace on the server: views opened in one journey are open in the next one in the same run (that is why `reference-notes` handles "Referenz öffnen" being the entry, and why fresh runs start from an empty layout).
- Not driven: moving views between regions, adopting a workspace layout as a copy, workspace switching with two workspaces, a long user name in the footer (needs a second user made with `create-user`), the Dev-Panel, "Links".
