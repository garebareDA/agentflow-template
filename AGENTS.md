# このテンプレートで作業するときの決まり

このファイルは、人と一緒にこのテンプレート（司令塔）を直す AI（Claude Code、Codex など）と人のためのもの。人が書き、人がコミットする（守るパス）。
Claude Code は、`CLAUDE.md` がなければこのファイルを読む。`CLAUDE.md` を置くとこのファイルは読まれなくなるので、置くなら中身を `@AGENTS.md` の1行にする。
エージェント（コンテナの中で動く書く役、レビュー、QA など）には渡らない。エージェントの決まりは `.claude/agent-rules.md` と `.claude/agents/`。
仕組みは `README.md`、設計の理由は `docs/design.md`（番号の付いた決まり（10）などはここ）。

## 人だけがすること
次のことは、人に頼まれても代わりにせず、打つコマンドを示して人に任せる。人がはっきり「やって」と言ったときだけ、その1回だけ代わりに打つ。
- 製品のリポジトリのマージ（`repositories/<名前>` の main、GitHub の PR）
- 承認: `af-admin tests approve`（受け入れテストと Lean の仕様の固定）、`af-admin approve` / `reject`、`skill add`、`release`
- `scripts/db-restore.sh`（今の DB を消して控えから戻す）
- `.env` の値を書く。`.env` は読まない、表示しない。値をチャットに貼ってもらわない。確かめは `scripts/local-env.sh` と `local:up` の出力で見る
- アカウント、トークン、GitHub App、ssh の鍵、MCP のログイン

## 変えるときに気をつけるもの
- 守るパス（`agentflow.yml` の `protected_paths`: `AGENTS.md`、`CLAUDE.md`、`agentflow.yml`、`.claude/`、`taskdb/migrations/`、`tests/acceptance/`、`.github/workflows/` など）は、人に頼まれたときだけ変える
- `agentflow.yml` は人のコミットからだけ DB の settings に同期される（10）。直したらコミットして `npm run local:up`（か `af-admin settings sync`）
- マイグレーションは新しい番号のファイルで足す。push したものや人の DB に入れたものは書き換えない（まだ誰にも入れていなければ直してよい）。手元の DB には `scripts/db-migrate.sh`
- DB の決まり（トリガー、権限、security definer の関数）を緩めない。watcher はエージェントのロール（`agentflow_agent`）で動くので、watcher に人のロールの仕事をさせない
- エージェントに渡るもの（プロンプト、`.claude/agent-rules.md`、`.claude/agents/`、スキル）に入れる文は、指示を緩める読み方ができないかを見る
- このファイルはエージェントに渡さない。エージェントにも守らせたいことは `.claude/agent-rules.md` に書く
- 人だけが `/名前` で呼ぶスキルには `disable-model-invocation: true` を付け、名前を `af-` で始める（付けないと、エージェントのスキルとして DB に自動で入る）

## コミットと push
- その PC だけの設定（試しのリポジトリ、`runner: docker`、`path`、通知など）は `agentflow.local.yml` に書く。git に入らないので、テンプレートのコミットに混ざらない。`agentflow.yml` には、みんなで使う設定だけを書く
- `agentflow.local.yml` に書けないキー（守るパス、承認、トリガーなど）は、`agentflow.yml` に書いて人がコミットする
- push は人に頼まれたときだけ。push してよいかは毎回聞く
- コミットの文は日本語で、何を、なぜ変えたかを書く

## テスト
```bash
npm run typecheck
npm test
```
DB の結合テストは、使っている DB と同じ名前のユーザー（af_agent など）を作るので、使い捨ての Postgres を別のポートで立てて流す。Mac では `/tmp` が `/private/tmp` の別名で、worktree の場所の確かめが落ちるので、`TMPDIR` を実体のパスにする。`TMPDIR` はテンプレートの外に置く（PC の Claude Code をテンプレートの外で動かすことを確かめる試験がある）。
```bash
docker run -d --rm --name af-testdb -e POSTGRES_PASSWORD=pw -p 127.0.0.1:55432:5432 pgvector/pgvector:pg16
export TMPDIR="$(cd "$(mktemp -d)" && pwd -P)"
npm run build && PGHOST=localhost PGPORT=55432 PGUSER=postgres PGPASSWORD=pw scripts/test-db.sh
docker rm -f af-testdb
```
- 変えたところには試験を足す。直したバグは、そのバグで落ちる試験を足してから直す
- 試験が落ちたら、変更の前の版でも落ちるかを確かめてから「前から落ちていた」と言う

## 動かしているもの
- watcher は `npm run service -- install`（launchd）で常駐させる。作り直すと、エージェントが動いていない周回で自分で止まり、新しいコードで起きる。手で `npm run watch` を動かしているときは、作り直しても古いコードのまま動くので、自分で起こし直す
- 設定（`agentflow.yml`、`agentflow.local.yml`）を直したら `npm run service -- restart`
- `npm run local:up` は `npm ci` をするので、watcher を止めてから動かす（`npm run service -- uninstall`、終わったら `install`）
- 常駐させた watcher と、手で起こした watcher を同時に動かさない
- image の作り直し、`nix develop` の初回、`npm ci` は大きなダウンロードになる（Lean の入った image は数 GB）。通信量を気にする場所なら先に聞く
- `.worktrees/`、`.acceptance/`、`repositories/` の中身は git に入らない。人のリポジトリ（`repositories/<名前>` とそのリンク先）の中身を勝手に変えない

## シェルで気をつけること
- zsh では `"$D:$D:rw"` の `:r` が変数の修飾子として読まれる。docker の `-v` などでは `"${D}:${D}:rw"` と書く
- macOS の `sed -i` は `sed -i ''`。置き換える文に改行を入れるときは、python か Edit を使う

## 書き方
- 文は日本語で、短く、今あるコメントや README の調子に合わせる
- README の節と、設定のスキル（`.claude/skills/af-*`）は一緒に直す。設定のしかたが変わったら、両方を見る
