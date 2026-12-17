#!/usr/bin/env bash
# コンテナの中で Claude Code を1回動かす。
# - プロンプトは /out/prompt.md、報告は /out/result.json
# - コンテナは GitHub と DB の接続情報を持たない。push と PR は watcher がする
# - 権限の確認は省くが、AGENTS.md の禁止と .claude/settings.json の deny は効かせる。
#   コンテナの外に出られない、push できない、が本当の囲い
set -euo pipefail
git config --global --add safe.directory '*'
git config --global commit.gpgsign false

exec claude -p "$(cat /out/prompt.md)" \
  --output-format json \
  --permission-mode bypassPermissions \
  --settings /agentflow/.claude/settings.json \
  --append-system-prompt "$(cat /agentflow/AGENTS.md)"
