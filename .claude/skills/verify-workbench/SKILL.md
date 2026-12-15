---

name: verify-workbench
description: "Drive the running Workbench (self-hosted Bun/React shell with plugins, German UI) the way a user does and capture screenshots, ARIA snapshots and video as proof. Use to verify, check live or screenshot a Workbench change or feature (sign-in, shell, reference notes, settings, plugin administration) at mobile 390, tablet 768 and desktop 1440."
---

# verify-workbench

Launches an isolated Workbench instance (own database, own port, own build output), drives real user journeys in Chromium through the ui-kit, and keeps the evidence after cleanup. It builds on `docs/verification.md` (the manual recipe) and the "UI preview" section of the orchestrator's `workbench.md`; the three must stay consistent.

All commands run from the repo root (the worktree), after `export PATH="$HOME/.bun/bin:$PATH"` and `bun install`. `$S` below is `.claude/skills/verify-workbench/scripts`.

The UI is German (locale `de-DE`); selectors are ARIA roles and accessible names in German. The feature recipes are in [features/](features/README.md): read its index and the feature file before driving.

## Launch

```sh
$S/launch.sh [run-id]          # run-id: lowercase letters and digits, default v<epoch><pid>
```

What it does, in order (so you know what "ready" means):

1. `docker compose -f compose.dev.yaml up --detach --wait` for the shared `workbench-dev` Postgres (127.0.0.1:54329). **Never run `docker compose down`**: other worktrees use this container.
2. Creates the database `workbench_verify_<run-id>` from `workbench_test`.
3. `bun run build` with `CLIENT_DIRECTORY` and `BUILT_IN_SOURCES_DIRECTORY` under `/tmp/verify-workbench/<run-id>/`, so `dist/` of the checkout is untouched.
4. Creates the admin `admin` with `bun run create-user` and a random password in `/tmp/verify-workbench/<run-id>/password` (mode 600).
5. Starts the server as a persistent daemon (`setsid`, PID in `server.pid`), once to install the built-in plugins, stops it, activates `workbench/reference` (the `tasks` plugin has no UI) and starts it again. Right before each start it picks the first free port in 3200-3299 (`ss -ltn`); if the server logs `server failed to start` because a parallel launch took that port, it retries on the next free one (up to 5 times). It waits for `instance started` in the log and for `/health/ready` = 200, then writes `state.env` with the port actually bound.
6. Seeds a workspace `Verify` through the HTTP API (`core.createWorkspace`, `core.grantMembership` with the admin as `owner`): the shell has no UI to create a workspace, and without a membership the shell shows "Du bist in keinem Workspace Mitglied".

It prints `run <id> ready: http://localhost:<port>/`. All state is in `/tmp/verify-workbench/<run-id>/state.env` (URL, port, DB, `DATABASE_URL`, admin id, workspace id, log and PID paths). Use `localhost`, not `127.0.0.1`: the session cookie is `__Host-` and `Secure`.

A failed or interrupted launch cleans up after itself (EXIT trap runs `cleanup.sh` for this run id only).

## Doctor

```sh
$S/doctor.sh <run-id>
```

Read-only. `ok`/`FAIL` per check: the PID runs `main.ts` with this run's `DATABASE_URL`, the port belongs to it, the log has `instance started` and no `instance failed to start`, `/health/ready` and `/` answer 200, the database has exactly the active plugins `default-layout,reference`, and, once `auth.json` exists, its cookie still gets 200 from `GET /api/session`. Exit code is non-zero on any FAIL. Run it first whenever anything looks off. Never drive an instance this run did not start.

## Drive

```sh
bun $S/drive.ts <run-id> <journey> [--viewports mobile,tablet,desktop,reflow]
```

Journeys are files in `scripts/journeys/`:

