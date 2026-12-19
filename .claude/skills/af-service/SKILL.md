---
name: af-service
description: watcher を Mac の launchd で常駐させる、止める、起こし直す、ログを見るときに使う（/af-service）。Claude Code のセッションを閉じても watcher が止まらなくなり、作り直したときも自分で新しいコードに替わる。
disable-model-invocation: true
---
# watcher を常駐させる

人と一緒に、README の「watcher を常駐させる」を進める。

## 守ること
- `~/Library/LaunchAgents/` に登録を置くことを、先に人に伝えて了解をもらう（ログインのたびに watcher が起きるようになる）
- 常駐させる前に、手で起こした watcher（`npm run watch`）が残っていないかを見る。残っていると2つ動く
- `.env` は読まない。watcher は `.env` を自分で読む

## 手順
1. 用意を見る
   - Mac か（`uname` が Darwin）。Linux なら、systemd のユーザーの unit で `node --env-file-if-exists=.env dist/watcher/src/index.js` を動かす形を示す
   - `npm run local:up` が済んでいる（`dist/watcher/src/index.js` がある）
   - 手で起こした watcher がないか: `pgrep -fl dist/watcher/src/index.js`。あれば止めてもらう（Ctrl-C。周回の待ちの間は最大で `watcher.poll_seconds` 秒かかる）
2. 常駐させる: `npm run service -- install`
3. 確かめる
   - `npm run service -- status` で `state = running` と `pid`
   - `npm run service -- logs` でログを見る（Ctrl-C で抜ける）。ログは `~/Library/Logs/agentflow/watcher.log`
   - ステータスラインに `watcher 停止` や `watcher なし` が出ない
4. 使い方を伝える
   - 設定（`agentflow.yml`、`agentflow.local.yml`）を直したら: `npm run service -- restart`
   - `npm run build`（か `local:up`）で作り直したら: 何もしなくてよい。エージェントが動いていない周回で自分で止まり、launchd が新しいコードで起こす
   - `npm run local:up` は `npm ci` をするので、先に `npm run service -- uninstall` で止め、終わったら `install` する
   - やめるとき: `npm run service -- uninstall`（ログは残る）

## うまくいかないとき
- `Bootstrap failed: 5`: 前の登録が消えきっていない。少し待って `install` をもう一度
- すぐ止まって起き直し続ける: ログの最後を見る。DB が起きていない（`docker compose up -d db`）、`.env` がない、`agentflow.local.yml` に書けないキーがある、など
- `nix develop` が遅い: 最初の1回は道具をそろえるので時間がかかる。2回目からは速い
