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
- Mobile (390) and tablet (768) lay out the shell compactly: views can render as "<Name>-Plugin, kompakt" without their content, and on 390 px the shell is wider than the viewport (see shell-navigation). A journey that depends on the wide layout says so with `observe`.
- Dark mode is `data-theme="dark"` on `<html>`.

## Proof and skip reporting

- UI proof is a screenshot plus ARIA snapshot per step, a video, and `result.json` per viewport.
- Mutation proof includes a second view: a database row, an audit entry, a cookie.
- Report an unreachable path with the attempted step and the unmet prerequisite (NEEDS USER); do not report it as verified through a different path.

## Feature entry contract

Each feature file starts with an H1 and one paragraph. Then exactly four H2s in this order: `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>`, `Gotchas`.

## Features

| Feature                                                           | Scripted journey                              | Covers                                                                                                 |
| ----------------------------------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| [Sign-in and sign-out](sign-in-sign-out.md)                       | `sign-in-sign-out`, `login-refusals`          | form, refused and valid login, operator-made user, session cookie, audit, sign-out; OIDC is NEEDS USER |
| [Reference notes](reference-notes.md)                             | `reference-notes`                             | the Referenz view, creating and editing notes, persistence                                             |
| [Settings](settings.md)                                           | `settings-theme`                              | settings dialog, theme, note order, instance settings                                                  |
| [Shell and navigation](shell-navigation.md)                       | none yet                                      | regions, views, workspace switcher, layouts, responsive behaviour                                      |
| [Command palette and shortcuts](command-palette-and-shortcuts.md) | `client-command`, partly in `reference-notes` | `Commands`, `Alt+Shift+N`, shortcut dialog                                                             |
| [Plugin administration](plugin-administration.md)                 | `plugin-sources`, `plugin-downgrade`          | `/?page=plugins`, sources, token dialog, install, update, downgrade with Snapshot                      |