| Journey                            | What it proves                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Feature                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `sign-in-sign-out`                 | wrong credentials refused, valid login, cookie flags, audit rows, cookie 200 then reload, "Abmelden" in the viewport, sign-out by pointer, old cookie 401                                                                                                                                                                                                                                                                                                                                                                                                                | [sign-in-sign-out](features/sign-in-sign-out.md)                           |
| `login-refusals`                   | a user made by `bun run create-user` has a production-cost Argon2id hash; unknown name and wrong password refused alike (status, message, time); it signs in                                                                                                                                                                                                                                                                                                                                                                                                             | [sign-in-sign-out](features/sign-in-sign-out.md)                           |
| `shell-reflow`                     | shell in the workspace fits 390/768/1440: no overflow, "Abmelden" in the viewport and hit by a pointer, controls in the viewport, view buttons in the navigation; long layout name published, opened; plugin link                                                                                                                                                                                                                                                                                                                                                        | [shell-navigation](features/shell-navigation.md)                           |
| `reference-notes`                  | notes created by palette and shortcut, each on top of the list and in the database, content saved in the row of the newest note and shown after a reload                                                                                                                                                                                                                                                                                                                                                                                                                 | [reference-notes](features/reference-notes.md)                             |
| `shortcuts-dialog`                 | `Ctrl+K` opens the palette; in "Tastenkürzel" an own key for "Notiz anlegen" is saved (`core.shortcuts`), a taken key and `Ctrl+K` are refused, the dialog fits its width in both states (no element past its edge, no horizontal scrolling; labels on one line at desktop), the own key runs the command, the default is restored                                                                                                                                                                                                                                       | [command-palette-and-shortcuts](features/command-palette-and-shortcuts.md) |
| `client-command`                   | client command "Zusammenfassung der Referenz zeigen" run from the palette: status "erledigt.", summary view shown, rerun                                                                                                                                                                                                                                                                                                                                                                                                                                                 | [command-palette-and-shortcuts](features/command-palette-and-shortcuts.md) |
| `settings-theme`                   | theme stored in `core.user_setting_values`, `data-theme=dark` applied and kept across a reload, switched back                                                                                                                                                                                                                                                                                                                                                                                                                                                            | [settings](features/settings.md)                                           |
| `plugin-activation-notice`         | installed plugins listed; activating `workbench/tasks` (inactive since the start) keeps "… wird nach dem Neustart geladen." with `isRestartPending: true`; `workbench/reference` deactivated (row, restart pending, `core.plugins.active`, audit) and activated again says "… ist wieder als aktiv markiert; dafür steht kein Neustart aus.", promises no restart, `isRestartPending: false`, row "Aktiv"; `core.plugins`, audit; the English text in an `en-US` browser context                                                                                         | [plugin-administration](features/plugin-administration.md)                 |
| `plugin-sources`                   | public and private sources against a fake source, token refused/wrong/right, token dialog, removal, secrets and audit rows                                                                                                                                                                                                                                                                                                                                                                                                                                               | [plugin-administration](features/plugin-administration.md)                 |
| `plugin-downgrade`                 | desktop, fresh run: install, update, downgrade of `acme/notes`; Snapshot format 2 restores note document and shortcut                                                                                                                                                                                                                                                                                                                                                                                                                                                    | [plugin-administration](features/plugin-administration.md)                 |
| `plugin-downgrade-workbench-range` | desktop, fresh run: `acme/notes` 0.1.0 names `workbench: "^0.1.0"`; its Snapshot is offered at Workbench 0.1.0; after `upgrade-instance.sh` to 0.2.0 no page (also not one opened before) and no `core.listInstalledPlugins` offers it; a confirmation dialog left open across the upgrade and `core.downgradePlugin` through the HTTP API answer 422 `core.plugin_incompatible_workbench`, the status shows the notice; `core.plugins` unchanged, no queued Snapshot, no audit entry, the next start restores nothing                                                   | [plugin-administration](features/plugin-administration.md)                 |
| `plugin-install-rejections`        | a local source offers three plugins whose artifacts match their digest but fail a check: no gzip stream, a path outside the directory, another plugin named; each install through the dialog answers 422 with its code and detail, the page shows the notice, no row in `core.plugins`, no audit entry; source removed                                                                                                                                                                                                                                                   | [plugin-administration](features/plugin-administration.md)                 |
| `plugin-source-versions`           | a source offering `nightly` is refused as `core.source_invalid` on add, URL change, token change (alert, nothing stored) and reported "Nicht geprüft" by the update check, which keeps its last offer; the installed plugins still list                                                                                                                                                                                                                                                                                                                                  | [plugin-administration](features/plugin-administration.md)                 |
| `plugin-source-versions-stored`    | desktop, fresh run launched from the base checkout: an older Workbench stores a `nightly` offer and its plugin list breaks; after `upgrade-instance.sh` to the checkout under test the list and the update check work and name the SemVer update                                                                                                                                                                                                                                                                                                                         | [plugin-administration](features/plugin-administration.md)                 |
| `plugin-optional-dependencies`     | fixture `acme/gallery` installed, activated by keyboard: status, region "Optionale Abhängigkeiten" (one item per state in ID order, marker, hint, no alert), focus, API answer, `core.plugins`, audit, axe light and dark; a plugin without optional dependencies shows no region                                                                                                                                                                                                                                                                                        | [plugin-administration](features/plugin-administration.md)                 |
| `worker-job-routing`               | desktop, fresh run: fixture `acme/reports` (Job-Klasse `heavy`) installed; its job runs in the worker without `MAIN_PLUGINS`, stays open without a worker, runs in the main process with `MAIN_PLUGINS=acme/reports` (PID in its row, `job completed` per log); contested lists refused for both roles                                                                                                                                                                                                                                                                   | [worker-processes](features/worker-processes.md)                           |
| `request-body-encoding`            | a body that is not UTF-8 (Latin-1 `ü`) sent as raw bytes: `workbench/reference.createNote` (signed-in session, CSRF) answers 400 `invalid_input` with detail "the request body is not UTF-8 JSON", no note row, no audit entry; over 1 MiB 413 first; a UTF-8 title "Jürgen 🦊 …" round-trips and shows in the Referenz view; the login answers 400 without cookie, log line, audit row or throttle row; an invitation made by `core.createInvitation` refuses the body with 400, stays unredeemed without a counted attempt or new user, then redeems with a UTF-8 name | [sign-in-sign-out](features/sign-in-sign-out.md)                           |

