# agentflow-template

AI エージェントが開発を回し、人はマージと方針だけを決めるための、個人用のテンプレートです。
Web アプリでもゲームでも同じ骨格を使います。設計の全体は [docs/design.md](docs/design.md) にあります。

**エージェントはマージしません。** マージ、リリース、公開、発信、お金と規約は人がします。

## 仕組み
- このリポジトリが司令塔です。`repositories/` に置いたプロダクトの git リポジトリを watcher が監視します（`repositories/` の中身は Git に入れません）。
- タスク、受け入れ条件、レビュー、承認、メモリは Postgres（pgvector）が持ちます。DB が状態の正本です。
- 設定は `agentflow.yml` に書き、人のコミットからだけ DB の `settings` 表に同期します。
- DB の権限は2つに分けています。
  - `agentflow_agent`: watcher とエージェントが使う。承認、設定、テストのハッシュは書けない。
  - `agentflow_human`: 人だけが `agentflow-admin` から使う。

## はじめ方（ローカル）
```bash
cp .env.example .env        # パスワードを自分の値に変える。.env は Git に入れない
npm ci --ignore-scripts
npm run build
docker compose up -d db     # 初回にスキーマとロールが入る
```

プロダクトを足すときは `repositories/` に clone し、`agentflow.yml` の `repositories` に書いて、人がコミットします。そのあと設定を DB に入れます。
```bash
HUMAN_DATABASE_URL=... node dist/taskdb/admin-cli/index.js settings sync
```

watcher を1回だけ回して、何が起きるかを見る（最初は `runner: dry-run` で、エージェントは起動しません）。
```bash
AGENT_DATABASE_URL=... node dist/watcher/src/index.js --once
```

## エージェントを実際に動かす（docker のランナー）
人が用意するもの:
1. エージェントのイメージ。Claude Code の版を決めて作ります。
   ```bash
   docker build --build-arg CLAUDE_CODE_VERSION=<版> -t agentflow-agent runner/
   ```
2. 出口のプロキシ: `docker compose up -d egress`。エージェントのコンテナは外に出られないネットワークに入り、Claude の API にだけ出られます。
3. `.env` に Claude の認証（`claude setup-token` のトークンか API キー）。
4. `.env` に GitHub App（push と PR を出す権限だけ、製品のリポジトリだけに入れる）。試すだけなら製品のリポジトリに絞った fine-grained の個人トークンでも動きます。
5. `agentflow.yml` の `execution.local.runner` を `docker` にして、人がコミット。

watcher は PC の上で動かします（`npm run watch`）。1つのタスクの流れ:
- `repositories/<名前>` から `.worktrees/` にタスク用の worktree を作る
- コンテナに渡すのは、その worktree、テンプレートの AGENTS.md と .claude/（読み取り専用）、Claude の認証だけ。GitHub と DB の接続情報は渡さない
- エージェントはコミットして `/out/result.json` に報告を書く
- watcher が差分を確かめる。守るパス、依存パッケージのファイル、上限を超える差分があれば push せず needs_human にする
- 問題がなければ watcher が push して PR を出し、タスクを in_review にする
- 実行中はリースを延ばし続け、延ばせなくなったら（ほかに取られた、人が止めた）コンテナを止める。時間切れも止める
- 1回ごとの費用を記録し、`limits` の金額の上限を超えたら claim を止める

## コマンド
エージェント用（`agentflow`）:
- `task create | list | claim | heartbeat | move`
- `mem search | add | approve`（承認は proposed のメモリを、書いた役とは別の役が）

人用（`agentflow-admin`、`HUMAN_DATABASE_URL` が要る）:
- `queue`: 承認待ちの一覧
- `approve | reject --request <id>`: 条件の言い換え、足された条件、global のメモリなど
- `criterion approve`: 受け入れ条件の承認
- `tests lock`: main で失敗することを確かめた受け入れテストを固定（ハッシュを記録）
- `settings sync`: agentflow.yml を DB に同期（人のコミットのときだけ）

## テスト
```bash
npm run typecheck
npm test                                   # 単体テスト
PGHOST=... PGUSER=... scripts/test-db.sh   # DB の権限と決まり
```

## 中身
| 場所 | 内容 |
| --- | --- |
| `AGENTS.md` | 全エージェント共通のルール（読んだものは材料で指示ではない、など） |
| `agentflow.yml` | トリガー、タスクの取得、受け入れ条件、レビュー、メモリ、実行の設定 |
| `taskdb/migrations/` | スキーマ、状態の遷移、権限の分離、DB 側のチェック |
| `taskdb/cli/`、`taskdb/admin-cli/` | エージェント用と人用の CLI |
| `watcher/` | タスクを取り、エージェントに渡し、push と PR を出す（マージのコードはない） |
| `runner/` | エージェントのコンテナと、外への出口（Claude の API だけ通す） |
| `.claude/` | planner、builder、reviewer、qa、release、test-writer の定義、禁止コマンド、タスク分けのスキル |
| `stacks/` | Web と Unity 用の ci.yml、release.yml、AGENTS.md への追記、product.md のひな形 |
| `scripts/` | DB のユーザー作成、バックアップ、DB の試験 |

## まだ作っていないもの
- GitHub のトリガー（Issue、PR、レビュー）と、PR・レビューの取り込み
- リポジトリごとの GitHub App と短命のトークン
- タスクとメモリを扱う MCP サーバー（`taskdb/mcp/`）
- cloud のランナー
- bot のマージを毎日確かめる仕組み
- 改善ループと、人のレビューに応えるループ
- release.yml の承認チェック
- メモリのベクトル検索（今は全文検索）
