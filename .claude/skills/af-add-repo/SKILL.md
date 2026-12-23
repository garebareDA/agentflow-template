---
name: af-add-repo
description: agentflow が扱うリポジトリを足すときに使う（/af-add-repo）。手元だけか GitHub か、stack、既定のブランチ、手元の CI、作業場所を聞いて agentflow.yml の行を示し、repositories/ にそろえて確かめる。
disable-model-invocation: true
---
# リポジトリを足す

人と一緒に、README の「複数のリポジトリを扱う」と「手元だけのときの CI」を進める。

## 守ること
- この PC だけの設定（`repositories`、`execution.local/repos/cloud`、`notify.via/digest`、`linear`、`qa.browser`）は `agentflow.local.yml` に書く（git に入らない。コミットはいらず、watcher の起こし直しで効く）。見本は `agentflow.local.yml.example`
- 書く前に `agentflow.local.yml` の今の中身を読み、ほかの行を残して足す
- 人のリポジトリの中身を勝手に変えない。clone と fetch は `repos sync` に任せる
- 名前は英数字と `. _ -`。ほかのリポジトリと重ねない（Mac は大文字と小文字を区別しないので `web` と `Web` も重なる）

## 聞くこと
1. 名前
2. GitHub のものか、手元だけか。GitHub なら URL（PR で回すところまでやるなら `/af-github`）
   - PC のほかの場所にすでに clone してあるなら、clone し直さずにリンクで足せる。`/af-link-repo` に進む
3. stack: `web`、`game-unity`、`lean`（Lean の証明を使うなら `/af-lean`）、ほか
4. main でない既定のブランチ（`default_branch`）
5. 手元だけなら、CI で動かすコマンド（`ci.commands`、例: `[npm test]`）と、依存を入れるコマンド（`ci.install`、例: `npm ci`）
6. サーバーで実装するか（`execution.repos: { <名前>: cloud }`。用意は `/af-cloud`）
7. Web アプリで、画面を Chrome で確かめるか（`/af-chrome-qa`）
8. エージェントのコンテナにない道具（コンパイラなど）が要るか。要るなら、その道具の入った image を `tools_image` に書く（README「エージェントにコンパイラなどの道具を渡す」）

## 手順
1. 聞いたことから、`agentflow.local.yml` の `repositories` に足す行を示す（なければ `agentflow.local.yml.example` を写して作る）
   ```yaml
   - name: my-web
     remote: git@github.com:<あなた>/my-web.git   # 手元だけなら書かない
     stack: web
     ci:                                          # 手元だけのときの CI（書かなければ QA だけで確かめる）
       install: npm ci
       commands: [npm test]
   ```
2. 人に書いてもらうか、人の了解を得て書く（コミットはいらない）
3. `repositories/` にそろえる
   - GitHub のもの: `npm run af -- repos sync --name <名前>`
   - 手元だけのもの: 人が `repositories/<名前>` に git のリポジトリを置く（試しなら `scripts/local-demo-repo.sh <名前>`）
   - `npm run af -- repos list` で `ok` を見る
4. `npm run local:up`（Lean の版ごとの image も作る）。watcher を起こし直す（`npm run service -- restart`）
5. リポジトリの main に `.claude/skills/` があれば、watcher がスキルとして自動で DB に入れる。`npm run af-admin -- skill list` で見られる
6. 小さなタスクを1つ入れて回るのを見る
7. 手元だけのリポジトリには、終わったタスクのブランチが残る。ときどき `npm run af -- repos prune-branches` で確かめて消せることを伝える

## うまくいかないとき
- `repositories/<名前> がない` で needs_human: そろえた後に `npm run af -- task move --id <id> --version <n> --to ready --as <名前>`
- 依存パッケージを入れるプロジェクト: エージェントのコンテナは Claude の API にしか出られない。CI の `install` だけがパッケージの置き場に出られる
