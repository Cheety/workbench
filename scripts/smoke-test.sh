#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
pulled_image="${SMOKE_TEST_PULL_IMAGE:-}"
image="${pulled_image:-${SMOKE_TEST_IMAGE:-workbench:smoke-test}}"
projects=(workbench-smoke-a workbench-smoke-b)
ports=("${SMOKE_TEST_PORT_A:-38081}" "${SMOKE_TEST_PORT_B:-38082}")
restored=workbench-smoke-restore
restored_port="${SMOKE_TEST_PORT_RESTORE:-38083}"
domain=workbench-smoke-a.localhost
https_ports=("${SMOKE_TEST_HTTPS_PORT_A:-38443}" "${SMOKE_TEST_HTTPS_PORT_RESTORE:-38444}")
http_ports=("${SMOKE_TEST_HTTP_PORT_A:-38480}" "${SMOKE_TEST_HTTP_PORT_RESTORE:-38481}")
workspace=00000000-0000-4000-8000-00000000aaaa
work=""
container=""
image_owned=""
curl_limits=(--show-error --connect-timeout 5 --max-time 30)

fail() {
	echo "smoke test failed: $*" >&2
	exit 1
}

compose() {
	local project=$1
	shift
	docker compose --project-directory "$root" --file "$root/compose.yaml" --env-file "$work/$project/.env" "$@"
}

cleanup() {
	local status=$?
	if [ -n "$work" ]; then
		for project in "${projects[@]}" "$restored"; do
			[ -f "$work/$project/.env" ] || continue
			if [ "$status" -ne 0 ]; then compose "$project" logs --no-color >&2 || true; fi
			compose "$project" down --volumes --remove-orphans >/dev/null 2>&1 || true
		done
		rm -rf "$work"
	fi
	if [ -n "$container" ]; then docker rm --force "$container" >/dev/null 2>&1 || true; fi
	if [ -n "$image_owned" ]; then docker image rm --force "$image" >/dev/null 2>&1 || true; fi
	exit "$status"
}
trap cleanup EXIT

for tool in docker curl jq openssl; do
	command -v "$tool" >/dev/null || fail "$tool is not installed"
done
work="$(mktemp -d)"

