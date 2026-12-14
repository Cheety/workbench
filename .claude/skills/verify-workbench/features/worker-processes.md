# Worker-Prozesse

An operator moves expensive jobs out of the main process into Worker-Prozesse (README "Worker-Prozesse", ADR-0076): every process has a `PROCESS_ROLE` (`main` or `worker`), and the lists `WORKER_JOB_CLASSES`, `WORKER_PLUGINS` and `MAIN_PLUGINS`, the same for every process, decide which process runs a plugin's job. This is operator-facing: there is no UI, so the proof is process logs, `core.jobs` and the rows a job writes.

## Sub-features

- `job-class` a plugin's `manifest.jobClass` suggests a Job-Klasse; a job of a plugin whose class is in `WORKER_JOB_CLASSES` runs in a Worker-Prozess.
- `worker-plugins` a job of a plugin in `WORKER_PLUGINS` runs in a Worker-Prozess, whatever its class.
- `main-plugins` a job of a plugin in `MAIN_PLUGINS` runs in the main process even if its class is in `WORKER_JOB_CLASSES`.
- `no-takeover` the main process never takes a job that belongs to the Worker-Prozesse, even when none runs; the job stays `pending`.
- `contested-plugin` the same plugin ID in `WORKER_PLUGINS` and `MAIN_PLUGINS`: no process starts, stderr `invalid configuration, not starting` with the `issues` entry `{"variable":"MAIN_PLUGINS","problem":"must not name a plugin that WORKER_PLUGINS names"}`, exit code 1.
- `idle-worker` a worker without `WORKER_JOB_CLASSES` and `WORKER_PLUGINS` does not start: stderr `invalid configuration, not starting` with the entry `{"variable":"WORKER_JOB_CLASSES","problem":"or WORKER_PLUGINS is required when PROCESS_ROLE is worker"}` in `issues`, exit code 1.
- `worker-restart` a worker ends with exit code 0 when the active plugins change (`active plugins changed, shutting down worker`).

## How to get to it (user POV)

- Environment of the processes; with Compose the profile `worker` starts the service `worker` (README "Compose"). Locally: `$S/restart.sh <run-id>` for the main process and `$S/worker.sh <run-id> start|stop` for one Worker-Prozess; both pass `WORKER_JOB_CLASSES`, `WORKER_PLUGINS`, `MAIN_PLUGINS` and `LOG_LEVEL` on from the caller's environment (`restart.sh` passes the whole environment, so unset a stray `PROCESS_ROLE` first). `worker.sh` logs to `$RUN_DIR/worker.log`, PID in `$RUN_DIR/worker.pid`; `cleanup.sh` stops it too.

## Driving it with drive.ts

Preconditions: a fresh run (`acme/reports` not installed), then `$S/build-reports-source.sh <run-id>`: it builds the fixture `scripts/fixtures/acme-reports` (`acme/reports` 0.1.0, `manifest.jobClass` `heavy`, mutation `acme/reports.requestReport` that enqueues `acme/reports.buildReport`; the job writes a row in `plugin_acme__reports.reports` with the PID of the process that ran it) with `@workbench/build`.

- **Journey `worker-job-routing`** (`bun $S/drive.ts <run-id> worker-job-routing --viewports desktop`): installs and activates `acme/reports` through "Plugins verwalten" from a source served by the journey; then, with `WORKER_JOB_CLASSES=heavy` and `LOG_LEVEL=debug` for both processes:
  1. without `MAIN_PLUGINS`, main restarted and a worker started: a job requested through `POST /api/workspaces/<id>/operations/acme/reports.requestReport` (session cookie, `X-CSRF-Token`) has `built_by_pid` = worker PID, `core.jobs.state` `completed`, `job completed` with its `jobId` only in `worker.log`;
  2. worker stopped: a new job stays `pending` without a row for 5 s;
  3. `MAIN_PLUGINS=acme/reports` for both, main restarted, worker started (its `worker started` log names `mainPlugins`): the open job and a new one run in the main process (PID, `completed`, only in the server log);
  4. worker stopped again: a new job still runs in the main process;
  5. `main.ts` started in the foreground with `acme/reports` in `WORKER_PLUGINS` and `MAIN_PLUGINS`, once per role: exit code 1, the log entry above on stderr, no `server started`/`worker started`/`instance started`. The full stderr line is in `result.json` as an observation.
- **Idle worker, by hand** (no journey): `main.ts` in the foreground with the run's environment, `PROCESS_ROLE=worker` and no lists. `state.env` has no `SECRETS_KEY`; without it the start is refused for that instead, so take it and the admin from `worker.sh`:

  ```sh
  set -a; . /tmp/verify-workbench/<run-id>/state.env; set +a
  eval "$(grep '^SECRETS_KEY=' $S/worker.sh)"; export SECRETS_KEY
  PROCESS_ROLE=worker INSTANCE_ADMIN_USERS=$ADMIN_ID bun packages/core/src/main.ts; echo $?
  ```

  Expect exit code 1 and the `idle-worker` entry above; save the output under the evidence directory. Works on any run, the running server is not touched.
- Evidence: screenshots of the install dialog and the plugin list, `journey.webm`, `result.json`, `server.log` and `worker.log` copied next to the viewport directories.

## Gotchas

- Desktop only, once per run: it installs `acme/reports`, which stays active. Afterwards `doctor.sh` FAILs its active-plugins check (expected), and the run is no baseline for other journeys.
- A worker started before the main process activated a plugin ends itself when the active plugins change: always restart the main process first, then start the worker, both with the same lists.
- The PID in `built_by_pid` is the Bun process that ran the job; plugins run in-process. `restart.sh` gives the main process a new PID, so the journey reads `server.pid` after each restart.
- `job completed` is a debug entry: without `LOG_LEVEL=debug` the logs show no job at all.
- The 5 s "stays open" proof is bounded: it shows the main process did not take the job in that time, not forever. The later proof that the main process takes it right after the restart with `MAIN_PLUGINS` is the contrast.
- Not driven by a journey: `worker-plugins` on its own, `idle-worker` (by hand above), `worker-restart`, several workers sharing jobs, cron jobs of a worker Job-Klasse, the Compose profile `worker` (no Compose services beyond the dev Postgres). The PR's tests (`config.test.ts`, `job-queue.test.ts`) cover the list logic.
