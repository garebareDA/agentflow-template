#!/usr/bin/env bash
# DB の控え（npm run backup や watcher が取った .dump）から、手元の docker compose の DB を戻す（/af-backup）。人だけが動かす。
#   scripts/db-restore.sh <控えのファイル>        確かめてから戻す
#   scripts/db-restore.sh <控えのファイル> --yes  確かめを省く
# 今の DB の中身は消える。戻す前に、今の DB の控えも取る（npm run backup）。
# watcher は止めておく（npm run service -- uninstall か、手で起こしたものは Ctrl-C）。
set -euo pipefail
cd "$(dirname "$0")/.."

fail() { printf '!! %s\n' "$*" >&2; exit 1; }
file="${1:-}"
[ -n "$file" ] || fail "戻す控えのファイルを渡す（一覧は npm run backup -- --list）"
[ -f "$file" ] || fail "${file} がない"
pgrep -f "dist/watcher/src/index.js" >/dev/null && fail "watcher が動いている。止めてから戻す（npm run service -- uninstall）"
docker compose exec -T db pg_isready -U postgres -d postgres >/dev/null || fail "DB が起きていない（docker compose up -d db）"
docker compose exec -T db pg_restore --list < "$file" >/dev/null || fail "${file} は pg_dump -Fc の控えではない"

if [ "${2:-}" != "--yes" ]; then
  printf '今の DB（agentflow）を消して、%s に戻す。よければ yes と打つ: ' "$file"
  read -r ans
  [ "$ans" = "yes" ] || fail "やめた"
fi

echo "== 今の DB の控えを取る"
node --env-file-if-exists=.env dist/watcher/src/backup-cli.js || fail "今の DB の控えを取れなかったので、戻さない"

echo "== DB を作り直して戻す"
psql_admin=(docker compose exec -T db psql -v ON_ERROR_STOP=1 -q -U postgres -d postgres)
"${psql_admin[@]}" -c "select pg_terminate_backend(pid) from pg_stat_activity where datname = 'agentflow' and pid <> pg_backend_pid()" >/dev/null
"${psql_admin[@]}" -c "drop database if exists agentflow" -c "create database agentflow"
# ロール（agentflow_agent、af_agent など）は DB の外にあるので、作り直した DB にもそのまま効く
docker compose exec -T db pg_restore -U postgres -d agentflow --exit-on-error < "$file"
echo "戻した。watcher を起こし直す（npm run service -- install か npm run watch）"
