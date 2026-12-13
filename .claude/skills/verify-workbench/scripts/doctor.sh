#!/usr/bin/env bash
# Read-only check: is this run's instance worth driving? Exit 0 only if every line is ok.
#
#   doctor.sh <run-id>
set -uo pipefail

RUN_ID="${1:?usage: doctor.sh <run-id>}"
STATE="/tmp/verify-workbench/$RUN_ID/state.env"
[ -f "$STATE" ] || { echo "FAIL no state for run $RUN_ID ($STATE)"; exit 1; }
# shellcheck disable=SC1090
. "$STATE"

status=0
check() { # check <label> <command...>
	local label="$1"; shift
	if "$@" >/dev/null 2>&1; then echo "ok   $label"; else echo "FAIL $label"; status=1; fi
}

PID="$(cat "$SERVER_PID_FILE" 2>/dev/null || true)"
check "server process $PID runs main.ts" bash -c "tr '\\0' ' ' < /proc/$PID/cmdline | grep -q packages/core/src/main.ts"
check "server process $PID runs on database $DB" bash -c "tr '\\0' '\\n' < /proc/$PID/environ | grep -qxF 'DATABASE_URL=$DATABASE_URL'"
check "port $PORT is owned by that process" bash -c "ss -ltnp 'sport = :$PORT' | grep -q 'pid=$PID,'"
check "log has 'instance started'" grep -q '"message":"instance started"' "$SERVER_LOG"
check "log has no 'instance failed to start'" bash -c "! grep -q 'instance failed to start' '$SERVER_LOG'"
check "health/ready is 200" bash -c "[ \"\$(curl -s -o /dev/null -w '%{http_code}' ${URL}health/ready)\" = 200 ]"
check "GET / serves the shell (200)" bash -c "[ \"\$(curl -s -o /dev/null -w '%{http_code}' ${URL})\" = 200 ]"
check "database $DB has the expected active plugins" bash -c "cd '$REPO' && docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d '$DB' -tAc \"SELECT string_agg(name, ',' ORDER BY name) FROM core.plugins WHERE active\" | grep -qx 'default-layout,reference'"
if [ -f "$AUTH_FILE" ]; then
	check "auth state still logs in (GET /api/session 200)" bash -c "cd '$RUN_DIR' && bun -e 'const s=JSON.parse(await Bun.file(process.argv[1]).text());const c=s.cookies.map((c:any)=>c.name+\"=\"+c.value).join(\"; \");const r=await fetch(process.argv[2]+\"api/session\",{headers:{cookie:c}});process.exit(r.status===200?0:1)' '$AUTH_FILE' '$URL'"
else
	echo "note no $AUTH_FILE yet (run the login step in SKILL.md)"
fi
exit $status
