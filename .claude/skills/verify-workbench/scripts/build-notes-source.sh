#!/usr/bin/env bash
# Build a real plugin source for update and downgrade journeys: the reference plugin copied as `acme/notes`
# (German labels "Acme-…", shortcut Alt+Shift+M, view text "Version <v>.") in versions 0.1.0 and 0.2.0, as
# artifacts of @workbench/build with their workbench-source.json.
#
#   build-notes-source.sh <run-id> [<workbench range of 0.1.0>]
#
# With a range, 0.1.0 names it under `workbench` in its manifest (journey `plugin-downgrade-workbench-range`);
# 0.2.0 never names one.
#
# With NOTES_NEVER_STARTED=1 it builds 0.1.0, 0.2.0 and 0.3.0, and 0.2.0's `activate` throws, so that version
# never starts (`activation_failed`; journey `plugin-downgrade-never-started`).
#
# Writes $RUN_DIR/notes-source/<version>/ (removed by cleanup.sh with the run directory). The copy is made in
# a detached scratch worktree of HEAD under the run directory, so the checkout and its bun.lock stay untouched;
# the worktree is removed again. Artifact URLs point at a placeholder; the journey's source server rewrites them.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
export PATH="$HOME/.bun/bin:$PATH"
cd "$REPO"

RUN_ID="${1:?usage: build-notes-source.sh <run-id>}"
[[ "$RUN_ID" =~ ^[a-z0-9]+$ ]] || { echo "run-id must match [a-z0-9]+" >&2; exit 2; }
RUN_DIR="/tmp/verify-workbench/$RUN_ID"
[ -d "$RUN_DIR" ] || { echo "no run $RUN_ID" >&2; exit 2; }
OUT="$RUN_DIR/notes-source"
COPY="$RUN_DIR/notes-repo"
BASE_URL="http://127.0.0.1:9/"
OLD_RANGE="${2:-}"

remove_copy() { git -C "$REPO" worktree remove --force "$COPY" 2>/dev/null || rm -rf "$COPY"; git -C "$REPO" worktree prune; }
trap remove_copy EXIT

rm -rf "$OUT" "$COPY"
git worktree add --quiet --detach "$COPY" HEAD
PLUGIN="$COPY/packages/plugin-acme--notes"
cp -r "$COPY/packages/plugin-reference" "$PLUGIN"
find "$PLUGIN/src" -name '*.test.ts*' -delete
grep -rl 'workbench/reference\|plugin-reference\|workbench__reference' "$PLUGIN" |
	xargs sed -i 's#workbench/reference#acme/notes#g; s#@workbench/plugin-reference#@acme/plugin-notes#g; s#workbench__reference#acme__notes#g'
sed -i 's/"Referenz"/"Acme-Notizen"/; s/"Notiz anlegen"/"Acme-Notiz anlegen"/; s/"Referenz-Zusammenfassung"/"Acme-Zusammenfassung"/;
	s/Zusammenfassung der Referenz zeigen/Acme-Zusammenfassung zeigen/; s/Referenz-Plugin, kompakt/Acme-Plugin, kompakt/;
	s/Diesen Eintrag trägt das Referenz-Plugin/Diesen Eintrag trägt das Acme-Plugin/' "$PLUGIN/src/client/messages/de.json"
sed -i 's/Alt+Shift+N/Alt+Shift+M/' "$PLUGIN/src/client/catalog.ts"
(cd "$COPY" && bun install --silent >/dev/null)

VERSIONS="0.1.0 0.2.0"
FAILING=""
if [ "${NOTES_NEVER_STARTED:-}" = 1 ]; then VERSIONS="0.1.0 0.2.0 0.3.0"; FAILING=0.2.0; fi

for VERSION in $VERSIONS; do
	sed -i -E "s/\"version\": \"[^\"]+\"/\"version\": \"$VERSION\"/" "$PLUGIN/package.json"
	sed -i '/^\tactivate() {/d' "$PLUGIN/src/plugin.ts"
	if [ "$VERSION" = "$FAILING" ]; then
		sed -i "s/^\textensionPoints: \[noteTemplates\],\$/&\n\tactivate() { throw new Error(\"acme\/notes $VERSION fails to activate on purpose\"); },/" "$PLUGIN/src/plugin.ts"
		grep -q "^	activate() {" "$PLUGIN/src/plugin.ts" || { echo "no extensionPoints line in plugin.ts" >&2; exit 1; }
	fi
	# The range goes into the plugin's manifest (definePlugin), from which @workbench/build writes artifact.json.
	sed -i '/^\t\tworkbench: "/d' "$PLUGIN/src/plugin.ts"
	if [ "$VERSION" = 0.1.0 ] && [ -n "$OLD_RANGE" ]; then
		sed -i "s/^\t\tname: REFERENCE_PLUGIN,\$/&\n\t\tworkbench: \"$OLD_RANGE\",/" "$PLUGIN/src/plugin.ts"
		grep -q "^		workbench: \"$OLD_RANGE\"," "$PLUGIN/src/plugin.ts" || { echo "no manifest name line in plugin.ts" >&2; exit 1; }
	fi
	sed -i -E "s/eine View beiträgt\.( Version [0-9.]+\.)?\"/eine View beiträgt. Version $VERSION.\"/" "$PLUGIN/src/client/messages/de.json"
	(cd "$COPY" && bun packages/build/src/cli.ts --output "$OUT/$VERSION" --base-url "$BASE_URL" --publisher acme) >&2
done
echo "notes source built: $OUT"
