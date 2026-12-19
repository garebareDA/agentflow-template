#!/usr/bin/env bash
# 手元で動かす準備をまとめてする。何度動かしてもよい。
#   1. .env と必要な値を確かめる
#   2. DB（Postgres）と出口（squid、エージェント用と CI の依存パッケージ用）を docker compose で起こし、まだ入れていないマイグレーションを入れる
#   3. エージェントのコンテナの image を作る（まだなければ）
#   4. watcher と CLI を作る（npm ci と build）
# 終わったら、README の「手元で動かす」の続き（リポジトリを足す、タスクを作る、watcher を起こす）をする。
set -euo pipefail
cd "$(dirname "$0")/.."

say() { printf '\n== %s\n' "$*"; }
fail() { printf '\n!! %s\n' "$*" >&2; exit 1; }

say "道具を確かめる"
command -v docker >/dev/null || fail "docker がない。Docker Desktop などを入れる"
docker compose version >/dev/null 2>&1 || fail "docker compose が使えない"
command -v node >/dev/null || fail "node がない（22 以上）"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || fail "node は 22 以上にする"
command -v git >/dev/null || fail "git がない"

say ".env を確かめる"
[ -f .env ] || fail ".env がない。scripts/local-env.sh で作り、Claude の認証を書く"
set -a
# shellcheck disable=SC1091
. ./.env
set +a
for v in POSTGRES_PASSWORD AGENT_DB_PASSWORD HUMAN_DB_PASSWORD AGENT_DATABASE_URL HUMAN_DATABASE_URL; do
  [ -n "${!v:-}" ] || fail ".env に $v を書く"
done
for v in POSTGRES_PASSWORD AGENT_DB_PASSWORD HUMAN_DB_PASSWORD; do
  [ "${!v}" != "change-me" ] || fail ".env の $v が change-me のまま（scripts/local-env.sh で埋まる）"
done
[ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}${ANTHROPIC_API_KEY:-}" ] \
  || fail ".env に CLAUDE_CODE_OAUTH_TOKEN（claude setup-token で作る）か ANTHROPIC_API_KEY を書く"

say "DB と出口を起こす"
docker compose up -d db egress packages
for _ in $(seq 1 60); do
  if docker compose exec -T db pg_isready -U postgres -d agentflow >/dev/null 2>&1; then break; fi
  sleep 2
done
docker compose exec -T db pg_isready -U postgres -d agentflow >/dev/null || fail "DB が起きない（docker compose logs db を見る）"

say "DB にまだ入れていないマイグレーションを入れる"
scripts/db-migrate.sh || fail "マイグレーションを入れられない（前の版の DB なら、scripts/db-migrate.sh --baseline <入れてある番号>）"

say "エージェントの image を確かめる"
if docker image inspect agentflow-agent:latest >/dev/null 2>&1; then
  echo "agentflow-agent:latest はある（Claude Code の版を上げるときは作り直す）"
else
  [ -n "${CLAUDE_CODE_VERSION:-}" ] \
    || fail ".env に CLAUDE_CODE_VERSION（固定する Claude Code の版。例: npm view @anthropic-ai/claude-code version で見た値）を書く"
  docker build --build-arg "CLAUDE_CODE_VERSION=${CLAUDE_CODE_VERSION}" --build-arg "LEAN_TOOLCHAIN=${LEAN_TOOLCHAIN:-}" \
    -t agentflow-agent:latest runner/
fi

say "watcher と CLI を作る"
npm ci
npm run build

say "準備ができた"
cat <<'EOF'
次の手順:
  1. 試しのリポジトリを作る:      scripts/local-demo-repo.sh hello
  2. agentflow.yml の repositories に足し、execution.local.runner を docker にしてコミットする
     （GitHub のリポジトリも並べられる。足したら npm run af -- repos sync で repositories/ にそろえる）
  3. タスクを作る:                npm run af -- task create --repo hello --title "..." --criterion "..." --ready
  4. watcher を起こす:            npm run watch
  5. 知らせを待つ。approved になったら repositories/hello で中身を見て、自分でマージする
EOF
