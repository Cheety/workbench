# Shell and navigation

After sign-in the shell lays out regions around the main area: banner with "Abmelden", `navigation "Navigation"` with the list of views, `main`, `complementary "Rechte Sidebar"`, a bottom region, and a bar with workspace and layout controls and the buttons Settings, Commands, Tastenkürzel, Links, Dev-Panel and the link "Plugins verwalten". Views come from plugins and can be moved between regions with their layout actions.

## Sub-features

- `shell-regions` all landmarks are present and "Angemeldet als <name>" is shown.
- `views-open` "Referenz öffnen" / "Referenz-Zusammenfassung öffnen" put the view into the main region or the sidebar.
- `workspace-switch` the combobox "Workspace" (option "Verify").
- `layout-actions` per view "Layout-Aktionen für <View>", "Layout zurücksetzen", "Layout veröffentlichen" with a name.
- `no-workspace` without a membership: "Du bist in keinem Workspace Mitglied, deshalb wird dein Layout nicht gespeichert."
- `responsive` compact rendering of views on narrow regions.

## How to get to it (user POV)

- Sign in; the shell is `/`. The plugin administration is `/?page=plugins` (see plugin-administration).

## Driving it with ui-kit

Preconditions: baseline run; log in with `login.ts` (see SKILL.md, Drive) and capture the shell with `capture.ts --theme-attr data-theme`; or write a journey for `drive.ts`.

- **Regions.** Open `http://localhost:<port>/` with the storage state; expect the landmarks above (`getByRole("navigation", { name: "Navigation" })`, `getByRole("complementary", { name: "Rechte Sidebar" })`, `getByText("Angemeldet als admin")`). Observed in a manual exploration of run `t2` and in the screenshots of `sign-in-sign-out` (`03-signed-in-shell`); no scripted journey asserts the full list yet.
- **Open a view.** Click "Referenz öffnen"; region "Referenz" with the tab "Referenz" appears in `main` (covered by `reference-notes`).
- **Responsive.** `bun /home/s3m/.t3/orchestrator/tools/ui-kit/responsive.ts` for widths between the three viewports.

## Gotchas

- At 390 px the document is 481 px wide (horizontal overflow): the right end of the banner (the "Abmelden" button) is outside the viewport. Found by `sign-in-sign-out`; recorded as an observation in its `result.json`.
- A fresh run has no workspace; `launch.sh` seeds `Verify` and an owner membership via the API because the shell has no UI to create a workspace.
- The layout is saved per user and workspace on the server: views opened in one journey are open in the next one in the same run (that is why `reference-notes` handles "Referenz öffnen" being the entry, and why fresh runs start from an empty layout).
- Not driven: moving views between regions, publishing a layout, workspace switching with two workspaces, the Dev-Panel, "Links".
