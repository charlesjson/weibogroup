#!/usr/bin/env bash
set -euo pipefail

# ============================================================
# 导出 weibogroup PostgreSQL 数据库
# 用法:
#   ./scripts/dump-db.sh              # 导出到 ./backups/ 目录
#   ./scripts/dump-db.sh my.dump      # 导出到指定文件
# ============================================================

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
BACKUP_DIR="${PROJECT_DIR}/backups"

# ---- 查找 postgres 容器 ----
CONTAINER=$(docker ps -q --filter "name=postgres" | head -1)

if [ -z "$CONTAINER" ]; then
  echo "❌ 没有找到运行中的 postgres 容器，请先启动服务："
  echo "   cd ${PROJECT_DIR} && docker compose up -d postgres"
  exit 1
fi

CONTAINER_NAME=$(docker inspect --format '{{.Name}}' "$CONTAINER" | sed 's|^/||')
echo "📦 容器: ${CONTAINER_NAME}"

# ---- 确定输出路径 ----
if [ "${1:-}" != "" ]; then
  OUT_HOST="$1"
else
  mkdir -p "${BACKUP_DIR}"
  TIMESTAMP=$(date +%Y%m%d-%H%M%S)
  OUT_HOST="${BACKUP_DIR}/weibogroup-${TIMESTAMP}.dump"
fi

OUT_BASENAME=$(basename "$OUT_HOST")
OUT_CONTAINER="/tmp/${OUT_BASENAME}"

# ---- 执行 pg_dump ----
echo "⏳ 正在导出 ..."
docker exec "$CONTAINER" pg_dump \
  -U postgres \
  -d weibogroup \
  -Fc \
  --no-owner \
  --no-acl \
  -f "$OUT_CONTAINER"

# ---- 拷贝到宿主机 ----
docker cp "${CONTAINER}:${OUT_CONTAINER}" "$OUT_HOST"
docker exec "$CONTAINER" rm "$OUT_CONTAINER"

# ---- 结果 ----
SIZE=$(du -h "$OUT_HOST" | cut -f1)
echo ""
echo "✅ 导出完成"
echo "   文件: ${OUT_HOST}"
echo "   大小: ${SIZE}"

# ---- 恢复提示 ----
echo ""
echo "💡 在新服务器上恢复："
echo "   docker cp $(basename "$OUT_HOST") \$(docker ps -qf name=postgres):/tmp/$(basename "$OUT_HOST")"
echo "   docker exec \$(docker ps -qf name=postgres) pg_restore -U postgres -d weibogroup --clean --if-exists /tmp/$(basename "$OUT_HOST")"
