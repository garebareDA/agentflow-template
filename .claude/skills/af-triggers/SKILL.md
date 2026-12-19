---
name: af-triggers
description: 決まった時刻（schedule）や、main のファイルの変更（file_change）でタスクを作る設定をするときに使う（/af-triggers）。GitHub の Issue からの取り込みもここで書く。
disable-model-invocation: true
---
# トリガーでタスクを作る

人と一緒に、README の「決まった時刻と、ファイルの変更でタスクを作る」と、`agentflow.yml` の `triggers` のコメントを進める。Linear は `/af-linear`。

## 守ること
- `triggers` は共有の `agentflow.yml` に書き、人がコミットする（`agentflow.local.yml` には書けない）
- `file_change` で、エージェントが変えるファイルを見ない（マージのたびにタスクが生まれ続ける）。人が書くファイル（`docs/product.md` など）に絞る
- 公開リポジトリでは `github_issue` を付けない（誰でも Issue を書ける）。付けるときは `trigger_policy.allowed_actors` とラベルで絞る
- 1時間に作るタスクの数は `trigger_policy.max_tasks_per_hour` までであることを伝える

## 聞くこと
- 何をきっかけに（時刻、ファイル、GitHub の Issue、PR のコメント）
- どのリポジトリで、題、説明（`body`、書く役への材料）、受け入れ条件（あれば ready、なければ needs_human）
- 時刻なら cron（`分 時 日 月 曜日`、PC の時刻）、ファイルなら `paths`
- 前のタスクが終わっていなくても作るか（`skip_if_open`、既定は作らない）

## 書く行の形
```yaml
- type: schedule
  name: weekly-deps                 # schedule と file_change で重ねない
  cron: "0 9 * * 1"
  repo: hello
  title: 依存パッケージの更新を確かめる
  body: 古くなった依存を一覧にして、上げてよいものだけ上げる
  criteria: [テストがすべて通る]
- type: file_change
  name: product
  repo: hello
  paths: [docs/product.md]
  title: docs/product.md の変更に合わせて、残りのタスクと README を見直す
  criteria: [README の説明が docs/product.md と食い違っていない]
- type: github_issue                # GitHub のリポジトリだけ
  repos: all
  labels: [agent]
```

## 手順
1. 聞いたことから行を示し、人がコミットする
2. `npm run local:up` と watcher の起こし直し
3. 確かめる: 最初の1回は時刻か main の先頭を覚えるだけ。次の時刻か、次に人が main を変えたときにタスクができる

## うまくいかないとき
- できない: 最初の1回は覚えるだけ。cron は PC の時刻。前のタスクが終わっていない（`skip_if_open`）。file_change は main に入った変更だけ
