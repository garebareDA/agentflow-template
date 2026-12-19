---
name: af-cloud
description: 実装する役を、人が用意したサーバーの Docker で動かす（cloud のランナー）設定をするときに使う（/af-cloud）。ssh、サーバーの image と出口、agentflow.yml の execution.cloud を進める。
disable-model-invocation: true
---
# サーバーで動かす（cloud のランナー）

人と一緒に、README の「サーバーで動かす（cloud のランナー）」を進める。

## 守ること
- サーバーを借りる、払う、ssh の鍵を作る、サーバーに入るのは人がする
- Claude の認証は、動かしている間サーバーのコンテナに渡る。サーバーを使う人を自分だけにしてもらう
- 送るのはタスクのブランチの git の中身（bundle）とプロンプト、`.claude/` だけ。`allow_bundle_upload: true` は人が決める
- `execution.repos` と `execution.cloud` は `agentflow.local.yml` に書く（この PC だけの設定。コミットはいらない）

## 手順
1. **ssh（人）**: PC から鍵で `ssh agent@my-server` できる。そのユーザーが docker を動かせる（`ssh agent@my-server docker info`）
2. **サーバーの用意（人）**: このテンプレートの `runner/` と `docker-compose.yml` を置いて
   ```sh
   docker build -t agentflow-agent --build-arg CLAUDE_CODE_VERSION=<PC と同じ版> runner/
   docker compose up -d egress
   ```
   Lean を使うなら `--build-arg LEAN_TOOLCHAIN=<版>` も（PC の image の確かめは、サーバーの image を見ない）
3. **`agentflow.local.yml` に書く行を示す**
   ```yaml
   execution:
     repos: { my-game: cloud }
     local: { runner: docker }
     cloud:
       provider: docker-host
       docker_host: ssh://agent@my-server
       allow_bundle_upload: true
   ```
   同時に動かす数（`max_parallel_sessions`）と1回の上限（`max_session_minutes`）も聞く
4. `npm run local:up` と watcher の起こし直し（`npm run service -- restart`）。起動のときに `cloud:` の行で足りないものが出ないのを見る
5. 小さなタスクを cloud のリポジトリで回す

## うまくいかないとき
- `サーバーにイメージ ... がない`: サーバーで image を作っていない、名前が違う（`execution.cloud.image`）
- provider を書かずに cloud を選んだタスクは needs_human で返る
- コミットしていない変更が残っていたら取り込まず、やり直す
