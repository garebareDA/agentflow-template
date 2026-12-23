---
name: af-github
description: 手元だけのリポジトリを GitHub のリポジトリにして、PR で回すようにするときに使う（/af-github）。リポジトリの用意、remote、watcher の GitHub の認証、repos sync、試しのタスクで PR が出るまでを順に進める。
disable-model-invocation: true
---
# GitHub と PR で回す

人と一緒に、README の「GitHub と一緒に使う（PR を出す）」と「複数のリポジトリを扱う」を進める。1つずつ確かめ、できたことと残りを短く伝える。

## 守ること
- GitHub のリポジトリを作る、GitHub App やトークンを作る、`.env` に書く、のは人がする。`.env` は読まない、表示しない。値をチャットに貼ってもらわない
- トークンは、そのリポジトリだけに絞った最小の権限にしてもらう（Contents と Pull requests の読み書き。Issue を取り込むなら Issues も）。組織や全部のリポジトリには付けない
- この PC だけの設定（`repositories`、`execution.local/repos/cloud`、`notify.via/digest`、`linear`、`qa.browser`）は `agentflow.local.yml` に書く（git に入らない。コミットはいらず、watcher の起こし直しで効く）。見本は `agentflow.local.yml.example`
- `review_response.allowed_reviewers`、`review_response.comment_from`、`trigger_policy.allowed_actors`、`watcher.bot_logins` は共有の `agentflow.yml` にあり、人がコミットする
- `git push` で人の既存のブランチや main を書き換えない。初めて上げるときだけ、人に `git push -u origin main` を打ってもらう
- マージは人がする

## 手順
1. **どのリポジトリを GitHub にするか聞く**
   - `agentflow.yml` の `repositories` と `npm run af -- repos list` で、今の一覧と状態を見せる
2. **GitHub にリポジトリを用意する（人）**
   - 新しく作るなら、private で作ってもらう（README などは足さない）。手元のものを上げるなら `git -C repositories/<名前> remote add origin git@github.com:<あなた>/<名前>.git` と `git -C repositories/<名前> push -u origin main` を人に打ってもらう
   - main を守る設定（Branch protection か Rulesets）で、PR なしの push と force push を止めてもらう。エージェントはマージしないが、人の手違いも防げる
3. **`agentflow.local.yml` に remote を書く**
   - そのリポジトリの行に `remote: git@github.com:<あなた>/<名前>.git` を足す行を示す。main でないなら `default_branch` も
   - `review_response.allowed_reviewers` と `trigger_policy.allowed_actors` に人の GitHub ID があるかを見る
   - ほかの人の指摘も読むかを聞く。読むなら `review_response.comment_from` にその人の GitHub ID を足す（`@agent` を含むものだけ読む。`allowed_reviewers` はマージしてよい人も兼ねるので、指摘だけの人は入れない）
   - `remote` と `default_branch` は `agentflow.local.yml`（コミットはいらない）。共有の `agentflow.yml` を直したら、そちらは人がコミットする
4. **watcher の GitHub の認証（人）**
   - ずっと使うなら GitHub App（README の 4）。`.env` に `GITHUB_APP_ID` と `GITHUB_APP_PRIVATE_KEY_PATH`（鍵のファイルはリポジトリの外に置く）。App のボット名を `watcher.bot_logins` に書く（例: `my-agentflow[bot]`）
   - 試すだけなら、`.env` に何も書かず `gh auth login` のログインを使う（全リポジトリに効くことを伝える。fine-grained の個人トークンは CI の結果を読めず、レビューの前で止まる）
   - 書けたら教えてもらう。値は見ない
5. **そろえて、起こし直す**
   - `npm run af -- repos sync --name <名前>`。`npm run af -- repos list` で `ok` になるのを見る。`origin が ... と違う` と出たら、`remote` か `repositories/<名前>` を人が直す
   - `npm run local:up`（設定を DB に同期する。image も確かめる）
   - watcher を起こし直す（`npm run service -- restart`。常駐させていなければ `npm run watch`）。起動の行に `GITHUB_APP_ID ... がないと push できない` が出ないことを見る
6. **試しのタスクで PR が出るのを見る**
   - 小さなタスクを1つ `npm run af -- task create --repo <名前> ... --ready` で入れる
   - 書く役の後に、GitHub に draft の PR が出て、in_review になるのを見る。approved になると draft が外れ、人がレビュアーに指名される
   - 人が GitHub でマージすると、watcher が merged と記録する

## うまくいかないとき
- push で 403: トークンかアプリの権限が足りない（Contents の書き込み）、またはそのリポジトリに入っていない
- PR が出ない: `Pull requests` の書き込みがない。watcher のログに理由が出る
- `repos sync` で clone できない: PC の git の認証（ssh の鍵）が GitHub に登録されていない。鍵のパスフレーズは人が打つ
- 前は手元だけだったタスクが残っている: 手元のブランチ（`local_review`）のタスクは、そのまま手元でマージして終える。GitHub にしてからのタスクだけ PR になる
