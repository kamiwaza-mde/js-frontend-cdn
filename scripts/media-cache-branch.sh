#!/usr/bin/env bash
#
# media-cache-branch.sh — keep the screenshot cache and its orphan branch aligned.
#
# The screenshot cache (media-cache/) is third-party content we do NOT own; it is
# kept OUT of main to avoid binary churn, and lives on the orphan `media-cache`
# branch instead. CI pulls that branch into the build context so the container
# build hits the cache instead of re-downloading (and 429ing on) upstream images.
#
# This script does the branch<->working-tree dance for you using a throwaway git
# worktree, so it never switches your current branch or disturbs uncommitted work.
#
# Usage:
#   scripts/media-cache-branch.sh status   # what a push would change (default)
#   scripts/media-cache-branch.sh push     # commit local media-cache/ -> branch, push
#   scripts/media-cache-branch.sh pull      # populate local media-cache/ from branch
#
# Env overrides: BRANCH (default media-cache), REMOTE (default origin).
set -euo pipefail

BRANCH="${BRANCH:-media-cache}"
REMOTE="${REMOTE:-origin}"
CACHE_DIR="media-cache"

ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

command -v rsync >/dev/null 2>&1 || { echo "error: rsync is required" >&2; exit 1; }

# Throwaway worktree; always cleaned up, even on error.
WT_PARENT="$(mktemp -d "${TMPDIR:-/tmp}/media-cache-wt.XXXXXX")"
WT="$WT_PARENT/wt"
cleanup() {
  if [ -d "$WT" ]; then git worktree remove --force "$WT" >/dev/null 2>&1 || true; fi
  rm -rf "$WT_PARENT"
  git worktree prune >/dev/null 2>&1 || true
}
trap cleanup EXIT

remote_has_branch() { git ls-remote --exit-code --heads "$REMOTE" "$BRANCH" >/dev/null 2>&1; }
local_has_branch()  { git show-ref --verify --quiet "refs/heads/$BRANCH"; }

# Materialize the branch (or a fresh orphan) into $WT, checked out and writable.
checkout_branch_worktree() {
  if remote_has_branch; then
    git fetch --quiet "$REMOTE" "$BRANCH" || true
    git worktree add -B "$BRANCH" "$WT" "$REMOTE/$BRANCH" >/dev/null
  elif local_has_branch; then
    git worktree add -B "$BRANCH" "$WT" "$BRANCH" >/dev/null
  else
    echo "note: branch '$BRANCH' does not exist yet — creating it as an orphan." >&2
    git worktree add --detach "$WT" HEAD >/dev/null
    ( cd "$WT"
      git checkout --orphan "$BRANCH" >/dev/null 2>&1
      git reset -q -- .                 # unstage everything carried from HEAD
      git clean -fdq )                  # and wipe the working tree clean
  fi
}

require_local_cache() {
  if [ ! -d "$CACHE_DIR" ] || [ -z "$(ls -A "$CACHE_DIR" 2>/dev/null)" ]; then
    echo "error: local '$CACHE_DIR/' is empty — nothing to push." >&2
    echo "       run a build or 'npm run preload-media' to populate it first." >&2
    exit 1
  fi
}

cmd_status() {
  if ! remote_has_branch && ! local_has_branch; then
    echo "branch '$BRANCH' does not exist yet."
    local n; n="$( [ -d "$CACHE_DIR" ] && find "$CACHE_DIR" -type f | wc -l | tr -d ' ' || echo 0)"
    echo "local $CACHE_DIR/ has $n file(s); run: $0 push"
    return 0
  fi
  checkout_branch_worktree
  mkdir -p "$WT/$CACHE_DIR"
  echo "Differences a 'push' would apply to '$BRANCH' (local -> branch):"
  # -n dry-run, -i itemize; '/' trailing = contents. --delete shows removals too.
  local out
  out="$(rsync -rni --delete "$CACHE_DIR/" "$WT/$CACHE_DIR/" 2>/dev/null || true)"
  if [ -z "$out" ]; then
    echo "  (in sync — nothing to push)"
  else
    echo "$out" | sed 's/^/  /'
  fi
}

cmd_push() {
  require_local_cache
  checkout_branch_worktree
  mkdir -p "$WT/$CACHE_DIR"
  # Mirror local cache onto the branch (add/update/delete) so the branch is an
  # exact copy of what we have locally. media-cache/README.md rides along.
  rsync -a --delete "$CACHE_DIR/" "$WT/$CACHE_DIR/"
  ( cd "$WT"
    git add -A "$CACHE_DIR"
    if git diff --cached --quiet; then
      echo "branch '$BRANCH' already up to date — nothing to commit."
      exit 0
    fi
    local n; n="$(git diff --cached --numstat | wc -l | tr -d ' ')"
    git commit -q -m "Update screenshot cache ($n file change(s))"
    git push -q -u "$REMOTE" "$BRANCH"
    echo "pushed screenshot cache to $REMOTE/$BRANCH ($n file change(s))." )
}

cmd_pull() {
  if ! remote_has_branch && ! local_has_branch; then
    echo "error: branch '$BRANCH' does not exist yet — run '$0 push' first." >&2
    exit 1
  fi
  checkout_branch_worktree
  mkdir -p "$CACHE_DIR" "$WT/$CACHE_DIR"
  # Mirror the branch into the working tree so local exactly matches the branch.
  rsync -a --delete "$WT/$CACHE_DIR/" "$CACHE_DIR/"
  local n; n="$(find "$CACHE_DIR" -type f | wc -l | tr -d ' ')"
  echo "pulled screenshot cache from $BRANCH -> $CACHE_DIR/ ($n file(s))."
}

case "${1:-status}" in
  status) cmd_status ;;
  push)   cmd_push ;;
  pull)   cmd_pull ;;
  -h|--help|help)
    sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//' ;;
  *) echo "unknown command: $1" >&2; echo "try: $0 status|push|pull" >&2; exit 1 ;;
esac
