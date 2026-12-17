#!/usr/bin/env bash
# DB に、まだ入れていないマイグレーション（taskdb/migrations/*.sql）を番号の順に入れる。何度動かしてもよい。
# 入れたものは schema_migrations 表に記録する。
#
#   scripts/db-migrate.sh                 手元の docker compose の DB に入れる（npm run local:up からも呼ぶ）
#   scripts/db-migrate.sh --baseline 006  記録を始める前の DB で、006 までは入れてあると記録してから続きを入れる
#
# docker compose の DB を新しく作るときは、Postgres の起動のときにこのスクリプトが自動で動く（000_migrate.sh）。
# 別の Postgres に入れるときは PSQL に psql のコマンドを書く（例: PSQL="psql -d agentflow"）。
set -euo pipefail

baseline=""
if [ "${1:-}" = "--baseline" ]; then
  baseline="${2:?--baseline の後に番号（例: 006）を書く}"
  [[ "$baseline" =~ ^[0-9]{3}$ ]] || { echo "!! --baseline は3桁の番号（例: 006）" >&2; exit 1; }
fi

if [ -d /agentflow-migrations ] && [ -n "${POSTGRES_USER:-}" ]; then
  # docker の Postgres の初回起動（docker-entrypoint-initdb.d）の中
  dir=/agentflow-migrations
  psql_cmd=(psql -v ON_ERROR_STOP=1 -q --username "$POSTGRES_USER" --dbname "${POSTGRES_DB:-agentflow}")
else
  cd "$(dirname "$0")/.."
  dir=taskdb/migrations
  if [ -n "${PSQL:-}" ]; then
    read -r -a psql_cmd <<<"$PSQL"
    psql_cmd+=(-v ON_ERROR_STOP=1 -q)
  else
    psql_cmd=(docker compose exec -T db psql -v ON_ERROR_STOP=1 -q -U postgres -d agentflow)
  fi
fi

q() { "${psql_cmd[@]}" -At -c "$1"; }

existed=$(q "select to_regclass('public.schema_migrations') is not null")
[ "$existed" = "t" ] || q "create table schema_migrations (name text primary key, applied_at timestamptz not null default now())" >/dev/null
if [ "$existed" != "t" ] && [ -z "$baseline" ] && [ "$(q "select to_regclass('public.tasks') is not null")" = "t" ]; then
  echo "!! この DB にはもう表があるが、どこまで入れたかの記録がない。" >&2
  echo "!! 入れてあるいちばん新しい番号を --baseline に書く（例: scripts/db-migrate.sh --baseline 006）" >&2
  q "drop table schema_migrations" >/dev/null
  exit 1
fi

for f in "$dir"/[0-9][0-9][0-9]_*.sql; do
  name=$(basename "$f")
  [ "$(q "select count(*) from schema_migrations where name = '$name'")" = "0" ] || continue
  if [ -n "$baseline" ] && [[ "${name:0:3}" < "$baseline" || "${name:0:3}" == "$baseline" ]]; then
    q "insert into schema_migrations (name) values ('$name')" >/dev/null
    echo "入れてあるとして記録: $name"
    continue
  fi
  # 1つのファイルを1つのトランザクションで入れる。途中で失敗したら何も入らない
  { echo "begin;"; cat "$f"; echo "insert into schema_migrations (name) values ('$name');"; echo "commit;"; } | "${psql_cmd[@]}"
  echo "入れた: $name"
done
