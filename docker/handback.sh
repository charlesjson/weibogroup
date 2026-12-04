#!/bin/sh
# Run the reviewed static Viewer as the host-side Compose coordinator. It also
# provides the local status client used inside the running native container.
# The original native Viewer must run this binary with
# -handoff-dir /tmp/weibogroup-viewer-handoff; unsupported writers fail preflight.
set -eu
: "${COMPOSE_FILE:?set COMPOSE_FILE=docker-compose.yml:docker/compose.viewer-handback.yaml}"
: "${COMPOSE_PROJECT_NAME:?set COMPOSE_PROJECT_NAME}"
: "${WG_HANDBACK_BINARY:?set WG_HANDBACK_BINARY to the reviewed static Viewer binary}"
[ -x "$WG_HANDBACK_BINARY" ] || { echo "guard binary not executable" >&2; exit 2; }
: "${WG_ROLLBACK_VIEWER_IMAGE:?set WG_ROLLBACK_VIEWER_IMAGE to the released Viewer image}"
exec "$WG_HANDBACK_BINARY" -handoff
