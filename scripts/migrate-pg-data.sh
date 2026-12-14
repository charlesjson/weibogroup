#!/usr/bin/env bash
set -euo pipefail

# Migrate data from an existing weibogroup PostgreSQL database into a brand-new
# PostgreSQL database initialized with docker/weibogroup-init-0090.sql.
#
# Modes:
#   --full                 Copy all application data (excluding __drizzle_migrations)
#   --sample-messages N    Copy config/accounts/groups/users plus the newest N messages
#                          and related message_assets
#   --sanitize             Scrub credentials/sessions (for isolated staging/test clones)

SOURCE_CONTAINER=""
SOURCE_DSN=""
TARGET_CONTAINER=""
TARGET_DSN=""
POSTGRES_DB="${POSTGRES_DB:-weibogroup}"
POSTGRES_USER="${POSTGRES_USER:-postgres}"
SOURCE_DB=""
TARGET_DB=""
SOURCE_USER=""
TARGET_USER=""
MODE=""
SAMPLE_MESSAGES=0
SANITIZE=0

usage() {
  cat <<'EOF'
Usage:
  scripts/migrate-pg-data.sh [--source-container NAME | --source-dsn DSN]
                             [--target-container NAME | --target-dsn DSN]
                             [--db DB] [--user USER]
                             [--source-db DB] [--target-db DB]
                             [--source-user USER] [--target-user USER]
                             (--full | --sample-messages N) [--sanitize]

Examples:
  # Full production-to-fresh-host migration:
  scripts/migrate-pg-data.sh \
    --source-container weibogroup-postgres-1 \
    --target-dsn "postgres://postgres:postgres@127.0.0.1:5432/weibogroup?sslmode=disable" \
    --full

  # Sanitized staging/test clone keeping newest 2000 messages:
  scripts/migrate-pg-data.sh \
    --source-container weibogroup-postgres-1 \
    --target-container wg-3d-fresh-pg \
    --sample-messages 2000 --sanitize
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --source-container) SOURCE_CONTAINER="${2:?}"; shift 2 ;;
    --source-dsn) SOURCE_DSN="${2:?}"; shift 2 ;;
    --target-container) TARGET_CONTAINER="${2:?}"; shift 2 ;;
    --target-dsn) TARGET_DSN="${2:?}"; shift 2 ;;
    --db) POSTGRES_DB="${2:?}"; shift 2 ;;
    --user) POSTGRES_USER="${2:?}"; shift 2 ;;
    --source-db) SOURCE_DB="${2:?}"; shift 2 ;;
    --target-db) TARGET_DB="${2:?}"; shift 2 ;;
    --source-user) SOURCE_USER="${2:?}"; shift 2 ;;
    --target-user) TARGET_USER="${2:?}"; shift 2 ;;
    --full) MODE="full"; shift ;;
    --sample-messages) MODE="sample"; SAMPLE_MESSAGES="${2:?}"; shift 2 ;;
    --sanitize) SANITIZE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

SOURCE_DB="${SOURCE_DB:-$POSTGRES_DB}"
TARGET_DB="${TARGET_DB:-$POSTGRES_DB}"
SOURCE_USER="${SOURCE_USER:-$POSTGRES_USER}"
TARGET_USER="${TARGET_USER:-$POSTGRES_USER}"

if [[ -z "$MODE" ]]; then
  echo "Error: specify either --full or --sample-messages N" >&2
  exit 2
fi
if [[ -z "$SOURCE_CONTAINER" && -z "$SOURCE_DSN" ]] || [[ -n "$SOURCE_CONTAINER" && -n "$SOURCE_DSN" ]]; then
  echo "Error: specify exactly one of --source-container or --source-dsn" >&2
  exit 2
fi
if [[ -z "$TARGET_CONTAINER" && -z "$TARGET_DSN" ]] || [[ -n "$TARGET_CONTAINER" && -n "$TARGET_DSN" ]]; then
  echo "Error: specify exactly one of --target-container or --target-dsn" >&2
  exit 2
fi

run_source_psql() {
  if [[ -n "$SOURCE_CONTAINER" ]]; then
    docker exec -i "$SOURCE_CONTAINER" psql -U "$SOURCE_USER" -d "$SOURCE_DB" -v ON_ERROR_STOP=1 "$@"
  else
    psql "$SOURCE_DSN" -v ON_ERROR_STOP=1 "$@"
  fi
}

