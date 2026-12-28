#!/usr/bin/env bash
# Build a real plugin source for the plugin-downgrade-restore-blocked journey: the fixture `beta/digest` 0.1.0
# (scripts/fixtures/beta-digest, a migration that creates a view over `plugin_acme__notes.notes`) as an artifact
# of @workbench/build with its workbench-source.json.
#
#   build-digest-source.sh <run-id>
#
# Writes $RUN_DIR/digest-source/0.1.0/ (removed by cleanup.sh with the run directory). The build runs in a
# detached scratch worktree of HEAD under the run directory, so the checkout and its bun.lock stay untouched;
# the worktree is removed again. Artifact URLs point at a placeholder; the journey's source server rewrites them.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
export PATH="$HOME/.bun/bin:$PATH"
cd "$REPO"

RUN_ID="${1:?usage: build-digest-source.sh <run-id>}"
[[ "$RUN_ID" =~ ^[a-z0-9]+$ ]] || { echo "run-id must match [a-z0-9]+" >&2; exit 2; }
RUN_DIR="/tmp/verify-workbench/$RUN_ID"
[ -d "$RUN_DIR" ] || { echo "no run $RUN_ID" >&2; exit 2; }
OUT="$RUN_DIR/digest-source"
COPY="$RUN_DIR/digest-repo"
BASE_URL="http://127.0.0.1:9/"

remove_copy() { git -C "$REPO" worktree remove --force "$COPY" 2>/dev/null || rm -rf "$COPY"; git -C "$REPO" worktree prune; }
trap remove_copy EXIT

rm -rf "$OUT" "$COPY"
git worktree add --quiet --detach "$COPY" HEAD
cp -r "$SCRIPT_DIR/fixtures/beta-digest" "$COPY/packages/plugin-beta--digest"
(cd "$COPY" && bun install --silent >/dev/null)
(cd "$COPY" && bun packages/build/src/cli.ts --output "$OUT/0.1.0" --base-url "$BASE_URL" --publisher beta) >&2
echo "digest source built: $OUT"
