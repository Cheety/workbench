# Workbench verification map

The maintained source for verifying what a user of the Workbench sees. Read this index before driving, then use the feature file as the recipe. The harness is `scripts/drive.ts` with journeys in `scripts/journeys/`; ad-hoc driving uses the ui-kit (`/home/s3m/.t3/orchestrator/tools/ui-kit/`).

## Baseline preconditions

- A run started with `scripts/launch.sh <run-id>` and `scripts/doctor.sh <run-id>` all `ok`.
- One instance admin `admin` (password in `/tmp/verify-workbench/<run-id>/password`), one workspace `Verify` in which `admin` is `owner`, active plugins `workbench/default-layout` and `workbench/reference`. No notes, no saved layout, theme `Hell`.
- The app is at `http://localhost:<port>/` (read the port from `state.env`).
- Never drive an instance this run did not start; never run `docker compose down`.

## Driving conventions

- UI text is German. Use ARIA roles and accessible names (`getByRole("button", { name: "Commands" })`), not CSS or DOM position.
- Start each journey from the baseline; journeys are written to be repeatable in one run (they compare counts before and after, and sign in fresh).
- Below 768 px the shell stacks its regions in one column (navigation, main, sidebar), so on mobile (390) the main region is full width and the Referenz view shows its notes. From 768 px the three columns return and the main region is narrow on tablet (768). A view whose panel is below 320×160 px renders compact without its content ("Referenz-Plugin, kompakt", "Zusammenfassung, kompakt"). In the baseline layout the summary view in the sidebar is compact at 390, 768 and 1440. A journey that depends on the wide layout says so with `observe`.
- Dark mode is `data-theme="dark"` on `<html>`.

## Proof and skip reporting

- UI proof is a screenshot plus ARIA snapshot per step, a video, and `result.json` per viewport.
- Mutation proof includes a second view: a database row, an audit entry, a cookie.
- Report an unreachable path with the attempted step and the unmet prerequisite (NEEDS USER); do not report it as verified through a different path.

## Feature entry contract

Each feature file starts with an H1 and one paragraph. Then exactly four H2s in this order: `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>`, `Gotchas`.

## Features

| Feature                                                           | Scripted journey                                                                                                                                                  | Covers                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Sign-in and sign-out](sign-in-sign-out.md)                       | `sign-in-sign-out`, `login-refusals`                                                                                                                              | form, refused and valid login, operator-made user, session cookie, audit, sign-out; OIDC is NEEDS USER                                                                                                                                                                                       |
| [Reference notes](reference-notes.md)                             | `reference-notes`                                                                                                                                                 | the Referenz view, creating and editing notes, persistence                                                                                                                                                                                                                                   |
| [Settings](settings.md)                                           | `settings-theme`                                                                                                                                                  | settings dialog, theme, note order, instance settings                                                                                                                                                                                                                                        |
| [Shell and navigation](shell-navigation.md)                       | `shell-reflow`                                                                                                                                                    | regions, views, workspace switcher, layouts, responsive behaviour                                                                                                                                                                                                                            |
| [Command palette and shortcuts](command-palette-and-shortcuts.md) | `client-command`, `shortcuts-dialog`, partly in `reference-notes`                                                                                                 | `Commands`, `Ctrl+K`, `Alt+Shift+N`, shortcut dialog                                                                                                                                                                                                                                         |
| [Plugin administration](plugin-administration.md)                 | `plugin-activation-notice`, `plugin-sources`, `plugin-downgrade`, `plugin-downgrade-workbench-range`, `plugin-optional-dependencies`, `plugin-install-rejections` | `/?page=plugins`, list and toggle, activation notice with and without a pending restart, sources, token dialog, install, install refused for a bad artifact, update, downgrade with Snapshot, no downgrade to a Snapshot outside the workbench range, optional dependencies after activating |
| [Worker-Prozesse](worker-processes.md)                            | `worker-job-routing`                                                                                                                                              | which process runs a job: `WORKER_JOB_CLASSES`, `MAIN_PLUGINS`, startup refusal; no UI                                                                                                                                                                                                       |