run_source_pg_dump() {
  if [[ -n "$SOURCE_CONTAINER" ]]; then
    docker exec "$SOURCE_CONTAINER" pg_dump -U "$SOURCE_USER" -d "$SOURCE_DB" "$@"
  else
    pg_dump "$SOURCE_DSN" "$@"
  fi
}

run_target_psql() {
  if [[ -n "$TARGET_CONTAINER" ]]; then
    docker exec -i "$TARGET_CONTAINER" psql -U "$TARGET_USER" -d "$TARGET_DB" -v ON_ERROR_STOP=1 "$@"
  else
    psql "$TARGET_DSN" -v ON_ERROR_STOP=1 "$@"
  fi
}

compute_common_tables() {
  local extra_excludes="$1"
  local src_file tgt_file
  src_file="$(mktemp)"
  tgt_file="$(mktemp)"
  run_source_psql -At -c "SELECT tablename FROM pg_tables WHERE schemaname='public';" | LC_ALL=C sort -u >"$src_file"
  run_target_psql -At -c "SELECT tablename FROM pg_tables WHERE schemaname='public';" | LC_ALL=C sort -u >"$tgt_file"
  while IFS= read -r tbl; do
    [[ -z "$tbl" ]] && continue
    [[ "$tbl" == "__drizzle_migrations" ]] && continue
    if [[ -n "$extra_excludes" ]] && grep -Fxq "$tbl" <<<"$extra_excludes"; then
      continue
    fi
    echo "$tbl"
  done < <(LC_ALL=C comm -12 "$src_file" "$tgt_file")
  rm -f "$src_file" "$tgt_file"
}

compute_common_columns() {
  local tbl="$1"
  local src_cols tgt_cols
  src_cols="$(run_source_psql -At -c "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='${tbl}';" | LC_ALL=C sort -u)"
  tgt_cols="$(run_target_psql -At -c "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='${tbl}';" | LC_ALL=C sort -u)"
  LC_ALL=C comm -12 <(printf '%s\n' "$src_cols") <(printf '%s\n' "$tgt_cols") | paste -sd, -
}

reset_target_sequences() {
  run_target_psql -At -c "
    SELECT format(
      'SELECT setval(%L, COALESCE(MAX(%I), 1), MAX(%I) IS NOT NULL) FROM %I.%I;',
      pg_get_serial_sequence(quote_ident(table_schema) || '.' || quote_ident(table_name), column_name),
      column_name, column_name, table_schema, table_name
    )
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND pg_get_serial_sequence(quote_ident(table_schema) || '.' || quote_ident(table_name), column_name) IS NOT NULL
    ORDER BY table_name, ordinal_position;
  " | run_target_psql >/dev/null
}

sanitize_target() {
  run_target_psql >/dev/null <<'SQL'
BEGIN;
UPDATE accounts SET cookies_json = NULL;
TRUNCATE user_sessions, api_tokens, api_token_audit_logs, account_onboarding_sessions, account_leases;
UPDATE telegram_bots SET bot_token = CASE WHEN bot_token <> '' THEN 'redacted-token' ELSE '' END, proxy_password = '';
UPDATE discord_configs SET bot_token = CASE WHEN bot_token <> '' THEN 'redacted-token' ELSE '' END, proxy_password = '';
UPDATE llm_settings SET profiles_json = '{}'::jsonb WHERE profiles_json <> '{}'::jsonb;
UPDATE llm_saved_profiles SET api_key = '';
COMMIT;
SQL
}

# Verify target schema already has core tables from weibogroup-init-0090.sql.
HAS_SCHEMA="$(run_target_psql -At -c "SELECT (to_regclass('public.messages') IS NOT NULL AND to_regclass('public.accounts') IS NOT NULL)::int;")"
if [[ "$HAS_SCHEMA" != "1" ]]; then
  echo "Error: target database is not initialized with the 0090 schema" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

