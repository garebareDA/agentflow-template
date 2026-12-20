#!/usr/bin/env bash
# 型の確かめ、単体の試験、DB の結合の試験を、まとめて流す（npm run test:all）。
#   - DB の結合の試験は、使っている DB と同じ名前のユーザー（af_agent など）を作るので、使い捨ての Postgres を別のポートで立てる
#   - Mac では /tmp が /private/tmp の別名なので、TMPDIR を実体のパスにする。PC の Claude Code をテンプレートの外で
#     動かすことを確かめる試験があるので、TMPDIR はテンプレートの外に置く
#   scripts/test-all.sh            全部
#   scripts/test-all.sh --no-db    DB の結合の試験を飛ばす
set -euo pipefail
cd "$(dirname "$0")/.."

say() { printf '\n== %s\n' "$*"; }
fail() { printf '\n!! %s\n' "$*" >&2; exit 1; }

TMPDIR="$(cd "$(mktemp -d)" && pwd -P)"
export TMPDIR
name="agentflow-testdb-$$"
port=${AGENTFLOW_TEST_PG_PORT:-55432}
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  rm -rf "$TMPDIR"
}
trap cleanup EXIT

say "型を確かめる"
npm run --silent typecheck

say "作る"
npm run --silent build

say "単体の試験"
node --test dist/test/*.test.js

if [ "${1:-}" = "--no-db" ]; then
  echo "DB の結合の試験は飛ばした"
  exit 0
fi

say "DB の結合の試験（使い捨ての Postgres、127.0.0.1:${port}）"
command -v docker >/dev/null || fail "docker がない"
docker run -d --rm --name "$name" -e POSTGRES_PASSWORD=pw -p "127.0.0.1:${port}:5432" pgvector/pgvector:pg16 >/dev/null \
  || fail "Postgres を起こせない（${port} がほかで使われているなら AGENTFLOW_TEST_PG_PORT で変える）"
for _ in $(seq 1 60); do
  docker exec "$name" pg_isready -q -U postgres 2>/dev/null && break
  sleep 1
done
docker exec "$name" pg_isready -q -U postgres || fail "Postgres が起きない"
PGHOST=localhost PGPORT="$port" PGUSER=postgres PGPASSWORD=pw scripts/test-db.sh
say "全部通った"
