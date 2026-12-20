#!/usr/bin/env bash
# 手元で動かす準備をまとめてする。何度動かしてもよい。
#   1. .env と必要な値を確かめる
#   2. DB（Postgres）と出口（squid、エージェント用と CI の依存パッケージ用）を docker compose で起こし、まだ入れていないマイグレーションを入れる
#   3. watcher と CLI を作る（npm ci と build）
#   4. エージェントのコンテナの image を作る（ないか古いもの。リポジトリの Lean の版ごとにも作る）
#   5. agentflow.yml を DB の settings に同期する（人のコミットのときだけ）
#   常駐の watcher（npm run service）は、npm ci の前に止め、終わったら起こし直す。使わなくなった image は聞いてから消す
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

say "動いている watcher を止める"
# npm ci は watcher が使っているファイルを入れ替えるので、先に止める。常駐のものは終わったら（途中で止まっても）起こし直す
restart_service=0
if [ "$(uname)" = Darwin ] && scripts/service.sh running 2>/dev/null; then
  scripts/service.sh stop
  restart_service=1
  trap '[ "$restart_service" = 1 ] && scripts/service.sh start' EXIT
elif pgrep -f "dist/watcher/src/index.js" >/dev/null; then
  fail "手で起こした watcher が動いている。止めてから（Ctrl-C）local:up を動かす"
else
  echo "動いている watcher はない"
fi

say "watcher と CLI を作る"
npm ci
npm run build

say "エージェントの image を確かめる"
[ -n "${CLAUDE_CODE_VERSION:-}" ] \
  || fail ".env に CLAUDE_CODE_VERSION（固定する Claude Code の版。例: npm view @anthropic-ai/claude-code version で見た値）を書く"
# 要る image は、既定の 1 つと、リポジトリの lean-toolchain の版ごとに 1 つ（watcher/src/preflight.ts）。
# runner/ の中身、Claude Code の版、Lean の版のハッシュを image のラベルに残し、違えば作り直す
plan=$(node --env-file-if-exists=.env dist/watcher/src/images-cli.js) || fail "要る image を調べられない"
while IFS=$'\t' read -r state tag lean inputs repos; do
  [ -n "$state" ] || continue
  [ "$lean" = "-" ] && lean=""
  if [ "$state" = "ok" ]; then
    echo "$tag はそろっている${repos:+（$repos が使う）}"
    continue
  fi
  echo "$tag を作る（$([ "$state" = missing ] && echo ない || echo 古い)。Lean: ${lean:-入れない}${repos:+、$repos が使う}）"
  docker build --label "agentflow.inputs=$inputs" \
    --build-arg "CLAUDE_CODE_VERSION=${CLAUDE_CODE_VERSION}" --build-arg "LEAN_TOOLCHAIN=$lean" \
    -t "$tag" runner/ || fail "image $tag を作れない"
done <<<"$plan"

say "使わなくなった image を見る"
# どのリポジトリの lean-toolchain も指さなくなった Lean の版の image と、作り直しで名前のなくなった image（1つ数 GB になる）
base=$(printf '%s\n' "$plan" | head -1 | cut -f2)
name=${base%:*}
wanted=$(printf '%s\n' "$plan" | cut -f2)
unused=$(docker images "$name" --format '{{.Repository}}:{{.Tag}}' | grep ":lean-" | grep -vxF "$wanted" || true)
dangling=$(docker images -q -f dangling=true -f "label=agentflow.inputs" || true)
if [ -z "$unused$dangling" ]; then
  echo "ない"
else
  [ -n "$unused" ] && printf '使っていない Lean の版の image:\n%s\n' "$unused"
  [ -n "$dangling" ] && echo "名前のなくなった古い image: $(printf '%s\n' "$dangling" | wc -l | tr -d ' ') 個"
  # shellcheck disable=SC2086
  if [ -t 0 ]; then
    read -r -p "消す？ [y/N] " ans
    if [ "$ans" = y ] || [ "$ans" = Y ]; then
      [ -n "$unused" ] && docker rmi $unused >/dev/null
      [ -n "$dangling" ] && docker rmi $dangling >/dev/null
      echo "消した"
    else
      echo "残した"
    fi
  else
    echo "消すなら: docker rmi $(printf '%s ' $unused $dangling)"
  fi
fi

say "設定を DB に同期する"
# 人のコミットからだけ同期する（10）。コミットしていない変更や、ボットのコミットなら同期せずに理由を出す
if out=$(npm run --silent af-admin -- settings sync 2>&1); then
  echo "agentflow.yml を DB の settings に同期した"
else
  echo "同期しなかった: $(printf '%s' "$out" | tail -1)"
fi

say "準備ができた"
cat <<'EOF'
次の手順:
  1. 試しのリポジトリを作る:      scripts/local-demo-repo.sh hello
  2. agentflow.local.yml に足す（cp agentflow.local.yml.example agentflow.local.yml。repositories と runner: docker）
     （GitHub のリポジトリも並べられる。足したら npm run af -- repos sync で repositories/ にそろえる）
  3. タスクを作る:                npm run af -- task create --repo hello --title "..." --criterion "..." --ready
  4. watcher を起こす:            npm run watch（ずっと動かすなら npm run service -- install）
  5. 知らせを待つ。approved になったら repositories/hello で中身を見て、自分でマージする
EOF