`drive.ts` runs the journey once per viewport (390x844, 768x1024, 1440x900; any other ui-kit viewport such as `reflow` 320x256 only when named in `--viewports`, touch and device scale as in ui-kit `newContext`), each in a fresh browser context with a Playwright video. A journey with `session: "admin"` gets a freshly signed-in admin per viewport through the real form, so a journey that signs out cannot break the next one. Exit code 1 if any proof failed.

A journey is a default export `{ title, session, run(harness) }` (see `drive.ts` for the `Harness` type): `capture(name)` writes `NN-name.png` and `NN-name.aria.txt`, `captureTab(tab, name)` the same for a second tab the journey opened (its video becomes `tab-N.webm`); `proves(description, assertion)` retries the assertion for up to 10 s, records it in `result.json`, and on failure captures the page and stops the viewport; `observe(text)` records a note that is no proof; `query(sql)` reads the run's database. Write new journeys the same way and add them to the feature file.

For states a journey does not need to script (static screens, dark mode, contrast, responsive widths) use the ui-kit directly against the running instance. Log in once and reuse the storage state:

```sh
UI=/home/s3m/.t3/orchestrator/tools/ui-kit
AUTH=/tmp/verify-workbench/<run-id>/auth.json
bun $UI/login.ts --url http://localhost:<port>/ --user admin \
  --password-file /tmp/verify-workbench/<run-id>/password --out "$AUTH"
OUT="${VERIFY_EVIDENCE_DIR:-$HOME/.local/state/verify-workbench/evidence}/<run-id>/ui-kit"
bun $UI/capture.ts    --out "$OUT" --spec shots.json --theme-attr data-theme --storage-state "$AUTH"
bun $UI/a11y.ts       --out "$OUT" --spec shots.json --theme-attr data-theme --storage-state "$AUTH"
bun $UI/responsive.ts --out "$OUT" --spec shots.json --storage-state "$AUTH"
```

