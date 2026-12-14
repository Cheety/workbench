#!/usr/bin/env bash
# Start or stop a Worker-Prozess (PROCESS_ROLE=worker) next to the main process of one verification run.
#
#   worker.sh <run-id> start     # waits for 'worker started' in $RUN_DIR/worker.log, PID in $RUN_DIR/worker.pid
#   worker.sh <run-id> stop      # SIGTERM by PID, only if it is this run's worker
#
# The worker gets the run's database, secrets key and built-in sources, its own plugin cache, and inherits
# WORKER_JOB_CLASSES, WORKER_PLUGINS, MAIN_PLUGINS and LOG_LEVEL from the caller's environment: main process
# and worker need the same lists (README "Worker-Prozesse"), so pass the same ones to restart.sh. The log is
# appended to, so earlier starts stay readable. Never kills by process name.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
export PATH="$HOME/.bun/bin:$PATH"
cd "$REPO"

RUN_ID="${1:?usage: worker.sh <run-id> start|stop}"
ACTION="${2:?usage: worker.sh <run-id> start|stop}"
[[ "$RUN_ID" =~ ^[a-z0-9]+$ ]] || { echo "run-id must match [a-z0-9]+" >&2; exit 2; }
RUN_DIR="/tmp/verify-workbench/$RUN_ID"
[ -f "$RUN_DIR/state.env" ] || { echo "no run $RUN_ID ($RUN_DIR/state.env missing)" >&2; exit 2; }
# shellcheck disable=SC1091
source "$RUN_DIR/state.env"
# Same fixed, test-only key as launch.sh; it guards nothing outside this throwaway database.
SECRETS_KEY="dmVyaWZ5LXNlY3JldHMta2V5LW9mLXdvcmtiZW5jaCE="
WORKER_LOG="$RUN_DIR/worker.log"
WORKER_PID_FILE="$RUN_DIR/worker.pid"

is_this_runs_worker() {
	local pid="$1"
	[ -r "/proc/$pid/cmdline" ] && tr '\0' ' ' < "/proc/$pid/cmdline" | grep -q 'packages/core/src/main.ts' &&
		tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | grep -qx "DATABASE_URL=$DATABASE_URL" &&
		tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | grep -qx "PROCESS_ROLE=worker"
}

case "$ACTION" in
start)
	if [ -s "$WORKER_PID_FILE" ] && is_this_runs_worker "$(cat "$WORKER_PID_FILE")"; then
		echo "worker of run $RUN_ID already runs (pid $(cat "$WORKER_PID_FILE"))" >&2
		exit 1
	fi
	STARTS_BEFORE="$(grep -c '"message":"worker started"' "$WORKER_LOG" 2>/dev/null || true)"
	STARTS_BEFORE="${STARTS_BEFORE:-0}"
	rm -f "$WORKER_PID_FILE"
	PROCESS_ROLE=worker DATABASE_URL="$DATABASE_URL" SECRETS_KEY="$SECRETS_KEY" INSTANCE_ADMIN_USERS="$ADMIN_ID" \
		CLIENT_DIRECTORY="$RUN_DIR/client" BUILT_IN_SOURCES_DIRECTORY="$RUN_DIR/sources" \
		PLUGIN_CACHE_DIRECTORY="$RUN_DIR/worker-plugin-cache" \
		setsid bash -c 'echo $$ > "$0.tmp" && mv "$0.tmp" "$0" && exec bun packages/core/src/main.ts' "$WORKER_PID_FILE" \
		>> "$WORKER_LOG" 2>&1 < /dev/null &
	for _ in $(seq 1 50); do [ -s "$WORKER_PID_FILE" ] && break; sleep 0.1; done
	PID="$(cat "$WORKER_PID_FILE")"
	for _ in $(seq 1 120); do
		[ "$(grep -c '"message":"worker started"' "$WORKER_LOG" || true)" -gt "$STARTS_BEFORE" ] && break
		kill -0 "$PID" 2>/dev/null || break
		sleep 0.5
	done
	if [ "$(grep -c '"message":"worker started"' "$WORKER_LOG" || true)" -le "$STARTS_BEFORE" ]; then
		echo "no new 'worker started' in $WORKER_LOG" >&2
		tail -5 "$WORKER_LOG" >&2
		exit 1
	fi
	echo "worker of run $RUN_ID started (pid $PID)"
	;;
stop)
	[ -s "$WORKER_PID_FILE" ] || { echo "worker of run $RUN_ID not started"; exit 0; }
	PID="$(cat "$WORKER_PID_FILE")"
	if is_this_runs_worker "$PID"; then
		kill -TERM "$PID"
		for _ in $(seq 1 60); do kill -0 "$PID" 2>/dev/null || break; sleep 0.5; done
		kill -0 "$PID" 2>/dev/null && { echo "worker $PID still running after 30 s" >&2; exit 1; }
	fi
	rm -f "$WORKER_PID_FILE"
	echo "worker of run $RUN_ID stopped"
	;;
*)
	echo "usage: worker.sh <run-id> start|stop" >&2
	exit 2
	;;
esac
