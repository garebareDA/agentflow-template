#!/usr/bin/env bash
# DB を丸ごと書き出す。書き出し先は Git に入れない場所にする。
set -euo pipefail
OUT_DIR="${1:-$HOME/agentflow-backups}"
mkdir -p "$OUT_DIR"
FILE="$OUT_DIR/agentflow-$(date +%Y%m%d-%H%M%S).sql.gz"
docker compose exec -T db pg_dump -U postgres agentflow | gzip > "$FILE"
echo "書き出した: $FILE"
