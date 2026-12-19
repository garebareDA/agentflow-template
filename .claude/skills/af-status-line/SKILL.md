---
name: af-status-line
description: agentflow の状態を見張る設定をするときに使う（/af-status-line）。Claude Code のステータスライン、PC の通知、承認待ちの日々のまとめを整える。
disable-model-invocation: true
---
# 状態を見張る設定

人と一緒に、README の「動かす前の確かめと、PC の通知」「Claude Code のステータスラインで見る」「承認待ちを1日1回まとめて見る」を進める。

## 守ること
- 設定ファイルは、書く前に今の中身を読み、ほかのキーを残して足す（丸ごと書き換えない）
- `~/.claude/settings.json`（全体）を書き換えるのは、人がそうしたいと言ったときだけ
- `notify.via` と `notify.digest` は `agentflow.local.yml` に書ける（この PC だけ。コミットはいらない）

## 手順
1. **ステータスライン**
   - どこで Claude Code を開くかを聞く
     - このフォルダでだけなら、`.claude/settings.local.json`（git に入らない）
     - どのフォルダでも出したいなら、`~/.claude/settings.json`。ほかのプロジェクトでも出ることを伝える
     - テンプレートを使うみんなに出すなら、`.claude/settings.json`（人がコミット）
   - 書く中身（パスはこのフォルダの絶対パス）
     ```json
     { "statusLine": { "type": "command", "refreshInterval": 30,
       "command": "cd '<このフォルダ>' && node --env-file-if-exists=.env dist/watcher/src/statusline.js" } }
     ```
   - watcher を常駐させていなければ `/af-service` も勧める（セッションを閉じても止まらなくなる）
   - 書いたら、そのコマンドをそのまま動かして1行が出るのを見る。`DB に届かない` なら DB（`docker compose up -d db`）、`watcher なし` か `watcher 停止` なら watcher（`npm run watch`）
   - 今のセッションには出ないことがあるので、Claude Code を開き直してもらう
2. **PC の通知**
   - `agentflow.yml` の `notify.via` に `desktop` があるかを見る（既定である）
   - Mac は `osascript`、Linux は `notify-send` を使う。届かなければ、Mac のシステム設定の「通知」で「スクリプトエディタ」が許可されているかを見てもらう
   - 試すときは、人に `osascript -e 'display notification "test" with title "agentflow"'` を打ってもらう
3. **承認待ちのまとめ**
   - `notify.digest` の `hour`（PC の時刻）を聞く。止めるなら `digest: false`
   - GitHub の Issue にも毎日書くなら `notify.digest.repo` に GitHub のリポジトリの名前
4. watcher を起こし直す（`npm run service -- restart`）。共有の `agentflow.yml` を直したときは、人がコミットして `npm run local:up`（設定の同期）

## 見方
- 黄色の「マージ待ち」「承認待ち」と、赤の「人の判断」は人の番
- `⚠` は watcher が新しい仕事を取らずに止まっている理由（image、マイグレーション）
- 中身は `npm run af-admin -- queue`
