#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker is required to run PostgreSQL and Redis." >&2
  exit 1
fi

export COMPOSE_PROJECT_NAME=weibogroup
docker compose -f compose.yml up -d postgres redis

for _ in $(seq 1 60); do
  if docker compose -f compose.yml exec -T postgres pg_isready -U postgres -d weibogroup >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

mkdir -p logs run profiles captures

export WEIBO_CHAT_CONFIG="$PWD/config.yaml"
export AI_ANALYSIS_SOCKET="$PWD/run/analysis/service.sock"
export WEIBO_PROFILES_DIR="$PWD/profiles"
export WEIBO_SKIP_MIGRATIONS=1
export SERVICE_NAME=all-in-one
export LOG_DIR="$PWD/logs"
export PATH="$PWD/bin:$PATH"

./bin/weibogroup-migrate -config config.yaml

services=(analysis-worker matcher telegram-worker collector viewer)
for service in "${services[@]}"; do
  args=()
  if [[ "$service" == "viewer" ]]; then
    args=(-public public -docs assets/viewer-docs)
  fi
  nohup "./bin/weibogroup-$service" "${args[@]}" >"logs/$service.log" 2>&1 &
  echo $! >"run/$service.pid"
done