plugins=()
expected_migrations="$(for file in "$root"/packages/core/migrations/*.sql; do echo "core/$(basename "$file")"; done)"
for manifest in "$root"/packages/*/package.json; do
	plugin="$(jq --raw-output '.workbench.plugin.name // empty' "$manifest")"
	[ -n "$plugin" ] || continue
	plugins+=("$plugin")
	migrations="$(jq --raw-output '.workbench.plugin.migrations // empty' "$manifest")"
	[ -n "$migrations" ] || continue
	for file in "$(dirname "$manifest")/$migrations"/*.sql; do
		schema="${plugin/\//__}"
		if [ -f "$file" ]; then expected_migrations+=$'\n'"plugin_${schema//-/_}/$(basename "$file")"; fi
	done
done
expected_migrations="$(LC_ALL=C sort <<<"$expected_migrations")"
[[ " ${plugins[*]} " == *" workbench/reference "* ]] || fail "no plugin package provides the plugin workbench/reference"
all_active_plugins="$(printf '%s active\n' "${plugins[@]}" | LC_ALL=C sort)"

prepare_secrets() {
	local project=$1 password
	password="$(openssl rand -hex 24)"
	mkdir -p "$work/$project/secrets"
	chmod 700 "$work/$project/secrets"
	printf '%s\n' "$password" > "$work/$project/secrets/postgres_password"
	printf 'postgres://workbench:%s@postgres:5432/workbench\n' "$password" > "$work/$project/secrets/database_url"
	openssl rand -base64 32 > "$work/$project/secrets/secrets_key"
	chmod 644 "$work/$project/secrets/"*
}

write_env() {
	local project=$1 port=$2
	cat > "$work/$project/.env" <<-EOF
		COMPOSE_PROJECT_NAME=$project
		WORKBENCH_IMAGE=$image
		WORKBENCH_PORT=$port
		SECRETS_DIRECTORY=$work/$project/secrets
	EOF
}

enable_caddy() {
	cat >> "$work/$1/.env" <<-EOF
		COMPOSE_PROFILES=caddy
		WORKBENCH_DOMAIN=$domain
		CADDY_HTTP_PUBLISH=127.0.0.1:$2
		CADDY_HTTPS_PUBLISH=127.0.0.1:$3
	EOF
}

https_status() {
	local port=$1 root_certificate=$2
	curl "${curl_limits[@]}" --silent --output /dev/null --write-out '%{http_code}' --cacert "$root_certificate" \
		--resolve "$domain:$port:127.0.0.1" "https://$domain:$port/health/ready" || echo "no TLS connection"
}

caddy_root_certificate() {
	compose "$1" exec -T caddy cat /data/caddy/pki/authorities/local/root.crt > "$2"
}

psql_in() {
	compose "$1" exec -T postgres psql --username workbench --dbname workbench --tuples-only --no-align --command "$2"
}

installed_plugins() {
	psql_in "$1" "SELECT entry FROM (SELECT publisher || '/' || name || ' ' || CASE WHEN active THEN 'active' ELSE 'inactive' END AS entry FROM core.plugins) AS installed ORDER BY entry COLLATE \"C\""
}

create_owner_token() {
	local output token account
	output="$(compose "$1" exec -T workbench bun run --silent create-service-account --name smoke --valid-days 1)"
	token="$(jq --raw-output '.token // empty' <<<"$output" 2>/dev/null)" || token=""
	[ -n "$token" ] || fail "$1 printed no token field in the JSON output of create-service-account"
	account="$(jq --raw-output '.serviceAccount // empty' <<<"$output" 2>/dev/null)" || account=""
	[[ "$account" =~ ^[0-9a-f-]{36}$ ]] || fail "$1 printed no service account id in the JSON output of create-service-account"
	psql_in "$1" "INSERT INTO core.memberships (workspace_id, actor_kind, actor_id, role, created_at) VALUES ('$workspace', 'service_account', '$account', 'owner', now())" >/dev/null
	echo "$token"
}

create_note() {
	curl "${curl_limits[@]}" --silent --output "$work/$1.note" --write-out '%{http_code}' \
		--request POST "http://127.0.0.1:$2/api/workspaces/$workspace/operations/workbench/reference.createNote" \
		--header "Authorization: Bearer $3" --data '{"title":"Smoke"}'
}

bun_version="$(tr -d '[:space:]' < "$root/.bun-version")"
grep -q "oven/bun:$bun_version-slim@" "$root/Dockerfile" || fail "Dockerfile does not build on Bun $bun_version from .bun-version"
if [ -n "$pulled_image" ]; then
	docker image inspect "$image" >/dev/null 2>&1 || image_owned=yes
	docker pull "$image"
else
	if docker image inspect "$image" >/dev/null 2>&1; then fail "image $image exists already; set SMOKE_TEST_IMAGE to an unused name"; fi
	image_owned=yes
	docker build --tag "$image" "$root"
fi

user="$(docker image inspect --format '{{.Config.User}}' "$image")"
case "${user%%:*}" in
	"" | root | 0) fail "image runs as root (user '$user')" ;;
esac
environment="$(docker image inspect --format '{{json .Config.Env}}' "$image")"
if grep -Eq 'DATABASE_URL|PASSWORD|SECRET|TOKEN' <<<"$environment"; then
	fail "image environment names a secret"
fi
container="$(docker create "$image")"
files="$(docker export "$container" | tar -t)"
if grep -Eq '(^|/)\.env$|(^|/)secrets/' <<<"$files"; then fail "image contains an env file or secrets"; fi
if grep -Eq '^app/packages/.*\.test\.ts$' <<<"$files"; then fail "image contains tests"; fi
if grep -Eq '^app/packages/(plugin-[^/]+|build)/' <<<"$files"; then fail "image contains the sources of plugin packages"; fi
grep -Eq '^app/dist/sources/workbench/workbench-source\.json$' <<<"$files" || fail "image lacks the built-in source"
docker cp --quiet "$container:/app/dist/sources" "$work/sources"
essential_plugins="$(for artifact in "$work"/sources/*/*.tar.gz; do tar -xzOf "$artifact" artifact.json | jq --raw-output 'select(.essential) | .plugin'; done)"
first_start_plugins="$(for plugin in "${plugins[@]}"; do
	if grep -qxF "$plugin" <<<"$essential_plugins"; then echo "$plugin active"; else echo "$plugin inactive"; fi
