#!/usr/bin/env bash
# rebuild.sh — admin helper: re-pin, rebuild the image, and redeploy the container.
#
# The one-shot version of the manual flow. By default it:
#   1. re-pins libraries.lock.json from libraries.yaml   (node scripts/fetch.mjs --update)
#   2. builds the image                                    (docker build --load)
#   3. swaps the running container                         (stop/rm old, run new)
#   4. prunes the now-dangling old image
#   5. health-checks the new container
#
# Step 1 matters: a plain `docker build` resolves from the COMMITTED lockfile, so it would
# ignore fresh libraries.yaml edits (e.g. from `check-updates --apply`) unless the lockfile
# is re-pinned first. Skip it with --no-update when you only changed code, not versions.
#
# Usage:
#   scripts/rebuild.sh                 # re-pin + build + redeploy + prune  (or: npm run rebuild)
#   scripts/rebuild.sh --no-update     # build from the committed lockfile (no re-resolve)
#   scripts/rebuild.sh --no-deploy     # build only; leave the running container as-is
#   scripts/rebuild.sh --no-prune      # keep the old image
#   scripts/rebuild.sh --help
#
# Config via env (defaults match the current deployment):
#   IMAGE=js-cdn:1.0  NAME=js-cdn  PORT=18080
#   INTRO=docs/INTRO.sample.md              (mounted at /var/www/INTRO.md; skipped if missing)
#   PUBLIC_ORIGIN=https://cdn.example.com   (optional; advertised to the UI)
#   RESTART=unless-stopped
#   TLS_KEY=/certs/privkey.pem TLS_CERT=/certs/fullchain.pem [TLS_CA=…] CERTS_DIR=/host/certs
#     (if TLS_KEY+TLS_CERT set: publishes :443, mounts CERTS_DIR read-only at /certs)

set -euo pipefail

# --- locate repo root (parent of this script) ---
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT"

# --- config (env-overridable) ---
IMAGE="${IMAGE:-js-cdn:1.0}"
NAME="${NAME:-js-cdn}"
PORT="${PORT:-18080}"
INTRO="${INTRO:-docs/INTRO.sample.md}"
PUBLIC_ORIGIN="${PUBLIC_ORIGIN:-}"
RESTART="${RESTART:-unless-stopped}"
DO_UPDATE=1 DO_DEPLOY=1 DO_PRUNE=1

# --- flags ---
for a in "$@"; do
  case "$a" in
    --no-update)  DO_UPDATE=0 ;;
    --no-deploy)  DO_DEPLOY=0 ;;
    --no-prune)   DO_PRUNE=0 ;;
    -h|--help)    awk 'NR>1{ if(/^#/){sub(/^# ?/,"");print} else exit }' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown option: $a (try --help)" >&2; exit 2 ;;
  esac
done

ts()  { date '+%Y-%m-%d %H:%M:%S %Z'; }
log() { printf '\033[36m[rebuild %s]\033[0m %s\n' "$(ts)" "$*"; }
die() { printf '\033[31m[rebuild %s] ERROR:\033[0m %s\n' "$(ts)" "$*" >&2; exit 1; }

command -v docker >/dev/null || die "docker not found on PATH"

# --- 1. re-pin the lockfile from libraries.yaml ---
if [ "$DO_UPDATE" -eq 1 ]; then
  log "re-pinning libraries.lock.json from libraries.yaml (fetch --update)…"
  node scripts/fetch.mjs --update
  log "lockfile re-pinned. Remember to commit libraries.lock.json for reproducible builds."
else
  log "skipping re-pin (--no-update); building from the committed lockfile."
fi

# --- 2. build the image ---
log "building image ${IMAGE} (docker build --load)…"
docker build --load -t "$IMAGE" .
log "image built: $(docker image inspect "$IMAGE" --format '{{.Id}}' | cut -c1-19)"

if [ "$DO_DEPLOY" -eq 0 ]; then
  log "built only (--no-deploy). Not touching the running container."
  exit 0
fi

# --- 3. swap the container ---
if docker container inspect "$NAME" >/dev/null 2>&1; then
  log "stopping + removing existing container '${NAME}'…"
  docker stop "$NAME" >/dev/null 2>&1 || true
  docker rm "$NAME"   >/dev/null 2>&1 || true
fi

run_args=(-d --name "$NAME" --restart "$RESTART")

if [ -n "${TLS_KEY:-}" ] && [ -n "${TLS_CERT:-}" ]; then
  log "TLS enabled — publishing :443 and mounting certs read-only."
  run_args+=(-p "${PORT}:443" -e "TLS_KEY=$TLS_KEY" -e "TLS_CERT=$TLS_CERT")
  [ -n "${TLS_CA:-}" ] && run_args+=(-e "TLS_CA=$TLS_CA")
  [ -n "${CERTS_DIR:-}" ] && run_args+=(-v "${CERTS_DIR}:/certs:ro")
  HEALTH_URL="https://localhost:${PORT}/catalog/index.json"
  CURL_K="-k"
else
  run_args+=(-p "${PORT}:80")
  HEALTH_URL="http://localhost:${PORT}/catalog/index.json"
  CURL_K=""
fi

[ -n "$PUBLIC_ORIGIN" ] && run_args+=(-e "PUBLIC_ORIGIN=$PUBLIC_ORIGIN")

if [ -n "$INTRO" ] && [ -f "$INTRO" ]; then
  INTRO_ABS="$(cd "$(dirname "$INTRO")" && pwd)/$(basename "$INTRO")"
  run_args+=(-v "${INTRO_ABS}:/var/www/INTRO.md:ro")
  log "mounting intro: ${INTRO} -> /var/www/INTRO.md"
elif [ -n "$INTRO" ]; then
  log "intro file '${INTRO}' not found — using the image's built-in INTRO.md."
fi

run_args+=("$IMAGE")
log "starting new container '${NAME}' on host port ${PORT}…"
docker run "${run_args[@]}" >/dev/null
docker ps --filter "name=^/${NAME}$" --format '  {{.Names}}  {{.Status}}  {{.Ports}}'

# --- 4. prune the now-dangling old image ---
if [ "$DO_PRUNE" -eq 1 ]; then
  log "pruning dangling images…"
  docker image prune -f | tail -1 | sed 's/^/  /'
fi

# --- 5. health check ---
log "health check: ${HEALTH_URL}"
sleep 1
if command -v node >/dev/null && curl -fsS $CURL_K "$HEALTH_URL" >/tmp/rebuild-health.json 2>/dev/null; then
  node -e '
    const c=JSON.parse(require("fs").readFileSync("/tmp/rebuild-health.json","utf8"));
    const behind=(c.libraries||[]).filter(l=>l.root&&l.updateAvailable).length;
    console.log(`  OK — ${c.rootCount} roots / ${c.packageCount} packages`
      + (c.security?` · security ${c.security.scanned?"scanned ("+c.security.vulnerablePackages+" vuln)":"not scanned"}`:"")
      + (c.latestCheckedAt?` · latest checked ${c.latestCheckedAt.slice(0,10)} · ${behind} behind`:""));
  ' || log "served, but could not parse catalog"
  rm -f /tmp/rebuild-health.json
else
  die "health check failed — container up? try: docker logs ${NAME}"
fi

log "done. Open ${HEALTH_URL%/catalog/index.json}/"
