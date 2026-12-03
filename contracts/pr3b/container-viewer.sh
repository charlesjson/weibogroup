#!/bin/bash
# Optional Linux/Docker launcher for drain.test.ts. The test client and PG
# use dedicated host-loopback ports. Go is the container's PID 1.
set -eu
export PATH=/usr/local/bin:/usr/bin:/bin
repo=$(cd "$(dirname "$0")/../.." && pwd)
args=("$@")
while [ "$#" -gt 0 ]; do
  case "$1" in
    -config) config=$2 ;;
    -public) public=$2 ;;
    -docs) docs=$2 ;;
  esac
  shift 2
done
root=$(dirname "$config")
cid=$(docker run --detach --pull never --network host --read-only \
  --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges \
  --mount "type=bind,src=$root,dst=$root" \
  --mount "type=bind,src=$public,dst=$public,readonly" \
  --mount "type=bind,src=$docs,dst=$docs,readonly" \
  --mount "type=bind,src=$repo/dist/bin/weibogroup-viewer-static,dst=/viewer,readonly" \
  -e PG_POOL_MAX=1 -e WEIBOGROUP_EDITION=standalone -e PATH=/nonexistent \
  --entrypoint /viewer redis:7.4-alpine "${args[@]}")
trap 'docker rm --force "$cid" >/dev/null' EXIT
trap 'docker stop --timeout=-1 "$cid" >/dev/null' TERM
docker logs --follow "$cid" >&2 &
wait "$!" || true
exit "$(docker wait "$cid")"