done | LC_ALL=C sort)"

for index in "${!projects[@]}"; do
	prepare_secrets "${projects[$index]}"
	write_env "${projects[$index]}" "${ports[$index]}"
done
enable_caddy "${projects[0]}" "${http_ports[0]}" "${https_ports[0]}"
for project in "${projects[@]}"; do
	compose "$project" up --detach --wait --wait-timeout 180
done
for project in "${projects[@]}"; do
	installed="$(installed_plugins "$project")"
	[ "$installed" = "$first_start_plugins" ] || fail "$project installed on its first start $installed, expected $first_start_plugins"
	psql_in "$project" "UPDATE core.plugins SET active = true" >/dev/null
	compose "$project" restart workbench
	compose "$project" up --detach --wait --wait-timeout 180
	installed="$(installed_plugins "$project")"
	[ "$installed" = "$all_active_plugins" ] || fail "$project holds the plugins $installed after activating all, expected $all_active_plugins"
done

caddy_root_certificate "${projects[0]}" "$work/caddy-root.crt"
tls="$(https_status "${https_ports[0]}" "$work/caddy-root.crt")"
[ "$tls" = 200 ] || fail "${projects[0]} answers https://$domain/health/ready through Caddy with $tls"
redirect="$(curl "${curl_limits[@]}" --silent --output /dev/null --write-out '%{http_code} %{redirect_url}' \
	--resolve "$domain:${http_ports[0]}:127.0.0.1" "http://$domain:${http_ports[0]}/health/ready")"
[[ "$redirect" == 30[178]" https://$domain/health/ready" ]] || fail "${projects[0]} answers plain HTTP with $redirect instead of a redirect to HTTPS"
caddy_in_b="$(compose "${projects[1]}" ps --all --services | grep -x caddy || true)"
[ -z "$caddy_in_b" ] || fail "${projects[1]} starts Caddy without the profile caddy"

declare -A tokens
for index in "${!projects[@]}"; do
	project="${projects[$index]}"
	port="${ports[$index]}"

	ready="$(curl "${curl_limits[@]}" --silent --output /dev/null --write-out '%{http_code}' "http://127.0.0.1:$port/health/ready")"
	[ "$ready" = 200 ] || fail "$project answers /health/ready with $ready"

	shell="$(curl "${curl_limits[@]}" --silent --output "$work/$project.shell" --write-out '%{http_code}' "http://127.0.0.1:$port/")"
	[ "$shell" = 200 ] || fail "$project answers / with $shell instead of the shell"
	script="$(grep -oE '/assets/[^"]+\.js' "$work/$project.shell" | head -n 1)" || script=""
	[ -n "$script" ] || fail "$project serves a shell that loads no script"
	asset="$(curl "${curl_limits[@]}" --silent --output /dev/null --write-out '%{http_code}' "http://127.0.0.1:$port$script")"
	[ "$asset" = 200 ] || fail "$project answers $script with $asset"

	uid="$(compose "$project" exec -T workbench id -u)"
	[ "$uid" != 0 ] || fail "$project runs its container as root"

	applied="$(psql_in "$project" "SELECT entry FROM (SELECT schema_name || '/' || migration AS entry FROM core.migrations) AS applied ORDER BY entry COLLATE \"C\"")"
	[ "$applied" = "$expected_migrations" ] || fail "$project applied migrations $applied, expected $expected_migrations"

	psql_in "$project" "INSERT INTO core.workspaces (id, name, created_at) VALUES ('$workspace', 'Smoke', now())" >/dev/null
	tokens[$project]="$(create_owner_token "$project")"

	status="$(create_note "$project" "$port" "${tokens[$project]}")"
	[ "$status" = 200 ] || fail "$project answers workbench/reference.createNote with $status: $(cat "$work/$project.note")"
	grep -q '"title":"Smoke"' "$work/$project.note" || fail "$project returned $(cat "$work/$project.note")"
done

foreign="$(create_note "${projects[1]}" "${ports[1]}" "${tokens[${projects[0]}]}")"
[ "$foreign" = 401 ] || fail "${projects[1]} accepts a token of ${projects[0]} with $foreign"

