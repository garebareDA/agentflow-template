#!/usr/bin/env bash
# エージェント用と人用のログインユーザーを作る（27）。
# docker compose の Postgres では、マイグレーションの後に自動で動く。
# パスワードは .env から渡し、Git には入れない。
set -euo pipefail
: "${AGENT_DB_PASSWORD:?AGENT_DB_PASSWORD が要る}"
: "${HUMAN_DB_PASSWORD:?HUMAN_DB_PASSWORD が要る}"

psql -v ON_ERROR_STOP=1 \
  -v agent_pw="$AGENT_DB_PASSWORD" -v human_pw="$HUMAN_DB_PASSWORD" \
  --username "${POSTGRES_USER:-postgres}" --dbname "${POSTGRES_DB:-agentflow}" <<'SQL'
select format('create user af_agent password %L in role agentflow_agent', :'agent_pw')
 where not exists (select 1 from pg_roles where rolname = 'af_agent') \gexec
select format('create user af_human password %L in role agentflow_human', :'human_pw')
 where not exists (select 1 from pg_roles where rolname = 'af_human') \gexec
SQL
