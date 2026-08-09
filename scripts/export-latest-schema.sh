#!/usr/bin/env bash
set -euo pipefail

# Rebuild the current database schema in a disposable PostgreSQL database and
# export it as a restorable SQL bootstrap. No application data is read.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
BACKUP_DIR="${PROJECT_DIR}/backups"

usage() {
  cat <<'EOF'
用法：
  ./scripts/export-latest-schema.sh [输出文件]
  npm run db:schema:export -- [输出文件]

默认输出：backups/weibogroup-schema-YYYYMMDD-HHMMSS.sql

脚本会在 Docker Compose 的 postgres 服务中创建一个临时数据库，依次
执行 drizzle-pg 中的全部迁移，再用 pg_dump 导出最终结构。输出文件
包含 Drizzle 的最新迁移标记，可直接恢复到全新的数据库。

可选环境变量：
  WEIBO_CHAT_POSTGRES_CONTAINER  指定 PostgreSQL 容器 ID 或名称
  POSTGRES_USER                  数据库管理员用户（默认 postgres）
EOF
}

if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then
  usage
  exit 0
fi

if [ "$#" -gt 1 ]; then
  usage >&2
  exit 2
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "导出失败：未找到 docker。" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "导出失败：未找到 node，无法读取迁移日志。" >&2
  exit 1
fi

# Refuse to build a baseline from a broken or incomplete migration chain.
node "${PROJECT_DIR}/scripts/check-migrations.mjs" >/dev/null

JOURNAL_DATA="$({
  node -e '
    const fs = require("node:fs");
    const journal = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const entries = journal.entries ?? [];
    const latest = entries.at(-1);
    if (!latest || !Number.isFinite(latest.when)) process.exit(1);
    console.log(latest.when);
    for (const entry of entries) console.log(entry.tag);
  ' "${PROJECT_DIR}/drizzle-pg/meta/_journal.json"
})"
LATEST_MIGRATION_WHEN="${JOURNAL_DATA%%$'\n'*}"
MIGRATION_TAGS="${JOURNAL_DATA#*$'\n'}"

if [ -z "$MIGRATION_TAGS" ]; then
  echo "导出失败：迁移日志为空。" >&2
  exit 1
fi

if [ "${1:-}" != "" ]; then
  OUTPUT_PATH="$1"
else
  mkdir -p "$BACKUP_DIR"
  OUTPUT_PATH="${BACKUP_DIR}/weibogroup-schema-$(date +%Y%m%d-%H%M%S).sql"
fi

OUTPUT_DIR="$(dirname "$OUTPUT_PATH")"
mkdir -p "$OUTPUT_DIR"
if [ -e "$OUTPUT_PATH" ]; then
  echo "导出失败：输出文件已存在：${OUTPUT_PATH}" >&2
  exit 1
fi

CONTAINER="${WEIBO_CHAT_POSTGRES_CONTAINER:-}"
if [ -z "$CONTAINER" ]; then
  CONTAINER="$(docker compose -f "${PROJECT_DIR}/docker-compose.yml" ps -q postgres)"
fi
if [ -z "$CONTAINER" ]; then
  echo "导出失败：postgres 服务未运行。请先执行：" >&2
  echo "  cd ${PROJECT_DIR} && docker compose up -d postgres" >&2
  exit 1
fi

if [ "$(docker inspect --format '{{.State.Running}}' "$CONTAINER" 2>/dev/null || true)" != "true" ]; then
  echo "导出失败：PostgreSQL 容器未运行：${CONTAINER}" >&2
  exit 1
fi

DB_USER="${POSTGRES_USER:-postgres}"
TEMP_DB_NAME="weibogroup_schema_export_$$_$(date +%s)"
TEMP_DB=""
TEMP_OUTPUT="${OUTPUT_PATH}.tmp.$$"

cleanup() {
  if [ -n "${TEMP_DB:-}" ]; then
    docker exec "$CONTAINER" dropdb -U "$DB_USER" --if-exists --force "$TEMP_DB" >/dev/null 2>&1 || true
  fi
  if [ -n "${TEMP_OUTPUT:-}" ]; then
    rm -f "$TEMP_OUTPUT"
  fi
}
trap cleanup EXIT

MIGRATION_COUNT="$(printf '%s\n' "$MIGRATION_TAGS" | wc -l | tr -d ' ')"
echo "正在临时数据库中构建最新结构（${MIGRATION_COUNT} 个迁移）……"
docker exec "$CONTAINER" createdb -U "$DB_USER" "$TEMP_DB_NAME"
TEMP_DB="$TEMP_DB_NAME"

while IFS= read -r TAG; do
  [ -n "$TAG" ] || continue
  docker exec -i "$CONTAINER" psql \
    -X \
    -v ON_ERROR_STOP=1 \
    -U "$DB_USER" \
    -d "$TEMP_DB" \
    < "${PROJECT_DIR}/drizzle-pg/${TAG}.sql" \
    >/dev/null
done <<< "$MIGRATION_TAGS"

# ChatDatabase uses the current schema for Drizzle's journal. Add one marker at
# the newest migration timestamp so a restored database does not replay the
# historical chain; future migrations still have larger monotonic timestamps.
docker exec "$CONTAINER" psql \
  -X \
  -v ON_ERROR_STOP=1 \
  -U "$DB_USER" \
  -d "$TEMP_DB" \
  -c 'CREATE TABLE IF NOT EXISTS public.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint);' \
  >/dev/null

echo "正在导出 SQL……"
docker exec "$CONTAINER" pg_dump \
  -U "$DB_USER" \
  -d "$TEMP_DB" \
  --schema-only \
  --no-owner \
  --no-privileges \
  > "$TEMP_OUTPUT"

if [ ! -s "$TEMP_OUTPUT" ] || ! grep -Eq '^CREATE TABLE (public\.)?accounts ' "$TEMP_OUTPUT"; then
  echo "导出失败：pg_dump 没有生成预期的 accounts 表。" >&2
  exit 1
fi

# Make the bootstrap fail closed even when the operator omits psql's
# ON_ERROR_STOP command-line variable. Without this, an unavailable extension
# could be skipped while the final migration marker is still inserted.
sed -i '1s/^/\\set ON_ERROR_STOP on\n/' "$TEMP_OUTPUT"

{
  printf '\n-- Mark the schema as current for the application Drizzle migrator.\n'
  printf "INSERT INTO public.__drizzle_migrations (hash, created_at) VALUES ('schema-export-baseline', %s);\n" "$LATEST_MIGRATION_WHEN"
} >> "$TEMP_OUTPUT"

docker exec "$CONTAINER" dropdb -U "$DB_USER" --if-exists --force "$TEMP_DB" >/dev/null
TEMP_DB=""
mv "$TEMP_OUTPUT" "$OUTPUT_PATH"
TEMP_OUTPUT=""
trap - EXIT

SIZE="$(du -h "$OUTPUT_PATH" | cut -f1)"
echo "导出完成：${OUTPUT_PATH}（${SIZE}）"
echo "恢复到空数据库："
echo "  docker exec -i <postgres容器> psql -X -v ON_ERROR_STOP=1 -U ${DB_USER} -d weibogroup < ${OUTPUT_PATH}"
