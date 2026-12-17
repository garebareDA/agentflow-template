#!/usr/bin/env bash
# マイグレーションを流し、エージェントと人の権限の分離を確かめる。
# 使い方: PGHOST、PGPORT、PGUSER（管理者）を設定して scripts/test-db.sh
set -euo pipefail
cd "$(dirname "$0")/.."
DB="${TEST_DB:-agentflow_test}"
psql -q -d postgres -c "drop database if exists $DB" -c "create database $DB"
for f in taskdb/migrations/*.sql; do
  if [ "${NO_PGVECTOR:-}" = "1" ]; then
    # pgvector のない Postgres で試すときだけ、vector の行を外す
    sed -e '/create extension if not exists vector/d' -e 's/  embedding   vector(1536),/  embedding   real[],/' -e 's/alter column embedding type vector;/alter column embedding type real[];/' "$f" | psql -q -v ON_ERROR_STOP=1 -d "$DB"
  else
    psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$f"
  fi
done
POSTGRES_DB="$DB" POSTGRES_USER="$PGUSER" AGENT_DB_PASSWORD=agent-test HUMAN_DB_PASSWORD=human-test scripts/db-init.sh
PGPASSWORD=agent-test psql -q -U af_agent -d "$DB" -f test/db_agent.sql
PGPASSWORD=human-test psql -q -U af_human -d "$DB" -f test/db_human.sql

# DB を使う node の試験（watcher の流れ）
npm run build --silent
TEST_AGENT_DATABASE_URL="postgres://af_agent:agent-test@/$DB?host=${PGHOST:-localhost}&port=${PGPORT:-5432}" \
TEST_HUMAN_DATABASE_URL="postgres://af_human:human-test@/$DB?host=${PGHOST:-localhost}&port=${PGPORT:-5432}" \
  node --test --test-concurrency=1 dist/test/*.int.test.js