`shots.json` is `{ "themeAttr": "data-theme", "shots": [{ "name": "shell", "target": "http://localhost:<port>/" }] }`; each shot may add `actions`, `waitFor` and more (see `Shot` in the ui-kit's `lib.ts`). The ui-kit opens pages with locale `de-DE`; a Playwright script of your own must set `locale: "de-DE"` too, or the app answers in English and the German names match nothing. `capture.ts` and `a11y.ts` default to the light scheme: add `"schemes": ["light", "dark"]` to a shot for dark mode. `responsive.ts` always checks the light scheme, so it needs no theme attribute. Each tool also takes URLs instead of `--spec`.

Workbench switches the theme with `data-theme="dark"` on `<html>`, not `prefers-color-scheme`: always pass `--theme-attr data-theme` (or `"themeAttr": "data-theme"` in the spec). A sign-out ends only the session it is sent with: `sign-in-sign-out` signs out the session it signed in itself, so a separately saved `auth.json` stays valid. Only a sign-out sent with the `auth.json` cookie, or its expiry, ends that one; `doctor.sh` checks it.

## Evidence

Evidence goes to `${VERIFY_EVIDENCE_DIR:-$HOME/.local/state/verify-workbench/evidence}/<run-id>/<journey>/<viewport>/` and outlives cleanup:

- `NN-<step>.png` screenshot and `NN-<step>.aria.txt` ARIA snapshot per captured step,
- `journey.webm` Playwright video of the whole viewport run,
- `result.json`: every proof with `ok`/`error`, plus observations,
- `<journey>/server.log` copy of the server log of the run.
- `<journey>/worker.log` copy of the Worker-Prozess log, if `worker.sh` started one.

Proof standards:

- Drive the real user path (form, buttons, palette, shortcut). No test-only endpoints, no internal setters. The only API calls outside the UI are the workspace seed in `launch.sh` and the two `GET /api/session` checks of the session cookie in `sign-in-sign-out` (200 before, 401 after sign-out). `worker-job-routing` calls `acme/reports.requestReport` through the HTTP API in the signed-in session (with its CSRF token): the fixture has no UI, and the API is the path an operator's client takes. The only stand-ins for an external system are the plugin sources that `plugin-sources` (fake documents), `plugin-downgrade` (artifacts built by `build-notes-source.sh`), `plugin-optional-dependencies`, `plugin-install-rejections` and `plugin-source-versions-stored` (`build-gallery-source.sh`) and `plugin-source-versions` (fake documents) start on `127.0.0.1` in their own process. `plugin-source-versions-stored` plays the operator's upgrade from the base without the fix to the checkout under test with `upgrade-instance.sh`. `plugin-downgrade` restarts the server with `restart.sh` in place of "Instanz neu starten", which needs a restart policy the daemon lacks. `request-body-encoding` plays an HTTP client, because a browser always sends UTF-8: it posts raw bytes to `workbench/reference.createNote` and `core.createInvitation` in the signed-in session (with its CSRF token) and to `POST /api/session` and `POST /api/session/invitation` without a session; invitation redemption has no UI, the API is its only path. `plugin-downgrade-workbench-range` plays an operator's Workbench upgrade with `upgrade-instance.sh` (the checkout's HEAD under a higher core version) and also calls `core.downgradePlugin` through the HTTP API in the signed-in session, because no page offers that downgrade any more.
- Capture the action and the state it produced, not just the final screen.
- Check side effects next to what is visible: audit rows in `core.audit_entries`, note rows in `plugin_workbench__reference.notes`, setting values in `core.user_setting_values`, the cookie flags.
- A passed proof only counts for the viewport and journey it ran in. Report what was not driven as not verified; never report a skipped entry point as verified through another.
- A failing journey is a finding. Do not weaken it to make it pass; record the cause in the feature's Gotchas.
- Flows that need a system that is not available locally are recorded as NEEDS USER with the prerequisite (see the Gotchas of each feature).

## Cleanup

```sh
$S/cleanup.sh <run-id>
```

Stops a Worker-Prozess started by `worker.sh` and the server by their recorded PIDs, drops `workbench_verify_<run-id>`, removes `/tmp/verify-workbench/<run-id>/`. It signals the PID only if that process runs `packages/core/src/main.ts` (`/proc/<pid>/cmdline`) and was started with this run's `DATABASE_URL=…/workbench_verify_<run-id>` (`/proc/<pid>/environ`): every Workbench server in every worktree runs `main.ts`, and the PID of a dead server can be reused. If the database cannot be dropped (for example Postgres is down), it keeps the run directory, prints the error and exits non-zero; rerun it once Postgres is up. It never kills by process name, never touches the evidence directory and never runs `docker compose down`. Run it after every failed attempt too.

## Helpers

| Script                                             | Use                                                                                                                                                                           |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/launch.sh [run-id]`                       | start an isolated instance, see Launch                                                                                                                                        |
| `scripts/doctor.sh <run-id>`                       | is this instance worth driving, see Doctor                                                                                                                                    |
| `scripts/drive.ts <run-id> <journey>`              | run a journey at three viewports, see Drive                                                                                                                                   |
| `scripts/cleanup.sh <run-id>`                      | tear down, keep evidence, see Cleanup                                                                                                                                         |
| `scripts/restart.sh <run-id>`                      | restart this run's server on its port (by PID, same identity check as cleanup), wait for ready; the process lists and `LOG_LEVEL` come from the caller's environment          |
| `scripts/build-notes-source.sh <run-id> [<range>]` | build `acme/notes` 0.1.0 and 0.2.0 into the run dir for `plugin-downgrade`; with a range, 0.1.0 names it under `workbench` (`plugin-downgrade-workbench-range`)               |
| `scripts/upgrade-instance.sh <run-id> <version>`   | restart the run's server from a scratch worktree of HEAD whose core version is `<version>` (an operator's upgrade); later `restart.sh` calls keep it, `cleanup.sh` removes it |
| `scripts/build-gallery-source.sh <run-id>`         | build the fixture `acme/gallery` 0.1.0 (`scripts/fixtures/acme-gallery`) for `plugin-optional-dependencies` and `plugin-install-rejections`                                   |
| `scripts/build-reports-source.sh <run-id>`         | build the fixture `acme/reports` 0.1.0 (`scripts/fixtures/acme-reports`) for `worker-job-routing`                                                                             |
| `scripts/worker.sh <run-id> start\|stop`           | a Worker-Prozess next to the run's server (log `worker.log`, PID `worker.pid`); takes the process lists from the environment                                                  |

Maintain the feature map with `/maintain-verification-skill` when the app changes.
