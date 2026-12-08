#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 ]]; then
  printf 'Usage: %s IMAGE [set STANDALONE_ARCH=amd64 or arm64]\n' "$0" >&2
  exit 2
fi
image=$1
arch=${STANDALONE_ARCH:-$(go env GOARCH)}
case "$arch" in
  amd64|arm64) ;;
  *) printf 'Unsupported Linux architecture: %s\n' "$arch" >&2; exit 2 ;;
esac
if [[ "$arch" == "$(go env GOHOSTARCH)" && "$(go env GOHOSTOS)" == linux ]]; then
  compiler=${STANDALONE_CC:-cc}
elif [[ "$arch" == arm64 ]]; then
  compiler=${STANDALONE_CC:-aarch64-linux-gnu-gcc}
else
  compiler=${STANDALONE_CC:-x86_64-linux-gnu-gcc}
fi
command -v "$compiler" >/dev/null

cd "$(dirname "$0")/.."
repo=$(pwd)
workspace=$(mktemp -d)
trap 'rm -rf -- "$workspace"' EXIT
source_dir="$workspace/source"
context="$workspace/image"
mkdir -p "$source_dir" "$context/bin"

# Build in a temporary workspace so asset generation leaves the local app alone.
cp -R analysisworker cmd drizzle-pg frontend internal matcher rpc scripts src telegramworker "$source_dir"
cp go.mod go.sum package.json package-lock.json package.yml tsconfig.json vite.config.ts "$source_dir"
ln -s "$repo/node_modules" "$source_dir/node_modules"
(
  cd "$source_dir"
  npm run build
  node --import tsx scripts/build-viewer-docs.cjs "$context/viewer-docs"
  CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -buildvcs=false -ldflags="-s -w" -o "$context/bin/" \
    ./cmd/weibogroup-viewer ./cmd/weibogroup-collector ./cmd/weibogroup-migrate ./telegramworker ./analysisworker
  # The matcher uses QuickJS through cgo. Link it on the host for the target architecture.
  CGO_ENABLED=1 CC="$compiler" GOOS=linux GOARCH="$arch" go build -trimpath -buildvcs=false \
    -tags netgo,osusergo -ldflags='-s -w -linkmode external -extldflags "-static"' -o "$context/bin/matcher" ./matcher
  mv public "$context/public"
)

# Keep Docker's build context limited to runtime artifacts.
cp docker/standalone-go.Dockerfile "$context/Dockerfile"
cp docker/standalone.yaml "$context/config.yaml"
cp docker/standalone/compose.yml "$context/compose.yaml"
docker buildx build --platform "linux/$arch" --load --tag "$image" "$context"
