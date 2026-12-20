---
name: af-link-repo
description: PC のほかの場所にすでに clone してあるリポジトリを、clone し直さずに agentflow で扱うときに使う（/af-link-repo）。agentflow.yml に path を書き、repos sync で repositories/<名前> にシンボリックリンクを作って確かめる。
disable-model-invocation: true
---
# すでに clone してあるリポジトリをリンクで足す

人と一緒に、README の「すでに clone してあるリポジトリを使う」を進める。足すことそのものは `/af-add-repo` と同じで、ここでは clone の代わりにリンクを置く。

## 守ること
- この PC だけの設定（`repositories`、`execution.local/repos/cloud`、`notify.via/digest`、`linear`、`qa.browser`）は `agentflow.local.yml` に書く（git に入らない。コミットはいらず、watcher の起こし直しで効く）。見本は `agentflow.local.yml.example`
- リンク先のリポジトリの中身を変えない。`repositories/<名前>` にふつうのフォルダがあるときは消さず、人に片付けてもらう
- リンク先が人のふだんの作業場所かを必ず聞き、次のことを伝える
  - そのリポジトリに `agent/<タスク>/try-<n>` のブランチが増える（手元だけのとき。GitHub のときは fetch するだけ）
  - watcher はそのリポジトリの main を見てマージに気づく。自分の作業でエージェントのブランチを main に入れると、そこでマージしたと記録される（approved の前なら警告）
  - 気になるなら、作業用とは別に clone したものにリンクする

## 聞くこと
1. 名前（`repositories/<名前>` になる。ほかと重ねない）
2. リンク先の場所。絶対パスか `~/` で始まるパス（例: `~/code/my-web`）
3. GitHub のものなら remote の URL（リンク先の `origin` と同じでないと止まる）。PR で回すなら `/af-github` も
4. stack、既定のブランチ（main でないなら）、手元の CI（`/af-add-repo` の「聞くこと」と同じ）

## 手順
1. リンク先を確かめる
   - `git -C <場所> rev-parse --show-toplevel` が通る（git のリポジトリの根を指している）
   - GitHub のものなら `git -C <場所> config --get remote.origin.url` が remote と同じリポジトリ
   - `git -C <場所> status --short` で、人の作業中の変更があるかを見せる（あっても動くが、知っておいてもらう）
2. `agentflow.local.yml` の `repositories` に足す行を示す（`path` はその PC だけの場所なので、共有の `agentflow.yml` には書かない）
   ```yaml
   - name: my-web
     path: ~/code/my-web                         # すでに clone してある場所
     remote: git@github.com:<あなた>/my-web.git  # GitHub のものだけ
     stack: web
   ```
3. 人に書いてもらうか、人の了解を得て書く（コミットはいらない）
4. `npm run af -- repos sync --name <名前>`。`ok my-web（…）: …（~/code/my-web へのリンクを作った）` と出るのを見る
   - `repositories/<名前> がリンクではなくフォルダとしてある`: 前に置いたフォルダがある。人が中身を見て片付ける
   - `… を指していて、path の … と違う`: 別の場所へのリンクがある。人が `rm repositories/<名前>`（リンクだけ消える）してからやり直す
   - `origin が … と違う`: リンク先の origin か、`remote` を人が直す
5. `npm run local:up`（Lean の版ごとの image）と watcher の起こし直し（`npm run service -- restart`）
6. 小さなタスクを1つ入れて回るのを見る

## 外すとき
- `agentflow.local.yml` から行を消し、`rm repositories/<名前>`（リンクだけ消え、リンク先はそのまま）
- リンク先に残った `agent/...` のブランチは、外す前に `npm run af -- repos prune-branches --name <名前>` で、終わったタスクのものを確かめて消せる
