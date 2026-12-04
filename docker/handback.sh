#!/bin/sh
# Safe in-place handback of the published Viewer entry to the guarded binary.
#
# The public entry is blocked first, the accepted writes of the current Viewer
# are drained, the guard and its private released writer come up, and nginx is
# only recreated after the guard answered a functional probe on the published
# Viewer port. Service counts as restored only after the same probe passes
# through the actual HTTPS entry; a readiness 200 alone proves nothing. Every
# failure path leaves nginx stopped, so the public entry refuses connections
# instead of ever routing to the unguarded private Viewer.
#
# Usage, from the deployment checkout:
#   WG_HANDBACK_BINARY=/path/to/weibogroup-viewer-static \
#   WG_ROLLBACK_VIEWER_IMAGE=weibogroup-viewer:<released tag> \
#   COMPOSE_FILE=docker-compose.yml:docker/compose.viewer-handback.yaml \
#   COMPOSE_PROJECT_NAME=<project> sh docker/handback.sh
set -eu

: "${COMPOSE_FILE:?set COMPOSE_FILE=docker-compose.yml:docker/compose.viewer-handback.yaml}"
: "${COMPOSE_PROJECT_NAME:?set COMPOSE_PROJECT_NAME}"
: "${WG_HANDBACK_BINARY:?set WG_HANDBACK_BINARY to the reviewed static Viewer binary}"
[ -x "$WG_HANDBACK_BINARY" ] || { echo "guard binary not executable: $WG_HANDBACK_BINARY" >&2; exit 2; }
: "${WG_ROLLBACK_VIEWER_IMAGE:?set WG_ROLLBACK_VIEWER_IMAGE to the released Viewer image}"
docker image inspect "$WG_ROLLBACK_VIEWER_IMAGE" >/dev/null

compose() { docker compose "$@"; }

# An unauthenticated conditional-delete target must meet the purge guard on
# both entries. The raw released Viewer answers 401 instead, and anything
# else (404, 502, a plain body) fails the probe.
guard_probe() {
  url=$1
  if command -v curl >/dev/null 2>&1; then
    body=$(curl -sS --max-time 10 -k -X DELETE "$url" || true)
  else
    body=$(node -e '
      const u = new URL(process.argv[1]);
      const lib = u.protocol === "https:" ? require("https") : require("http");
      const req = lib.request(u, { method: "DELETE", rejectUnauthorized: false }, (res) => {
        let b = ""; res.on("data", (s) => (b += s)); res.on("end", () => process.stdout.write(b));
      });
      req.on("error", () => process.exit(1)); req.end();
    ' "$url" || true)
  fi
  case $body in
    *ACCOUNT_PURGE_UNAVAILABLE*) return 0 ;;
  esac
  echo "entry did not answer through the purge guard: $url" >&2
  return 1
}

compose config --quiet

# Shared stores first so the precheck can read the purge receipts.
compose up -d --pull never --no-build --wait postgres redis

# Outstanding receipts must be settled by the native Go writer beforehand.
unsettled=$(compose exec -T postgres psql -U postgres -d weibogroup -Atc \
  'select count(*) from viewer_account_purges where not settled')
[ "$unsettled" = "0" ] || {
  echo "$unsettled purge receipt(s) unsettled; settle them with the native Go writer first" >&2
  exit 2
}

# 1) Block new public requests before touching any backend.
compose stop --timeout 10 nginx

# 2) Drain the accepted writes of the running Viewer; --timeout=-1 waits for it.
cid=$(compose ps -q viewer)
if [ -n "$cid" ] && [ "$(docker inspect -f '{{.State.Running}}' "$cid")" = "true" ]; then
  docker stop --timeout=-1 "$cid" >/dev/null
  echo "drained viewer $cid exit=$(docker inspect -f '{{.State.ExitCode}}' "$cid")"
fi

# 3) The guard and its private writer.
compose up -d --pull never --no-build --wait viewer viewer-rollback

# 4) The published Viewer port must already answer through the guard.
viewer_addr=$(compose port viewer 8787)
[ -n "$viewer_addr" ] || { echo "viewer does not publish 8787; nginx stays stopped" >&2; exit 3; }
guard_probe "http://$viewer_addr/api/admin/accounts/handback-probe" || exit 3

# 5) Recreate nginx so it attaches to the dedicated network and resolves only
#    the guard; a plain start of the old container would keep stale state.
compose up -d --pull never --no-build --force-recreate --wait nginx

# 6) The public HTTPS entry must route through the guard to count as restored.
nginx_addr=$(compose port nginx 8443)
[ -n "$nginx_addr" ] || { echo "nginx does not publish 8443; stopping it" >&2; compose stop --timeout 10 nginx; exit 4; }
guard_probe "https://$nginx_addr/api/admin/accounts/handback-probe" || {
  compose stop --timeout 10 nginx
  exit 4
}

echo "handback complete: public entry serves through the guarded Viewer"
