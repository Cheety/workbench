#!/usr/bin/env bash
# Start an isolated Workbench instance for verification and print its run state.
#
#   launch.sh [run-id]
#
# Creates its own database in the shared dev Postgres, builds client and built-in
# sources into the run directory, creates an admin account, starts the server as a
# detached daemon (own session, survives this shell) and waits until it is usable.
# Never runs `docker compose down`; the dev Postgres is shared across worktrees.
set -euo pipefail

# Resolved before the `cd` below, so a relative invocation path still finds cleanup.sh.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
export PATH="$HOME/.bun/bin:$PATH"
cd "$REPO"

RUN_ID="${1:-v$(date +%s)$$}"
[[ "$RUN_ID" =~ ^[a-z0-9]+$ ]] || { echo "run-id must match [a-z0-9]+" >&2; exit 2; }
RUN_DIR="/tmp/verify-workbench/$RUN_ID"
DB="workbench_verify_$RUN_ID"
COMPOSE=(docker compose -f compose.dev.yaml)
PSQL=("${COMPOSE[@]}" exec -T postgres psql -U workbench -v ON_ERROR_STOP=1)
# Fixed, test-only key of docs/verification.md; it guards nothing outside this throwaway database.
SECRETS_KEY="dmVyaWZ5LXNlY3JldHMta2V5LW9mLXdvcmtiZW5jaCE="

# A plain mkdir is the claim on the run id: if it fails, the directory belongs to another run
# and the exit happens before the cleanup trap is installed, so that run stays untouched.
mkdir -p "$(dirname "$RUN_DIR")"
mkdir -m 700 "$RUN_DIR" 2>/dev/null || { echo "run $RUN_ID already exists: $RUN_DIR" >&2; exit 2; }

# Every exit after this point, whether by a failing command, an explicit `exit` or a signal, removes
# what this run created unless the launch completed. cleanup.sh only touches this run's id.
LAUNCHED=false
cleanup_unless_launched() {
	"$LAUNCHED" && return
	echo "launch failed; cleaning up run $RUN_ID" >&2
	"$SCRIPT_DIR/cleanup.sh" "$RUN_ID" >&2 || true
}
trap cleanup_unless_launched EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

"${COMPOSE[@]}" up --detach --wait >/dev/null
"${PSQL[@]}" -d workbench_test -c "CREATE DATABASE $DB" >/dev/null

CLIENT_DIRECTORY="$RUN_DIR/client"
BUILT_IN_SOURCES_DIRECTORY="$RUN_DIR/sources"
PLUGIN_CACHE_DIRECTORY="$RUN_DIR/plugin-cache"
DATABASE_URL="postgres://workbench:workbench@127.0.0.1:54329/$DB"

CLIENT_DIRECTORY="$CLIENT_DIRECTORY" BUILT_IN_SOURCES_DIRECTORY="$BUILT_IN_SOURCES_DIRECTORY" \
	bun run build > "$RUN_DIR/build.log" 2>&1

(umask 077; openssl rand -hex 16 > "$RUN_DIR/password")
DATABASE_URL="$DATABASE_URL" SECRETS_KEY="$SECRETS_KEY" \
	bun run --silent create-user --name admin < "$RUN_DIR/password" > "$RUN_DIR/user.json" 2> "$RUN_DIR/create-user.log"
