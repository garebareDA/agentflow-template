---
name: af-backup
description: DB の控え（pg_dump）を見る、今すぐ取る、置き場所や残す数を変える、控えから戻すときに使う（/af-backup）。戻すのは人だけ。
disable-model-invocation: true
---
# DB の控え

人と一緒に、README の「DB の控え」を進める。

## 守ること
- 控えにはタスクの題、指摘、メモリ、スキルの中身が入る（`.env` の値は入らない）。PC の外（クラウドのフォルダ、チャット、Issue）に出さない
- 戻すのは人だけ。`scripts/db-restore.sh` は今の DB を消すので、人に打ってもらう。代わりに打たない
- 戻す前に watcher を止めてもらう

## 見る、取る
- 一覧と置き場所: `npm run backup -- --list`
- 今すぐ取る: `npm run backup`（watcher も `backup.every_hours` ごとに自分で取る。既定は 24 時間）
- 置き場所、残す数、間隔を変えるなら `agentflow.local.yml` の `backup`（`dir` は絶対パスか `~/`、`keep`、`every_hours`、止めるなら `enabled: false`）。変えたら watcher を起こし直す（`npm run service -- restart`）

## 戻す（人）
1. どの控えに戻すかを一覧から選んでもらう（ファイルの名前は取った日時）
2. watcher を止めてもらう: `npm run service -- uninstall`（手で起こしたものは Ctrl-C）
3. 人に打ってもらう: `scripts/db-restore.sh "<控えのファイル>"`
   - 戻す前に、今の DB の控えを自動で取る。取れなければ戻さない
   - `yes` と打つと、DB を作り直して控えから戻す
4. watcher を起こし直してもらう: `npm run service -- install`
5. 確かめる: `npm run af-admin -- queue`、ステータスラインの数

## うまくいかないとき
- `DB が起きていない`: `docker compose up -d db`
- `pg_dump -Fc の控えではない`: ファイルが違う、途中で切れている（`.part` は途中のもの）
- 戻した後に `DB に入れていないマイグレーションがある` と止まる: 古い控えに戻した。`scripts/db-migrate.sh` で足りないものを入れる
