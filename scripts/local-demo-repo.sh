#!/usr/bin/env bash
# 手元だけで試すための小さなリポジトリを repositories/<名前> に作る。
# 依存パッケージのない Node のプロジェクトで、npm test（node --test）が動く。
# エージェントのコンテナは Claude の API にしか出られないので、最初は依存のないもので試す。
set -euo pipefail
cd "$(dirname "$0")/.."
name="${1:-hello}"
[[ "$name" =~ ^[a-z0-9][a-z0-9._-]*$ ]] || { echo "名前は英小文字、数字、. _ - だけ" >&2; exit 1; }
dir="repositories/$name"
[ -e "$dir" ] && { echo "$dir はもうある" >&2; exit 1; }

mkdir -p "$dir/src" "$dir/test"
cat > "$dir/package.json" <<'EOF'
{
  "name": "agentflow-demo",
  "private": true,
  "type": "module",
  "scripts": { "test": "node --test" }
}
EOF
cat > "$dir/src/math.js" <<'EOF'
export const add = (a, b) => a + b;
EOF
cat > "$dir/test/math.test.js" <<'EOF'
import { test } from "node:test";
import assert from "node:assert/strict";
import { add } from "../src/math.js";

test("add", () => {
  assert.equal(add(2, 3), 5);
});
EOF
cat > "$dir/README.md" <<'EOF'
# agentflow の試しのリポジトリ

`npm test` でテストが動きます。
EOF

git -C "$dir" init -q -b main
git -C "$dir" add .
git -C "$dir" commit -q -m "初期化"

cat <<EOF
$dir を作りました。agentflow.local.yml の repositories に次を足してください（remote は書かない。コミットはいらない）:

  - name: $name
    stack: web

試しのタスクの例:
  npm run af -- task create --repo $name --title "掛け算の関数 mul を足す" \\
    --criterion "src/math.js に mul(a, b) があり、a と b の積を返す" \\
    --criterion "mul のテストを test/ に足し、npm test が通る" --ready
EOF
