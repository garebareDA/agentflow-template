#!/usr/bin/env bash
# コンテナの中で Claude Code を1回動かす。
# - プロンプトは /out/prompt.md、報告は /out/result.json
# - コンテナは GitHub と DB の接続情報を持たない。push と PR は watcher がする
# - 権限の確認は省くが、AGENTS.md の禁止と .claude/settings.json の deny は効かせる。
#   コンテナの外に出られない、push できない、が本当の囲い
set -euo pipefail
git config --global --add safe.directory '*'
git config --global commit.gpgsign false

model_args=()
if [ -n "${AGENTFLOW_MODEL:-}" ]; then model_args=(--model "$AGENTFLOW_MODEL"); fi

exec claude -p "$(cat /out/prompt.md)" \
  "${model_args[@]}" \
  --output-format json \
  --permission-mode bypassPermissions \
  --settings /agentflow/.claude/settings.json \
  --append-system-prompt "$(cat /agentflow/AGENTS.md)"