resources_in_use() {
	local containers
	mapfile -t containers < <(compose "$1" ps --quiet)
	docker inspect --format '{{range .Mounts}}{{if eq .Type "volume"}}volume {{.Name}}{{println}}{{end}}{{end}}{{range $network, $_ := .NetworkSettings.Networks}}network {{$network}}{{println}}{{end}}' "${containers[@]}" | sed '/^$/d' | LC_ALL=C sort -u
}

for project in "${projects[@]}"; do
	used="$(resources_in_use "$project")"
	expected="$(printf '%s\n' "network ${project}_database" "network ${project}_default" "volume ${project}_postgres-data")"
	if [ "$project" = "${projects[0]}" ]; then expected+=$'\n'"$(printf '%s\n' "volume ${project}_caddy-data" "volume ${project}_caddy-config")"; fi
	expected="$(LC_ALL=C sort <<<"$expected")"
	[ "$used" = "$expected" ] || fail "$project uses $used, expected only its own $expected"
done

backup="$work/backup"
backup_key="$work/backup-key"
mkdir -p "$backup" "$backup_key"
chmod 700 "$backup" "$backup_key"
compose "${projects[0]}" exec -T postgres pg_dump --username workbench --dbname workbench --format custom > "$backup/workbench.dump"
compose "${projects[0]}" run --rm --no-deps -T --entrypoint tar caddy -C /data -cf - . > "$backup/caddy-data.tar"
tar -C "$work/${projects[0]}/secrets" --exclude secrets_key -cf "$backup/secrets.tar" .
cp "$work/${projects[0]}/secrets/secrets_key" "$backup_key/secrets_key"
for directory in "$backup" "$backup_key"; do
	[ "$(stat -c %a "$directory")" = 700 ] || fail "$directory has mode $(stat -c %a "$directory"), expected 700"
done
backed_up_secrets="$(tar -tf "$backup/secrets.tar")"
if grep -q secrets_key <<<"$backed_up_secrets"; then fail "the backup of the secrets contains secrets_key"; fi

mkdir -p "$work/$restored"
mkdir -m 700 "$work/$restored/secrets"
tar -C "$work/$restored/secrets" -xf "$backup/secrets.tar"
cp "$backup_key/secrets_key" "$work/$restored/secrets/secrets_key"
write_env "$restored" "$restored_port"
enable_caddy "$restored" "${http_ports[1]}" "${https_ports[1]}"
compose "$restored" up --detach --wait --wait-timeout 180 postgres
compose "$restored" exec -T postgres pg_restore --username workbench --dbname workbench --no-owner --exit-on-error --single-transaction < "$backup/workbench.dump"
compose "$restored" run --rm --no-deps -T --entrypoint tar caddy -C /data -xf - < "$backup/caddy-data.tar"
compose "$restored" up --detach --wait --wait-timeout 180

notes() {
	psql_in "$1" "SELECT count(*) FROM plugin_workbench__reference.notes"
}
restored_plugins="$(installed_plugins "$restored")"
[ "$restored_plugins" = "$all_active_plugins" ] || fail "$restored holds the plugins $restored_plugins, expected $all_active_plugins from the backup of ${projects[0]}"
[ "$(notes "$restored")" = "$(notes "${projects[0]}")" ] || fail "$restored holds $(notes "$restored") notes, ${projects[0]} $(notes "${projects[0]}")"
restored_note="$(create_note "$restored" "$restored_port" "${tokens[${projects[0]}]}")"
[ "$restored_note" = 200 ] || fail "$restored answers the restored token of ${projects[0]} with $restored_note: $(cat "$work/$restored.note")"
tls="$(https_status "${https_ports[1]}" "$work/caddy-root.crt")"
[ "$tls" = 200 ] || fail "$restored answers https://$domain/health/ready with $tls under the restored Caddy CA"
secrets_key_in() {
	compose "$1" exec -T workbench cat /run/secrets/secrets_key
}
[ "$(secrets_key_in "$restored")" = "$(secrets_key_in "${projects[0]}")" ] || fail "$restored runs with a different secrets_key than ${projects[0]}, its stored Secrets would not decrypt"

echo "smoke test passed"