ADMIN_ID="$(sed -E 's/.*"user":"([^"]+)".*/\1/' "$RUN_DIR/user.json")"

# The port is picked right before each start, not before the build: a port free minutes earlier may be taken
# by then, and between stop and restart another launch may grab it. Two launches can still pick the same port
# at the same moment; the loser's server fails to bind and is started again on the next free port.
PORT=""
TRIED_PORTS=" "
pick_free_port() {
	local candidate
	for candidate in $(seq 3200 3299); do
		[[ "$TRIED_PORTS" == *" $candidate "* ]] && continue
		if ! ss -ltn "sport = :$candidate" | grep -q LISTEN; then PORT="$candidate"; return 0; fi
	done
	echo "no free port in 3200-3299" >&2
	return 1
}

# setsid gives the server its own session: it outlives this shell and is stopped by PID, not by name.
# The PID file holds the PID of the exec'd bun process; it is renamed into place so it is never read half-written.
start_server() {
	local attempt pid
	TRIED_PORTS=" "
	for attempt in 1 2 3 4 5; do
		pick_free_port || return 1
		TRIED_PORTS+="$PORT "
		rm -f "$RUN_DIR/server.pid"
		DATABASE_URL="$DATABASE_URL" SECRETS_KEY="$SECRETS_KEY" PORT="$PORT" INSTANCE_ADMIN_USERS="$ADMIN_ID" \
			CLIENT_DIRECTORY="$CLIENT_DIRECTORY" BUILT_IN_SOURCES_DIRECTORY="$BUILT_IN_SOURCES_DIRECTORY" \
			PLUGIN_CACHE_DIRECTORY="$PLUGIN_CACHE_DIRECTORY" \
			setsid bash -c 'echo $$ > "$0.tmp" && mv "$0.tmp" "$0" && exec bun packages/core/src/main.ts' "$RUN_DIR/server.pid" \
			> "$RUN_DIR/server.log" 2>&1 < /dev/null &
		for _ in $(seq 1 50); do [ -s "$RUN_DIR/server.pid" ] && break; sleep 0.1; done
		pid="$(cat "$RUN_DIR/server.pid")"
		for _ in $(seq 1 120); do
			grep -q '"message":"instance started"' "$RUN_DIR/server.log" && break
			kill -0 "$pid" 2>/dev/null || break
			sleep 0.5
		done
		if grep -q '"message":"instance started"' "$RUN_DIR/server.log"; then
			[ "$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$PORT/health/ready")" = 200 ] || { echo "health/ready is not 200" >&2; return 1; }
			return 0
		fi
		if ! kill -0 "$pid" 2>/dev/null && grep -q '"message":"server failed to start"' "$RUN_DIR/server.log"; then
			echo "port $PORT could not be bound (attempt $attempt), trying another" >&2
			continue
		fi
		echo "no 'instance started' in $RUN_DIR/server.log" >&2
		tail -5 "$RUN_DIR/server.log" >&2
		return 1
	done
	echo "server bound no port in 3200-3299 after 5 attempts" >&2
	return 1
}

stop_server() {
	local pid
	pid="$(cat "$RUN_DIR/server.pid")"
	kill -TERM "$pid"
	for _ in $(seq 1 60); do kill -0 "$pid" 2>/dev/null || return 0; sleep 0.5; done
	echo "server $pid did not stop" >&2
	return 1
}

# First start installs the built-in plugins; only workbench/default-layout is active afterwards.
# Verification scaffolding: activate workbench/reference (what an admin does on /?page=plugins) and restart,
# so its views, commands and setting exist. The plugin-administration feature exercises the real activation path.
# workbench/tasks has no client part and stays inactive.
start_server
stop_server
"${PSQL[@]}" -d "$DB" -c "UPDATE core.plugins SET active = true WHERE publisher = 'workbench' AND name = 'reference'" >/dev/null
start_server

# Written after the final start, so PORT and URL are the port the server actually bound.
cat > "$RUN_DIR/state.env" <<STATE
RUN_ID=$RUN_ID
RUN_DIR=$RUN_DIR
REPO=$REPO
DB=$DB
DATABASE_URL=$DATABASE_URL
PORT=$PORT
URL=http://localhost:$PORT/
ADMIN_NAME=admin
ADMIN_ID=$ADMIN_ID
PASSWORD_FILE=$RUN_DIR/password
AUTH_FILE=$RUN_DIR/auth.json
SERVER_LOG=$RUN_DIR/server.log
SERVER_PID_FILE=$RUN_DIR/server.pid
STATE

# Scaffolding: the shell has no screen to create a workspace, so create "Verify" and make admin its owner
# through the same operations an operator would call. Without it the admin is in no workspace and notes,
# the workspace bar and workspace settings have nothing to show.
# Password, session cookie and CSRF token reach curl through files in the mode-700 run directory, never as
# arguments: a process's command line is readable by every local user (`ps`).
API="http://localhost:$PORT/api"
umask 077
printf '{"name":"admin","password":"%s"}' "$(< "$RUN_DIR/password")" > "$RUN_DIR/login.json"
LOGIN="$(curl -si -X POST "$API/session" -H 'Content-Type: application/json' --data "@$RUN_DIR/login.json")"
rm -f "$RUN_DIR/login.json"
COOKIE="$(printf '%s' "$LOGIN" | grep -i '^set-cookie' | sed -E 's/.*(__Host-workbench-session=[^;]+).*/\1/')"
CSRF="$(printf '%s' "$LOGIN" | tail -1 | sed -E 's/.*"csrfToken":"([^"]+)".*/\1/')"
printf 'Cookie: %s\nX-CSRF-Token: %s\n' "$COOKIE" "$CSRF" > "$RUN_DIR/seed.headers"
operation() { # operation <path-under-api> <json>
	printf '%s' "$2" | curl -sf -X POST "$API/$1" -H "@$RUN_DIR/seed.headers" --data @-
}
WORKSPACE_ID="$(operation operations/core.createWorkspace '{"name":"Verify"}' | sed -E 's/.*"id":"([^"]+)".*/\1/')"
operation "workspaces/$WORKSPACE_ID/operations/core.grantMembership" \
	"{\"actor\":{\"kind\":\"user\",\"id\":\"$ADMIN_ID\"},\"role\":\"owner\"}" > "$RUN_DIR/membership.json"
echo "WORKSPACE_ID=$WORKSPACE_ID" >> "$RUN_DIR/state.env"

LAUNCHED=true
echo "run $RUN_ID ready: http://localhost:$PORT/  (state: $RUN_DIR/state.env)"
