#!/usr/bin/env bash
# Upgrade the Workbench of one verification run, the way an operator deploys a newer release: a detached
# scratch worktree of HEAD under the run directory whose `packages/core/package.json` names <version> (the
# instance's Workbench version, `WORKBENCH_VERSION`), then `restart.sh` on the same port and database from it.
# Every later `restart.sh` of the run keeps that checkout; `cleanup.sh` removes it.
#
#   upgrade-instance.sh <run-id> <version>
#
# Only the version number changes; the code is the checkout's HEAD. The client and built-in sources stay the
# run's own build. With CORE_MIGRATION=<file.sql> the file is added to the core migrations of the scratch
# worktree, so the upgraded start applies it like a migration of a later Workbench release (journey
# `plugin-downgrade-restore-blocked-core-column`: a NOT NULL column a Snapshot holds no value for).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
export PATH="$HOME/.bun/bin:$PATH"
cd "$REPO"

RUN_ID="${1:?usage: upgrade-instance.sh <run-id> <version>}"
VERSION="${2:?usage: upgrade-instance.sh <run-id> <version>}"
[[ "$RUN_ID" =~ ^[a-z0-9]+$ ]] || { echo "run-id must match [a-z0-9]+" >&2; exit 2; }
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "version must be MAJOR.MINOR.PATCH" >&2; exit 2; }
RUN_DIR="/tmp/verify-workbench/$RUN_ID"
[ -f "$RUN_DIR/state.env" ] || { echo "no run $RUN_ID" >&2; exit 2; }
COPY="$RUN_DIR/upgraded-repo"

[ -d "$COPY" ] && { git -C "$REPO" worktree remove --force "$COPY" 2>/dev/null || rm -rf "$COPY"; }
git worktree prune
git worktree add --quiet --detach "$COPY" HEAD
sed -i -E "0,/\"version\": \"[^\"]+\"/s//\"version\": \"$VERSION\"/" "$COPY/packages/core/package.json"
if [ -n "${CORE_MIGRATION:-}" ]; then
	[ -f "$CORE_MIGRATION" ] || { echo "no file $CORE_MIGRATION" >&2; exit 2; }
	cp "$CORE_MIGRATION" "$COPY/packages/core/migrations/"
fi
(cd "$COPY" && bun install --silent >/dev/null)
echo "$COPY" > "$RUN_DIR/checkout"
"$SCRIPT_DIR/restart.sh" "$RUN_ID"
echo "run $RUN_ID upgraded to workbench $VERSION"
