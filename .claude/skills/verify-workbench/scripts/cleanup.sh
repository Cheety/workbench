#!/usr/bin/env bash
# Tear down one verification run: stop its server by PID, drop its database, remove its scratch directory.
#
#   cleanup.sh <run-id>
#
# Evidence lives outside the run directory (see SKILL.md) and is never touched.
# Never kills by process name and never runs `docker compose down`.
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
cd "$REPO"
RUN_ID="${1:?usage: cleanup.sh <run-id>}"
[[ "$RUN_ID" =~ ^[a-z0-9]+$ ]] || { echo "run-id must match [a-z0-9]+" >&2; exit 2; }
RUN_DIR="/tmp/verify-workbench/$RUN_ID"
DB="workbench_verify_$RUN_ID"

if [ -f "$RUN_DIR/server.pid" ]; then
	PID="$(cat "$RUN_DIR/server.pid")"
	# Only signal a process that still is this run's server: every Workbench server of every worktree runs
	# main.ts, and a dead server's PID may be reused, so it must also have been started on this run's database.
	if [ -r "/proc/$PID/cmdline" ] && tr '\0' ' ' < "/proc/$PID/cmdline" | grep -q 'packages/core/src/main.ts' &&
		tr '\0' '\n' < "/proc/$PID/environ" 2>/dev/null | grep -qx "DATABASE_URL=.*/$DB"; then
		kill -TERM "$PID"
		for _ in $(seq 1 60); do kill -0 "$PID" 2>/dev/null || break; sleep 0.5; done
		kill -0 "$PID" 2>/dev/null && { echo "server $PID still running after 30 s" >&2; exit 1; }
	fi
fi

docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_test \
	-c "DROP DATABASE IF EXISTS $DB WITH (FORCE)" >/dev/null
rm -rf "$RUN_DIR"
echo "run $RUN_ID cleaned up (evidence kept)"
