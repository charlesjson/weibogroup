#!/usr/bin/env bash
set -euo pipefail

# ── Prerequisites ────────────────────────────────────────────────────────────
# Fail fast with actionable install hints instead of cryptic errors. Nothing is
# installed automatically: package managers differ per distro and need root.

fail() {
  printf '构建失败：%s\n' "$1" >&2
  exit 1
}

if ! command -v node >/dev/null 2>&1; then
  fail "未找到 node。请先安装 Node.js ≥ 20，例如 Debian/Ubuntu: sudo apt install nodejs npm"
fi
node_major="$(node -v 2>/dev/null | sed 's/^v\([0-9]*\).*/\1/')"
if [ -n "$node_major" ] && [ "$node_major" -lt 20 ]; then
  fail "Node.js 版本过低（当前 $(node -v)，需要 ≥ 20）。请升级 Node.js"
fi
if ! command -v npm >/dev/null 2>&1; then
  fail "未找到 npm。请安装 npm，例如 Debian/Ubuntu: sudo apt install npm"
fi
if ! command -v docker >/dev/null 2>&1; then
  fail "未找到 docker。请先安装 Docker Engine，参见 https://docs.docker.com/engine/install/"
fi
if ! docker compose version >/dev/null 2>&1; then
  fail "未找到 Docker Compose v2 插件（docker compose）。请启用 compose 插件，或升级到新版 Docker Engine"
fi

# Install host-side dependencies once (node_modules is not committed).
if [ ! -d node_modules ]; then
  npm ci
fi

# Host-side sanity build (frontend + server bundle). The Docker images compile
# their own copies from source, so this is only a fast local check.
npm run build:all

# Recompile every service image from the latest source while reusing valid
# Docker layers; changed source still invalidates the corresponding layers.
docker compose build

# Recreate containers that run changed images (postgres/redis/nginx are
# untouched when their config and image have not changed).
docker compose up -d
docker compose restart nginx