if [[ "$MODE" == "full" ]]; then
  EXCLUDES=""
  mapfile -t TABLES < <(compute_common_tables "$EXCLUDES")
  if [[ "${#TABLES[@]}" -eq 0 ]]; then
    echo "Error: no common public tables found between source and target" >&2
    exit 1
  fi
  DUMP_ARGS=(--data-only --disable-triggers --no-owner --no-privileges)
  for tbl in "${TABLES[@]}"; do
    DUMP_ARGS+=("-t" "public.${tbl}")
  done
  echo "[migrate-pg-data] Streaming full data dump (${#TABLES[@]} common tables) into fresh target database..."
  run_source_pg_dump "${DUMP_ARGS[@]}" \
    | grep -vE '^\\(restrict|unrestrict)\b' \
    | run_target_psql >/dev/null
else
  if ! [[ "$SAMPLE_MESSAGES" =~ ^[0-9]+$ ]] || [[ "$SAMPLE_MESSAGES" -le 0 ]]; then
    echo "Error: --sample-messages requires a positive integer" >&2
    exit 2
  fi
  EXCLUDES=$'messages\nmessage_assets\nmessage_embeddings\nmessage_recalls\nalert_events\nrule_hits\npush_jobs\nproxy_cache\nhistory_jobs\ncrawl_commands\ncrawl_sessions\nwebim_inbox\nquote_repair_jobs\nunlinked_quote_refs\nrecall_event_repairs'
  mapfile -t TABLES < <(compute_common_tables "$EXCLUDES")
  if [[ "${#TABLES[@]}" -eq 0 ]]; then
    echo "Error: no common public tables found between source and target" >&2
    exit 1
  fi
  DUMP_ARGS=(--data-only --disable-triggers --no-owner --no-privileges)
  for tbl in "${TABLES[@]}"; do
    DUMP_ARGS+=("-t" "public.${tbl}")
  done
  echo "[migrate-pg-data] Copying ${#TABLES[@]} config/metadata tables + newest ${SAMPLE_MESSAGES} messages..."
  run_source_pg_dump "${DUMP_ARGS[@]}" \
    | grep -vE '^\\(restrict|unrestrict)\b' \
    | run_target_psql >/dev/null

  MSG_COLS="$(compute_common_columns messages)"
  ASSET_COLS="$(compute_common_columns message_assets)"
  MSG_SELECT_COLS="m.$(echo "$MSG_COLS" | sed 's/,/, m./g')"
  ASSET_SELECT_COLS="ma.$(echo "$ASSET_COLS" | sed 's/,/, ma./g')"

  run_source_psql -c "\copy (
    SELECT ${MSG_SELECT_COLS}
    FROM messages m
    ORDER BY COALESCE(m.message_time, 0) DESC, m.inserted_at DESC, m.message_id DESC
    LIMIT ${SAMPLE_MESSAGES}
  ) TO STDOUT WITH (FORMAT csv, HEADER true)" > "${TMP_DIR}/messages.csv"

  run_source_psql -c "\copy (
    WITH sample AS (
      SELECT account_id, group_id, message_id
      FROM messages
      ORDER BY COALESCE(message_time, 0) DESC, inserted_at DESC, message_id DESC
      LIMIT ${SAMPLE_MESSAGES}
    )
    SELECT ${ASSET_SELECT_COLS}
    FROM message_assets ma
    JOIN sample s USING (account_id, group_id, message_id)
  ) TO STDOUT WITH (FORMAT csv, HEADER true)" > "${TMP_DIR}/message_assets.csv"

  run_target_psql -c "ALTER TABLE messages DISABLE TRIGGER ALL;" >/dev/null
  run_target_psql -c "\copy messages (${MSG_COLS}) FROM STDIN WITH (FORMAT csv, HEADER true)" < "${TMP_DIR}/messages.csv" >/dev/null
  run_target_psql -c "ALTER TABLE messages ENABLE TRIGGER ALL;" >/dev/null

  run_target_psql -c "ALTER TABLE message_assets DISABLE TRIGGER ALL;" >/dev/null
  run_target_psql -c "\copy message_assets (${ASSET_COLS}) FROM STDIN WITH (FORMAT csv, HEADER true)" < "${TMP_DIR}/message_assets.csv" >/dev/null
  run_target_psql -c "ALTER TABLE message_assets ENABLE TRIGGER ALL;" >/dev/null
fi

if [[ "$SANITIZE" == "1" ]]; then
  echo "[migrate-pg-data] Sanitizing credentials/tokens/sessions in target database..."
  sanitize_target
fi

echo "[migrate-pg-data] Resetting PostgreSQL sequences..."
reset_target_sequences
echo "[migrate-pg-data] Migration complete."
