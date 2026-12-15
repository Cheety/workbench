#!/usr/bin/env bash
# Restart the server of one verification run on the same port, the way a restart policy would bring it back
# after "Instanz neu starten": stop it by PID (SIGTERM), start main.ts again with the run's environment,
# wait for a new 'instance started' and /health/ready = 200.
#
#   restart.sh <run-id>
#
# Keeping the port matters: a browser tab of the run reconnects its WebSocket to the same origin, which is how
# a tab that stayed open across a downgrade gets driven. The log is appended to, so earlier starts stay readable.
# Never kills by process name.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
export PATH="$HOME/.bun/bin:$PATH"
cd "$REPO"

RUN_ID="${1:?usage: restart.sh <run-id>}"
[[ "$RUN_ID" =~ ^[a-z0-9]+$ ]] || { echo "run-id must match [a-z0-9]+" >&2; exit 2; }
RUN_DIR="/tmp/verify-workbench/$RUN_ID"
[ -f "$RUN_DIR/state.env" ] || { echo "no run $RUN_ID ($RUN_DIR/state.env missing)" >&2; exit 2; }
# shellcheck disable=SC1091
source "$RUN_DIR/state.env"
# Same fixed, test-only key as launch.sh; it guards nothing outside this throwaway database.
SECRETS_KEY="dmVyaWZ5LXNlY3JldHMta2V5LW9mLXdvcmtiZW5jaCE="

PID="$(cat "$SERVER_PID_FILE")"
# Same identity check as cleanup.sh: main.ts on this run's database, never another worktree's server.
if [ -r "/proc/$PID/cmdline" ] && tr '\0' ' ' < "/proc/$PID/cmdline" | grep -q 'packages/core/src/main.ts' &&
	tr '\0' '\n' < "/proc/$PID/environ" 2>/dev/null | grep -qx "DATABASE_URL=$DATABASE_URL"; then
	kill -TERM "$PID"
	for _ in $(seq 1 60); do kill -0 "$PID" 2>/dev/null || break; sleep 0.5; done
	kill -0 "$PID" 2>/dev/null && { echo "server $PID still running after 30 s" >&2; exit 1; }
else
	echo "PID $PID is not the server of run $RUN_ID; starting without stopping" >&2
fi
ss -ltn "sport = :$PORT" | grep -q LISTEN && { echo "port $PORT is taken by another process" >&2; exit 1; }

STARTS_BEFORE="$(grep -c '"message":"instance started"' "$SERVER_LOG" || true)"
rm -f "$SERVER_PID_FILE"
CHECKOUT="$REPO"
[ -f "$RUN_DIR/checkout" ] && CHECKOUT="$(cat "$RUN_DIR/checkout")"
cd "$CHECKOUT"
DATABASE_URL="$DATABASE_URL" SECRETS_KEY="$SECRETS_KEY" PORT="$PORT" INSTANCE_ADMIN_USERS="$ADMIN_ID" \
	CLIENT_DIRECTORY="$RUN_DIR/client" BUILT_IN_SOURCES_DIRECTORY="$RUN_DIR/sources" \
	PLUGIN_CACHE_DIRECTORY="$RUN_DIR/plugin-cache" \
	setsid bash -c 'echo $$ > "$0.tmp" && mv "$0.tmp" "$0" && exec bun packages/core/src/main.ts' "$SERVER_PID_FILE" \
	>> "$SERVER_LOG" 2>&1 < /dev/null &
for _ in $(seq 1 50); do [ -s "$SERVER_PID_FILE" ] && break; sleep 0.1; done
PID="$(cat "$SERVER_PID_FILE")"
for _ in $(seq 1 120); do
	[ "$(grep -c '"message":"instance started"' "$SERVER_LOG" || true)" -gt "$STARTS_BEFORE" ] && break
	kill -0 "$PID" 2>/dev/null || break
	sleep 0.5
done
if [ "$(grep -c '"message":"instance started"' "$SERVER_LOG" || true)" -le "$STARTS_BEFORE" ]; then
	echo "no new 'instance started' in $SERVER_LOG" >&2
	tail -5 "$SERVER_LOG" >&2
	exit 1
fi
[ "$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$PORT/health/ready")" = 200 ] || { echo "health/ready is not 200" >&2; exit 1; }
echo "run $RUN_ID restarted: $URL (pid $PID)"
