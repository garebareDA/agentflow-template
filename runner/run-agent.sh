#!/usr/bin/env bash
# コンテナの中で Claude Code を1回動かす。
# - プロンプトは /out/prompt.md、報告は /out/result.json
# - コンテナは GitHub と DB の接続情報を持たない。push と PR は watcher がする
# - 権限の確認は省くが、AGENTS.md の禁止と .claude/settings.json の deny は効かせる。
#   コンテナの外に出られない、push できない、が本当の囲い
# - AGENTFLOW_BUNDLE=1（cloud のランナー）のときは、/in/repo.bundle から作業場所を作り、
#   新しいコミットを /out/result.bundle に書いて返す。コミットしていない変更があれば /out/dirty を置く
set -euo pipefail
IN=${AGENTFLOW_IN:-/in}
OUT=${AGENTFLOW_OUT:-/out}
WORK=${AGENTFLOW_WORK:-/work}
AF=${AGENTFLOW_DIR:-/agentflow}

git config --global --add safe.directory '*'
git config --global commit.gpgsign false

model_args=()
if [ -n "${AGENTFLOW_MODEL:-}" ]; then model_args=(--model "$AGENTFLOW_MODEL"); fi

run_claude() {
  claude -p "$(cat "$OUT/prompt.md")" \
    "${model_args[@]}" \
    --output-format json \
    --permission-mode bypassPermissions \
    --settings "$AF/.claude/settings.json" \
    --append-system-prompt "$(cat "$AF/AGENTS.md")"
}

if [ "${AGENTFLOW_BUNDLE:-}" != "1" ]; then
  run_claude
  exit
fi

git init -q -b work "$WORK/repo"
cd "$WORK/repo"
git fetch -q "$IN/repo.bundle" HEAD
git checkout -q -B work FETCH_HEAD
start=$(git rev-parse HEAD)

status=0
run_claude || status=$?

cd "$WORK/repo"
if [ -n "$(git status --porcelain)" ]; then touch "$OUT/dirty"; fi
# 返すのは、いまの HEAD（ブランチを替えていても同じ）。ブランチは watcher が持つ名前に付け替える
git update-ref refs/heads/result HEAD
if [ "$(git rev-parse result)" != "$start" ]; then
  git bundle create -q "$OUT/result.bundle" result "^$start" || git bundle create -q "$OUT/result.bundle" result
fi
exit "$status"
