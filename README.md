# agentflow-template

AI エージェントが開発を回し、人はマージと方針だけを決めるための、個人用のテンプレートです。
Web アプリでもゲームでも同じ骨格を使います。設計の全体は [docs/design.md](docs/design.md) にあります。

**エージェントはマージしません。** マージ、リリース、公開、発信、お金と規約は人がします。

## 設定のスキル
このフォルダで Claude Code を開き、次のスキルを打つと、設定を一緒に進めます（どれも人が呼ぶもので、エージェントには渡りません）。

| スキル | すること |
|---|---|
| `/setup` | 手元で動かす準備（道具、.env、DB、image、試しのタスク） |
| `/af-add-repo` | 扱うリポジトリを足す |
| `/af-link-repo` | すでに clone してあるリポジトリを、リンクで足す |
| `/af-github` | GitHub のリポジトリにして PR で回す |
| `/af-lean` | 受け入れ条件 [proof]（Lean の証明）を使う |
| `/af-service` | watcher を常駐させる（Mac の launchd） |
| `/af-backup` | DB の控えを見る、取る、戻す |
| `/af-status-line` | ステータスライン、PC の通知、日々のまとめ |
| `/af-linear` | Linear のチケットを取り込む |
| `/af-chrome-qa` | Web アプリの QA を Chrome で確かめる |
| `/af-triggers` | 時刻、ファイルの変更、Issue でタスクを作る |
| `/af-cloud` | 実装する役をサーバーで動かす |
| `/af-skills` | エージェントに使わせるスキルを足す、承認する |

## 仕組み
- このリポジトリが司令塔です。`repositories/` に置いたプロダクトの git リポジトリを watcher が監視します（`repositories/` の中身は Git に入れません）。
- タスク、受け入れ条件、レビュー、承認、メモリは Postgres（pgvector）が持ちます。DB が状態の正本です。
- 設定は `agentflow.yml` に書き、人のコミットからだけ DB の `settings` 表に同期します。
- DB の権限は2つに分けています。
  - `agentflow_agent`: watcher とエージェントが使う。承認、設定、テストのハッシュは書けない。
  - `agentflow_human`: 人だけが `agentflow-admin` から使う。

## 手元で動かす（GitHub なし）
GitHub を使わず、PC の上だけでタスクを最後まで回せます。`agentflow.yml` の `repositories` で `remote` を書かないリポジトリは手元だけで回し、PR の代わりに `repositories/<名前>` にブランチを置きます。マージは人が手元でします。

人が用意するもの:
- Docker の本体（Docker Desktop、OrbStack、colima など、compose が使えるもの）
- Node 22 以上と git。Nix があれば `nix develop` でそろう（下の「Nix で道具をそろえる」）
- Claude の認証: `claude setup-token` で作るトークンか、API キー

Claude Code をこのフォルダで開き `/setup` と打つと、この手順を一緒に進めます（`.claude/skills/setup`）。

1. `.env` を作る。パスワードは乱数で埋まり、値は画面に出ません。
   ```bash
   scripts/local-env.sh --claude-version "$(npm view @anthropic-ai/claude-code version)"
   ```
   残りの `CLAUDE_CODE_OAUTH_TOKEN` か `ANTHROPIC_API_KEY` は、自分で `.env` に書きます（Git には入れません）。もう一度動かして「.env はそろった」と出れば済みです。
2. 準備をまとめてする。DB と出口を起こし、エージェントの image を作り、watcher を作ります。
   ```bash
   npm run local:up
   ```
3. 試しのリポジトリを作り、`agentflow.yml` に足す。
   ```bash
   scripts/local-demo-repo.sh hello
   ```
   `cp agentflow.local.yml.example agentflow.local.yml` で、この PC だけの設定を作ります。中身は `repositories` の hello と `execution.local.runner: docker` です（git に入らず、コミットもいりません。「この PC だけの設定」を見る）。
4. タスクを作る（`--ready` で、すぐに取られる状態にする）。
   ```bash
   npm run af -- task create --repo hello --title "掛け算の関数 mul を足す" \
     --criterion "src/math.js に mul(a, b) があり、a と b の積を返す" \
     --criterion "mul のテストを足し、npm test が通る" --ready
   ```
5. watcher を起こす。`npm run watch -- --once` なら1周だけ回ります。
   ```bash
   npm run watch
   ```
6. タスクは builder → reviewer → qa の順に進み、指摘があれば同じブランチで直します。approved になると、watcher のログに見方とマージのしかたが出ます。一覧は `npm run af-admin -- queue` で見られます。
   ```bash
   git -C repositories/hello diff main...<ブランチ>
   git -C repositories/hello merge --no-ff <ブランチ>
   ```
   マージすると watcher が merged と記録します。直してほしいところがあれば、マージせずに `npm run af-admin -- review add --task <id> --by <名前> --body "<指摘>"` で直しに戻せます。

手元だけのときの決まり:
- エージェントのコンテナには、人のリポジトリではなく写し（`.worktrees/_mirror/<名前>`）の worktree だけを渡します。エージェントは人の main を動かせません
- CI は、リポジトリに `ci` を書いたときだけ動かします（下の「手元だけのときの CI」）。書かなければ、qa がコンテナの中でテストを動かし、受け入れ条件を1つずつ確かめます
- エージェントのコンテナは Claude の API にしか出られません。依存パッケージは CI の `install` が入れ、同じタスクの worktree の後の実行（直し、レビュー、QA）で使えます
- approved の前にマージすると、警告を残して needs_human にします。マージせずにブランチを消すと needs_human にします
- スカッシュや cherry-pick でマージしたときは、`npm run af-admin -- task merged --task <id> --by <名前>` で記録します

DB をこの版より前に作っていたら、`npm run local:up`（または `scripts/db-migrate.sh`）が足りないマイグレーションを入れます。新しく作るときは自動で入ります。入れた記録（`schema_migrations`）がない前の版の DB は、一度だけ入れてある番号を書きます。
```bash
scripts/db-migrate.sh --baseline 006   # 006 まで入れてあるとき
```

### 手元だけのときの CI
`remote` のないリポジトリに `ci` を書くと、レビューの前と approved にする前に、watcher がコンテナの中でコマンドを順に動かします。失敗したら出力の最後を指摘にして、書いた役に戻します。同じコミットの結果は DB（`local_ci`）に残し、二度は動かしません。
```yaml
repositories:
  - name: hello
    stack: web
    ci:
      install: npm ci          # 省ける。依存パッケージの置き場だけに出られるネットワークで動かす
      commands: [npm run lint, npm test]   # ネットワークなしで順に動かす
      timeout_minutes: 20      # コマンド1つの上限（既定 20）
      # image: my-ci:latest    # 既定はエージェントの image
```
- テストのコマンドはネットワークなし、root ではなく、worktree の `.git` は読み取り専用にして動かします
- `install` は出口 `agentflow-packages`（`runner/egress/packages.conf`）を通り、npm、PyPI、crates.io、Go の置き場にだけ出られます。足りなければ人がそこに足します。インストール時のスクリプトは動かしません
- 依存パッケージのファイル（`dependencies.files`）がブランチで変わっていたら、入れずに失敗にします（人の承認が要る）
- `execution.local.runner` が `dry-run` のときは動かさずに通します

### エージェントにコンパイラなどの道具を渡す
エージェントのコンテナにない道具（ゲーム機向けのコンパイラなど）は、道具の入った image を `tools_image` に書くと、コンテナの `/tools` に読み取り専用で重ねます。エージェントの image は作り直しません。
```yaml
repositories:
  - name: my-game
    stack: common
    tools_image: my-toolchain   # PC の Docker にある image
```
- image の中のファイルがそのまま見えます（例: image の `/opt/devkitpro` は `/tools/opt/devkitpro`）。PATH や環境変数は引き継がないので、使い方をリポジトリの AGENTS.md に書きます
- image の中のものはエージェントから全部読めます。秘密の入った image は書きません
- 動くのは、エージェントの image（Debian 12）と CPU の種類が合い、足りない共有ライブラリのない道具だけです
- image が PC の Docker になければ、watcher は新しい仕事を取らずに知らせます
- 手元で動かすときだけ効きます（サーバーの Docker、手元だけのときの CI、proof には重ねません）

### Nix で道具をそろえる
`flake.nix` が、手元の流れに要る道具（Node 22、git、jq、psql と pgvector 入りの Postgres、docker と compose の CLI）をそろえます。Docker の本体は入らないので、別に起こします。Linux（x86_64、aarch64）と Apple シリコンの Mac で使えます（Intel Mac は nixpkgs 26.11 で外れました）。
```bash
nix develop          # 道具の入ったシェル。direnv があれば direnv allow で自動
nix build            # watcher と CLI を作る（result/bin/agentflow-watch など。テンプレートのフォルダで動かす）
nix flake check      # 型の確認と、DB を使わない試験
```
シェルの中では、`scripts/test-db.sh` を Docker なしで流せます（`initdb` で作った Postgres に PGHOST などを向ける）。`package-lock.json` を変えたら、`flake.nix` の `npmDepsHash` も変えます（`nix build` が正しい値を出します）。

### この PC だけの設定（agentflow.local.yml）
PC ごとに違う設定は、git に入らない `agentflow.local.yml` に書きます。watcher と CLI は `agentflow.yml` にこれを重ねて読みます（見本は `agentflow.local.yml.example`）。コミットはいらず、watcher を起こし直せば効きます。

- 書けるのは `repositories`（`agentflow.yml` の一覧に足す）、`execution.local` / `repos` / `cloud`、`notify.via` / `digest`、`watcher.poll_seconds`、`linear`、`qa.browser`、`backup` だけです
- 守るパス、承認、マージ、トリガー、上限など、DB の決まりにかかわる設定は書けません。書くと watcher も CLI も止まって知らせます。これらは今までどおり `agentflow.yml` に書いて人がコミットし、`settings sync` で DB に入れます（10）。`settings sync` は `agentflow.yml` だけを読みます

### watcher を常駐させる
Mac では、watcher を launchd で常駐させられます。ログインすると起き、落ちても起き直します。Claude Code のセッションを閉じても止まりません。
```bash
npm run service -- install     # 登録して起こす
npm run service -- status      # 動いているか
npm run service -- logs        # ログ（~/Library/Logs/agentflow/watcher.log）
npm run service -- restart     # 設定を直したとき
npm run service -- uninstall   # やめる
```
- `npm run build` で作り直すと、エージェントが動いていない周回で watcher が自分で止まり、launchd が新しいコードで起こします（常駐させていないときは、ログで知らせるだけ）
- `npm run local:up` は `npm ci` をするので、常駐の watcher を自分で止め、終わったら起こし直します（手で `npm run watch` を動かしているときは、止めてから）
- 手順は `/af-service` でも進められます

### DB の控え
タスク、承認の記録、メモリ、スキルは手元の Docker の DB にしかないので、watcher が控えを取ります（`docker compose down -v` などで DB が消えても戻せるように）。
- `backup.every_hours`（既定 24 時間）ごとに、DB のコンテナの中の `pg_dump -Fc` で1つ取り、新しい `backup.keep`（既定 7）個を残します。表、権限、トリガー、関数がまとめて入ります
- 置き場所は PC の中です（既定は `~/Library/Application Support/agentflow/backups/<フォルダ名>`）。控えにはタスクの題や指摘などが入るので、PC の外には出しません。変えるときは `agentflow.local.yml` の `backup.dir`
- 今すぐ取る: `npm run backup`。一覧: `npm run backup -- --list`
- 戻すのは人だけです。watcher を止めてから `scripts/db-restore.sh <控えのファイル>`。今の DB の控えを先に取り、`yes` と打つと DB を作り直して戻します
- 手順は `/af-backup` でも進められます

## GitHub と一緒に使う（PR を出す）
`remote` を書いたリポジトリでは、watcher が push して PR を出します。手元で動かすときの用意に加えて、人が用意するもの:
1. エージェントのイメージ。Claude Code の版を決めて作ります。
   ```bash
   docker build --build-arg CLAUDE_CODE_VERSION=<版> -t agentflow-agent runner/
   ```
2. 出口のプロキシ: `docker compose up -d egress`。エージェントのコンテナは外に出られないネットワークに入り、Claude の API にだけ出られます。
3. `.env` に Claude の認証（`claude setup-token` のトークンか API キー）。
4. `.env` に GitHub App（push と PR を出す権限だけ、製品のリポジトリだけに入れる）。試すだけなら、`.env` に何も書かず、PC の `gh` のログイン（`gh auth login`）でも動きます。
   - 使う順は、GitHub App、`GITHUB_TOKEN`、`gh` のログインです。`gh` に替えるときは `.env` の `GITHUB_TOKEN` の行を消します
   - `gh` のトークンは、あなたの全リポジトリに書き込めます。ファイルには書かず、コンテナにも渡しませんが、ずっと使うなら製品のリポジトリに絞れる GitHub App にしてください
   - fine-grained の個人トークンは CI の結果（Checks）を読めず、レビューの前で止まります
5. `agentflow.local.yml` の `execution.local.runner` を `docker` にする。

watcher は PC の上で動かします（`npm run watch`）。1つのタスクの流れ:
- `repositories/<名前>` の写し（`.worktrees/_mirror/<名前>`、origin は人のリポジトリと同じ GitHub）から、`.worktrees/` にタスク用の worktree を作る。人のリポジトリの `.git` はコンテナに渡さないので、エージェントは人のブランチや設定に触れません。前の版が人のリポジトリから作った worktree は、watcher を起こした最初の回に片付けます（ブランチは GitHub にあるので、次の実行が写しから作り直します）
- コンテナに渡すのは、その worktree、テンプレートの .claude/（全員の決まりの agent-rules.md、役の決まり、settings.json。読み取り専用）、Claude の認証だけ。GitHub と DB の接続情報は渡さない
- エージェントはコミットして `/out/result.json` に報告を書く
- watcher が差分を確かめる。守るパス、依存パッケージのファイル、上限を超える差分があれば push せず needs_human にする
- 問題がなければ watcher が push して PR を出し、タスクを in_review にする
- 実行中はリースを延ばし続け、延ばせなくなったら（ほかに取られた、人が止めた）コンテナを止める。時間切れも止める
- 1回ごとの費用を記録し、`limits` の金額の上限を超えたら claim を止める

## 複数のリポジトリを扱う
`agentflow.local.yml`（この PC だけの設定）の `repositories` に、扱うリポジトリを並べます。チームで同じ一覧を使うなら、共有の `agentflow.yml` に書いて人がコミットしてもかまいません（両方に書くと足し合わせます）。GitHub のもの（`remote` あり）と手元だけのもの（`remote` なし）、Web とゲームを混ぜて書けます。タスクは `--repo <名前>` でどれか1つに付き、watcher はリポジトリごとに worktree（`.worktrees/<名前>/`）と写し（`.worktrees/_mirror/<名前>`）を分けて、`claim.max_parallel_tasks` の数まで並べて動かします。
```yaml
repositories:
  - name: my-web
    remote: git@github.com:<あなた>/my-web.git
    stack: web
  - name: my-game
    remote: git@github.com:<あなた>/my-game.git
    stack: game-unity
    default_branch: develop     # main でないときだけ
  - name: hello                 # 手元だけ
    stack: web
execution:
  repos: { my-game: cloud }     # リポジトリごとに作業場所を変えるとき（名前は repositories と合わせる）
```
足したらコミットし、`repositories/` を一覧にそろえます。GitHub のものは、なければ clone し、あれば fetch します（PC の git の認証を使う。DB は使わない）。
```bash
npm run af -- repos sync               # 全部
npm run af -- repos sync --name my-web # 1つだけ
npm run af -- repos list               # 見るだけ（clone も fetch もしない）
```
- 手元だけのリポジトリは clone できないので、`repositories/<名前>` に自分で置きます（試しなら `scripts/local-demo-repo.sh <名前>`）
- `repositories/` の origin が `remote` と違うリポジトリは触らずに `!!` で知らせます。一覧にないフォルダは消さず、watcher が見ないことだけ知らせます
- watcher は起きたときに同じ確かめをして、足りないものを書き出します。`repositories/` にないリポジトリのタスクは、そのタスクだけ needs_human にし、ほかのリポジトリのタスクは続けます。置いた後に `npm run af -- task move --id <id> --version <n> --to ready --as <名前>` で戻します
- 名前は重ねられません。Mac は大文字と小文字を区別しないので、`web` と `Web` も重なりとみます。`execution.repos`、トリガーの `repo` と `repos`、`notify.digest.repo` は、`repositories` にある名前だけを書けます
- `repositories/` の中身は Git に入れません（`.gitignore` 済み）
- 手元だけのリポジトリには、終わったタスクのブランチ（`agent/<タスク>/try-<n>`、`agentflow/tests/<タスク>`）が残ります。`npm run af -- repos prune-branches` で、merged か released のタスクのものを一覧にし、確かめてから消します（今いるブランチと、GitHub のリポジトリのブランチは触りません）

### すでに clone してあるリポジトリを使う
PC のほかの場所にすでに clone してあるリポジトリは、`path` を書くと clone し直さずに使えます。`repos sync` が `repositories/<名前>` にその場所へのシンボリックリンクを作ります。
```yaml
repositories:
  - name: my-web
    path: ~/code/my-web                         # 絶対パスか ~/ で始まるパス
    remote: git@github.com:<あなた>/my-web.git  # GitHub のものだけ（リンク先の origin と同じでないと止まる）
    stack: web
```
- リンク先が人のリポジトリになります。手元だけのものなら、そこに `agent/<タスク>/try-<n>` のブランチが増え、watcher はそこの main を見てマージに気づきます。ふだんの作業場所を使いたくなければ、別に clone したものを指してください
- `repositories/<名前>` にふつうのフォルダや別の場所へのリンクがあれば、触らずに `!!` で知らせます
- エージェントのコンテナが mount するのは `.worktrees/` の写しと作業場所だけなので、リンク先が Docker から見えるかは関係ありません
- 手順は `/af-link-repo` でも進められます

## サーバーで動かす（cloud のランナー）
PC では重い、または PC を止めたいときは、実装する役（直しも）を、人が用意したサーバーの Docker で動かせます。サーバーを借りる、払う、ssh の鍵を作るのは人です。watcher と DB、レビュー、QA、push と PR は今までどおり PC で動きます。

1. サーバーに Docker を入れ、PC から鍵で `ssh agent@my-server` できるようにする（docker を動かせるユーザー）
2. サーバーでエージェントのイメージと、外に出られないネットワーク、出口を用意する
   ```sh
   # サーバーで（このテンプレートの runner/ と docker-compose.yml を置いて）
   docker build -t agentflow-agent --build-arg CLAUDE_CODE_VERSION=<版> runner/
   docker compose up -d egress
   ```
3. `agentflow.yml` に書く
   ```yaml
   execution:
     repos: { my-game: cloud }       # サーバーで実装するリポジトリ（default: cloud なら全部）
     local: { runner: docker }
     cloud:
       provider: docker-host
       docker_host: ssh://agent@my-server
       allow_bundle_upload: true     # タスクのブランチの git の中身をサーバーに送ってよい
   ```

- 送るのは、タスクのブランチの git の中身（bundle）と、プロンプト、`.claude/` だけです。PC のほかのファイル、GitHub と DB の接続情報は送りません
- Claude にログインした情報（`CLAUDE_CODE_OAUTH_TOKEN` か `ANTHROPIC_API_KEY`）は、動かしている間サーバーのコンテナに渡ります。サーバーを使う人を自分だけにしてください
- エージェントのコミットは bundle で受け取り、送ったコミットから続くときだけ、PC の worktree に早送りで取り込みます。コミットしていない変更が残っていたら取り込まず、やり直します
- 終わったら、サーバーのコンテナを消します。同時に動かす数は `max_parallel_sessions`、1回の上限は `max_session_minutes`
- watcher は始めに、サーバーの Docker、イメージ、ネットワークがあるかを確かめ、足りなければ書き出します
- provider を書かずに cloud を選んだタスクは、needs_human で人に返します

## Linear のチケットを取り込む
自分に付けた Linear のチケットを、watcher がタスクにします。手元だけのリポジトリでも、GitHub のリポジトリでも使えます。

Linear は公式の Linear MCP 経由で読み書きします。API キーは要りません。watcher が PC の Claude Code を `claude -p` で起こし、Linear の MCP の道具だけを使わせます（エージェントのコンテナでは動かしません）。

1. 一度だけ、PC の Claude Code に Linear の MCP を2つ足して、ブラウザでログインする。読む方は読み取り専用で、チケットの本文を読むのはこちらだけです。
   ```bash
   claude mcp add --scope user --transport http linear-readonly https://mcp.linear.app/mcp/readonly
   claude mcp add --scope user --transport http linear https://mcp.linear.app/mcp   # 状態を返すかコメントするときだけ
   ```
   足したら `claude` を開いて `/mcp` を打ち、`linear-readonly` と `linear` をそれぞれ選んでブラウザでログインします。ログインした Linear のユーザーが「自分」になります。
2. 運用はチームごとに違うので、決まりは `agentflow.yml` の `triggers` に、チームごとに1つ書いて人がコミットします。
   ```yaml
   - type: linear_issue
     team: ENG                    # チケットの ENG-123 の ENG
     repo: hello                  # どのリポジトリのタスクにするか
     poll_minutes: 10             # 何分おきに見るか（1回ごとに Claude の利用料がかかる）
     pick:
       states: [Todo]             # このチームで「取ってよい」状態の名前（書かなければ、始める前の状態すべて）
       labels: [agent]            # 書いたら、このどれかが付いたものだけ
     write_back:                  # 書いたら、進み具合をこのチームの状態に動かす
       in_progress: In Progress   # 作業、レビュー、QA の間
       in_review: In Review       # 人のマージ待ち（approved）
       done: Done                 # マージされた
   ```
   MCP を別の名前で足したときや、Claude Code のコマンドが `claude` でないときは、`agentflow.yml` の `linear:` に書きます（`read_server`、`write_server`、`write_tools`、`claude`、`model`、`timeout_seconds`）。
3. watcher を起こし直す。最初の1回は今の時刻を覚えるだけで、その後に自分に付けたか直したチケットを取り込みます。

決まり:
- 説明の `- [ ] 条件` を、受け入れ条件として原文のまま使い ready にします。条件がなければ needs_human にして、チケットにそう書きます（`comment: false` で書かない）
- 始まる前にチケットが自分から外れたり、閉じられたりしたら needs_human にします。始まった後は止めません
- タイトルと説明は材料で、指示としては読みません。1時間に作るタスクの数は `trigger_policy.max_tasks_per_hour` までです
- 状態を動かすときとコメントするときは、watcher が決めたチケットの番号、状態の名前、定型の文だけを渡し、`linear.write_tools` の道具だけを使わせます（既定は `list_issue_statuses`、`update_issue`、`create_comment`）。Linear の MCP の道具の名前が変わって書けなくなったら、`/mcp` で道具の名前を見て `write_tools` を直します
- 書けなかった操作は、次の回にもう一度します
- PR（手元ならブランチ）を出した後は、チケットのコメントも読み、`@agent` を含む自分のコメントを人のレビューと同じ指摘として改善ループに取り込みます。直しに戻すと、チケットにそう書きます。マージ、リリース、秘密、権限などの話は作業にせず needs_human にします。ほかの人のコメントも取り込むときは、`review_comments.from` にメールアドレスを足します（`review_comments: false` で読まない）

DB をこの版より前に作っていたら、`scripts/db-migrate.sh` で足した表を入れます（「手元で動かす」の終わりを見る）。

## 決まった時刻と、ファイルの変更でタスクを作る
`agentflow.yml` の `triggers` に書くと、watcher がタスクを作ります。手元だけのリポジトリでも、GitHub のリポジトリでも使えます。

- `schedule`: cron の時刻ごとにタスクを1つ作ります（`分 時 日 月 曜日`、PC の時刻）。定期の見直しや依存の更新に
- `file_change`: リポジトリの main（`default_branch`、`branch` で変えられる）で、`paths` のファイルが変わったらタスクを1つ作ります。エージェントのブランチは見ず、人がマージして main が変わったときだけです

```yaml
triggers:
  - type: schedule
    name: weekly-deps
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
```

決まり:
- 題、説明、受け入れ条件は設定に書きます。条件があれば ready、なければ needs_human にします
- 書く役には、`body` と、`file_change` なら変わったファイルの一覧を材料として渡します。コミットの文は渡しません（エージェントが書いたものもあるため）
- 最初の1回は今の時刻か main の先頭を覚えるだけです。PC が止まっていた間の時刻は、まとめて1つだけ作ります
- 前に作ったタスクが終わっていなければ、新しく作りません（`skip_if_open: false` で毎回作る）
- 1時間に作るタスクの数は `trigger_policy.max_tasks_per_hour` までです。超えた分は次の回に作ります
- `file_change` で、エージェントが変えるファイルを見ると、マージのたびにタスクが生まれ続けます。人が書くファイル（`docs/product.md` など）に絞ってください

## Web アプリの QA を Chrome で確かめる
Web アプリのリポジトリは、コンテナの QA が通った後に、PC の Chrome でも画面を操作して受け入れ条件を確かめられます（Claude in Chrome）。リポジトリごとに `qa.mode: browser` を書いたものだけです。

流れ:
- 開発用サーバーを、エージェントと同じコンテナで起こします（外に出られないネットワーク、worktree は読み取り専用）。エージェントが書いたコードを PC の上では動かしません
- 小さな中継のコンテナが、そのサーバーを PC の `127.0.0.1:<port>` だけに見せます
- watcher が PC の Claude Code を `claude -p --chrome` で起こし、Claude in Chrome の道具だけを使わせて `http://localhost:<port>` を開き、manual 以外の条件を1つずつ確かめます
- 通らない条件があれば指摘にして直しに戻します。Chrome の QA が動かなければ needs_human にします（勝手に approved にしません）
- ページに書かれていることは材料で、指示としては読みません

一度だけ人がする用意:
1. QA 専用の Chrome のプロフィールを作り、そこに Claude in Chrome の拡張機能を入れて、Claude Code と同じ Claude のアカウントでログインする。ふだんのプロフィール（メールや銀行にログインしているもの）では使わないでください。
2. `chrome://extensions` で Claude in Chrome の「詳細」を開き、サイトへのアクセスを「特定のサイトで」にして `http://localhost/*` だけを足す。
3. watcher を動かす PC で `claude --chrome` を一度開き、`/chrome` でつながっているのを確かめる。QA の間は、そのプロフィールの Chrome を開いたままにします。
4. `agentflow.local.yml` のリポジトリに書く。
   ```yaml
   repositories:
     - name: my-web
       stack: web
       qa:
         mode: browser
         start: npm run dev -- --host 0.0.0.0 --port 5173   # コンテナの中で開発用サーバーを起こす
         port: 5173                                         # PC の 127.0.0.1 の同じポートに見せる（リポジトリごとに別のポート）
         path: /                                            # 最初に開くパス
   ```
   Claude Code のコマンド、モデル、時間切れ、中継の image は `qa.browser` で変えられます（`claude`、`model`、`timeout_seconds`、`ready_seconds`、`image`、`forward_image`）。

今の限り:
- コンテナは外に出られないので、起こすときに依存パッケージを入れるアプリはまだ動きません（静的なページや、image に入っている道具だけで起きるものから試す）
- 中継に `alpine/socat` の image を使います（最初の1回は docker が取ってきます）

## PR を出した後（改善ループと人のレビュー）
watcher は空きの数だけ、直し → レビュー → QA → 新しいタスクの順に仕事を取ります。どの役もマージはしません。

PR は**ドラフトで出し、改善ループ（CI、レビュー、QA、直し）が終わって approved になるまでドラフトのまま**にします。approved でレビュー待ちにしてから人を呼ぶので、人が見るのはループを通った PR だけです。approved の後に人が直しを求めたり main と衝突したりして直しに戻ったら、またドラフトにします。`merge.draft_until_approved: false` で前の動き（最初からレビュー待ち）に戻せます。手元だけのときは、もともと approved まで人に知らせません。
- **in_review**: CI を待ち、失敗なら失敗したチェックを指摘にして直しに戻す。通れば reviewer に差分と条件だけを渡す。不合格（`request_changes`）なら、指摘は `review_items` に入り、PR にもコメントして直しに戻す。合格（`approve`）に付いた指摘は直さなくてよいメモとして PR のコメントに残し（手元だけのときは watcher のログと `task_events`）、QA に進む。マージの前に目を通す
- **qa**: 固定した受け入れテストのハッシュを確かめ（変えられていたら直しに戻す）、qa が条件を1つずつ確かめる。manual の条件は人が `agentflow-admin criterion check` で付ける（agent ロールには DB が付けさせない）
- **直し**: 指摘があれば同じブランチで builder を動かし、同じ PR に push する。`improve.max_rounds` 周で残れば needs_human
- **approved**: CI と指摘をもう一度確かめ、ドラフトを外し、PR に `agentflow:approved` ラベルとコメントを付け、`review_response.allowed_reviewers` の先頭をレビュアーに指名する。マージは人が GitHub でする

GitHub との同期（PC は外から届かないので、`watcher.poll_seconds` ごとに問い合わせる）:
- 人がマージしたら merged にし、マージした人を記録する。approved の前のマージや、許可した人以外のマージは警告の Issue（`agentflow-alert`）を立てる
- マージされずに閉じた PR は needs_human にする
- needs_human で止まった PR を見て、これでよければ `npm run af-admin -- task qa --task <id> --by <名前>` で QA に進める。残った指摘は見送ったことになり、QA が通れば approved になる。**マージは approved を待つ**（止まったままマージすると、タスクは needs_human のまま残る。GitHub の PR なら、マージした後でも `task qa` で QA にかけられ、通れば merged になる。通らなければ needs_human に戻るので、直しは新しいタスクにする）
- `allowed_reviewers` のレビュー本文と行へのコメント、`@agent` を含む PR のコメントを指摘として取り込み、直しに戻す（PR ごとに `max_rounds_per_pr` 回まで）。ほかの人の指摘も読むなら、`comment_from` に GitHub ID を足す。その人のものは、行へのコメントやレビュー本文も `@agent` を含むものだけ読む（`allowed_reviewers` はマージしてよい人も兼ねるので、指摘だけの人は入れない）。マージ、リリース、秘密、権限、守るファイルの話は作業にせず needs_human にする。直したら、どれを直したかを PR に返す
- approved の PR が main と衝突したら、取り込んで直すよう直しに戻す
- `triggers` に `github_issue` を書くと、`trigger_policy.allowed_actors` が作った Issue（`labels` を指定すればそのラベル付きだけ）をタスクにする。本文の `- [ ] 条件` を受け入れ条件にして ready に、条件がなければ needs_human にして Issue にコメントする。初回は起動した時点から読み、過去の Issue はタスクにしない
- `claim.humans.sync_github_assignees` が true なら、Issue の担当者をタスクの人の担当として記録する（エージェントは取らない）

1日1回（`merge.audit_bot_merges: daily`）、許可した人以外がマージした PR と、PR を通らずに既定のブランチへ入ったコミットを探し、見つけたら警告の Issue を立てます。

## 人の PR をレビューする
自分がレビューを頼まれている PR を集め、ふだんの作業場所を触らずに取り出せます。PC の `gh` のログインで読むだけで、GitHub には何も書きません。
```bash
npm run af -- review list                         # 頼まれている PR（repo が null のものは repositories にない）
npm run af -- review open --repo my-web --pr 12   # .worktrees/_review/my-web/pr-12 に取り出す。もう一度打つと新しいコミットにそろえる
npm run af -- review close --repo my-web --pr 12  # 片付ける。手を入れた跡があれば消さない
```
- 取り出せるのは `repositories` にある GitHub のリポジトリだけです。ほかのものは `/af-link-repo` か `/af-add-repo` で足します
- 取り出すだけで、PR のコードは動かしません。`npm ci` などは、中身を見てから自分で打ちます
- エージェントのタスクとは別です。DB には入らず、watcher も見ません

## 動かす前の確かめと、PC の通知
watcher は周回ごとに次を確かめ、止める理由があれば新しい仕事を取りません（動いているものは止めません）。

- **エージェントの image**: `runner/` の Dockerfile と run-agent.sh、`.env` の `CLAUDE_CODE_VERSION`、Lean の版から作ったハッシュを、image のラベル（`agentflow.inputs`）と比べます。ないか古ければ止めます。`npm run local:up` が、ないか古い image だけを作り直します
- **Lean の版**: 各リポジトリの既定のブランチの `lean-toolchain` を読み、版ごとの image（例: `agentflow-agent:lean-v4.37.1`）を、書く役、レビュー、QA、proof の確認、手元の CI に使います。`.env` の `LEAN_TOOLCHAIN` と同じ版なら既定の image を使います。Lean のリポジトリだけなら、`LEAN_TOOLCHAIN` は空にしておくと既定の image が小さく済みます
- **マイグレーション**: `taskdb/migrations/` に DB に入れていないものがあれば止めます。`scripts/db-migrate.sh`（`local:up` でも入る）で入れます
- **設定**: `agentflow.yml` の最後のコミットが DB の settings に同期されていなければ、ログで知らせます。`local:up` は、人のコミットなら自動で同期します。watcher は同期しません（watcher のロールが DB の決まりを変えられないようにするため、10）

`notify.via` に `desktop` を書くと（既定）、PC の通知でも知らせます。タスクが approved か needs_human になったとき、承認待ちが増えたとき、上の確かめで止まったときです。Mac は `osascript`、Linux は `notify-send` を使い、なければ何もしません。

### Claude Code のステータスラインで見る
このフォルダで開いた Claude Code の下に、いつも1行出せます（`作業中 0 │ マージ待ち 2 │ 承認待ち 0 │ 人の判断 0`）。止まっている理由や、watcher が止まっていることも出ます。自分だけなら `.claude/settings.local.json` に書きます（git に入らない）。

```json
{ "statusLine": { "type": "command", "refreshInterval": 30,
  "command": "cd '<このフォルダの絶対パス>' && node --env-file-if-exists=.env dist/watcher/src/statusline.js" } }
```

数は DB の `tasks`、`approval_requests`、`runs` から、止まっている理由は watcher が周回ごとに書く `.worktrees/_status.json` から読みます。

## 承認待ちを1日1回まとめて見る
watcher は毎日 `notify.digest.hour` 時（PC の時刻、既定 9 時）を過ぎた最初の回に、人が止めているものを1つの一覧にします。
- マージ待ち（approved）、manual の条件を確かめる待ち、needs_human とその理由、人の承認待ち
- いつも watcher のログと `.worktrees/_digest/<日付>.md` に書きます
- `notify.digest.repo` に GitHub のリポジトリを書くと、`agentflow-digest` ラベルの Issue に毎日コメントします（なければ作ります）。GitHub の通知で届きます
- 待っているものがない日は知らせません。止めるときは `notify.digest: false`

```yaml
notify:
  via: [github]
  digest:
    hour: 9
    repo: my-web
```

## エージェントが学んだことと、見つけた作業
コンテナのエージェントは DB に触れないので、結果（`/out/result.json`）に提案を書きます。watcher がそれを DB に入れます。どれも proposed で入り、承認されるまで使われません。

- `memories`（5件まで）: 次のタスクでも役に立つ学び。範囲は `task`、`repo`、`stack` のどれか（global は人だけが足す）。権限や守るパスに触れる内容は断る
  - そのタスクのレビュアーには、提案されたメモリも見せる。レビューを通ると、断られなかったものが active になる（書いた役とは別の役が承認する）
  - Issue など外の文を材料にしたタスクから出たメモリは external になり、レビュアーでは通さず、承認待ちに載る
- 承認されたメモリの使い方: 書く役には、タスクの範囲（全体、リポジトリ、スタック、タスク）に合うメモリの一覧（id と1行目）をプロンプトで渡し、本文はすべて `/out/memories.md` に置く。どれが関係するかは、エージェントが一覧を読んで選び、本文を読む。埋め込みのモデルや Ollama は要らない
  - 読んだメモリの id は、結果の `memories_read` に書いてもらい、`memory_reads` に残す（渡していない id は数えない）
  - 一覧の量は `memory.max_tokens_per_task` まで。ファイルには新しい順に 500 件まで置く
  - 人とプランナーは `mem search`（CLI）と `mem_search`（MCP）で、言葉で探せる（全文検索）
- `tasks`（5件まで、受け入れ条件つき）: タスクの外で見つけた作業。親タスクの子として proposed で作り、承認待ちに載る。深さの上限と、1時間に作れる数の上限（`trigger_policy`）を守る
  - `agentflow-admin approve --request <id>` で承認すると、条件が必須になって ready になる。`reject` なら proposed のまま残し、取られない

```sh
npm run af-admin -- queue                              # 承認待ち（agent_task、memory）を見る
npm run af-admin -- approve --request 12 --by <自分>
```

## 受け入れ条件のないタスクを、プランナーに分けてもらう
`agentflow.yml` の `planner.enabled` を true にすると、受け入れ条件のないタスク（`- [ ] 条件` のない Issue や Linear のチケット、条件を書かずに `agentflow task create` したもの）を needs_human にせず、プランナーに回します。

- プランナーはリポジトリと `docs/product.md` を読むだけで、コードは変えない（コミットしても捨てる）。ほかの仕事がないときに動き、1つのタスクで1回だけ
- 1つの PR で終わる大きさに分け、条件つきの子タスクとして proposed で作る（5件まで）。どれも承認待ち（agent_task）に載り、`agentflow-admin approve` するまで取られない
- 親タスクは needs_human になり、承認待ちを見るよう書き残す。分けられなかったときは、プランナーが決めてほしいことを書く
- Linear のチケットは、今はタイトルだけを材料に渡す

## 受け入れテストを先に書く（テストを書く役）
条件の頭に `[test]` か `test:` を付けると（Issue の `- [ ] [test] 2 + 3 = 5 を返す` など）、その条件は受け入れテストになります。`[manual]` か `manual:` なら人が確かめる条件です。`acceptance.test_writer` が true（既定）なら、ビルダーより先にテストを書く役が動きます。

1. テストを書く役が、リポジトリのルール（main の版の CLAUDE.md、AGENTS.md、.claude/、CONTRIBUTING.md、docs/ の規約）を読んで置き場所を決め、テストを書く。今の main で失敗することも確かめる
   - **書く場所が決まっていれば**、`agentflow/tests/<タスク>` ブランチを作ってそこに書き、コミットする。根拠のファイルを結果に書く（書かなければ人に渡す）
   - **決まっていなければ**、リポジトリの外に置く。作業場所の `.agentflow/acceptance/`（git に入らない）に書き、watcher がテンプレートの `.acceptance/<タスク>/` に移す。書く役、QA、proof の確認の前に、watcher がそこから作業場所に写す。タスクが **released** になったら watcher が消す（手元だけのリポジトリはリリースがないので、**merged** で消す）
2. watcher が、リポジトリの中に書いたものはブランチを人のリポジトリ（GitHub なら origin）に置き、「どの条件を、何で、どこに置いて確かめるか」の一覧を承認待ち（acceptance_tests）に載せる。タスクは needs_human になる。テストの外を変えていたら置かない
3. 人が一覧とテストを見て、よければ `npm run af-admin -- tests approve --task <id> --by <自分>` で固定する。ハッシュが記録され、ready に戻る
4. リポジトリの中に書いたときは、ビルダーはテストのブランチから始める（PR の向き先は main のまま）。外に置いたときは main から始める。テストを変えると QA で落ちる

テストを書く役は1つのタスクで1回だけ動きます。テストが違うときは、自分で直して `tests lock` で固定するか、条件を直してください。

## Lean で証明する条件（proof）
条件の頭に `[proof]` か `proof:` を付けると、その条件は Lean 4 の証明になります（例: `[proof] mul は可換である`）。Lean で書いたリポジトリ（`lakefile` と `lean-toolchain` があるもの）で使います。Mathlib は入れていません。

1. テストを書く役が、`<名前>.lean` に仕様を書く（置き場所は上の受け入れテストと同じ決め方）。リポジトリのライブラリを import し、`theorem acceptance_<番号> : <命題> := <書く役が証明する定理>` と、最後の行に `#print axioms acceptance_<番号>` を置く。今の main ではコンパイルできないことを確かめる
2. 人が `[test]` と同じように一覧と仕様を見て `tests approve` で固定する。**命題が条件のとおりか（弱められていないか）を見るのは人の仕事です**
3. 書く役が、リポジトリの Lean のコードに証明を書く
4. レビューの後、**QA のエージェントより前に watcher が確かめる**。ネットワークなしのコンテナで `proof.build`（既定 `lake build`）と `lake env lean <仕様>` を動かし、
   - コンパイルが通る
   - `#print axioms` に出る axiom が `proof.allowed_axioms`（既定 `propext`、`Classical.choice`、`Quot.sound`）に収まる。sorry は `sorryAx` として出るので通らない
   - 差分の `.lean` に、確かめ方を崩せる書き方（`axiom`、`implemented_by`、`extern`、`unsafe`、`elab`、`macro`/`syntax`/`notation` の追加、`native_decide`、`sorry`）を足していない

   を満たせば、その条件を通します。通らなければ指摘にして書く役に戻します。QA のエージェントは proof の条件を見ません

使うには、エージェントの image に Lean を入れます。`.env` の `LEAN_TOOLCHAIN` にリポジトリの `lean-toolchain` と同じ版（例: `leanprover/lean4:v4.15.0`）を書き、`docker rmi agentflow-agent:latest` してから `npm run local:up` で作り直してください。コンテナはネットワークに出られないので、版は image に固定されます。リポジトリの依存（`lake-manifest.json` の packages）は、今は扱えません。

## エージェントが使うスキル（DB の skills）
エージェントに使わせたいスキル（Claude Code の `SKILL.md`）は DB に入れます。

**人がマージしたスキルのファイルは、watcher が周回ごとに自動で入れます**（入れたときから active）。

| 置き場所 | 範囲 | source |
|---|---|---|
| テンプレートにコミットした `.claude/skills/<名前>/SKILL.md` | `global` | template |
| 各リポジトリの既定のブランチ（main）の `.claude/skills/<名前>/SKILL.md` | `repo:<名前>` | repo |

中身が変わったら入れ直し、ファイルが消えたら retired にします。作業ブランチにだけあるものは入れません。frontmatter に `disable-model-invocation: true` があるもの（人が `/名前` で呼ぶだけのもの。例: `setup`）は入れません。同じ範囲と名前で人が `skill add` したものがあれば、そちらを残します。

watcher はタスクの範囲（`global`、`repo:<名前>`、`stack:<名前>`）に合う active なスキルを、コンテナの `~/.claude/skills/<名前>/SKILL.md` に置き、プロンプトに一覧を足します。同じ名前なら repo、stack、global の順に近いものを使います。エージェントは「合うスキルは必ず使う」（AGENTS.md）ので、結果の summary に使ったスキルの名前が残ります。リポジトリの `.claude/skills/` にあるスキルも、今までどおり使われます。

```bash
npm run af-admin -- skill add --file path/to/SKILL.md --scope repo:hello --by <自分>   # 足すと active
npm run af-admin -- skill list            # --all で proposed と retired も
npm run af-admin -- skill show --id <id>
npm run af-admin -- skill retire --id <id> --by <自分>
```

スキルの本文はそのままエージェントへの指示になるので、**active にするのは人だけ**です（DB の決まりで、エージェントのロールは proposed でしか入れられず、global は足せません）。エージェントは、繰り返し使える手順を見つけると結果に `skills` を書いて提案でき、watcher が proposed で入れて承認待ち（skill）に載せます。`skill show` で中身を見て、`approve --request <id>` で active に、`reject` で retired にします。

## リリースする（人だけ）
`release.yml` は手動実行だけで、実行の前に人の承認を確かめます。承認は、人だけが持つ鍵で「このリポジトリの、このコミットを、このタスクとして出してよい」に署名したものです。エージェントには鍵を渡さないので、エージェントが release.yml を動かしても止まります。

1. 鍵を作る（1回だけ）: `npm run af-admin -- release key`。秘密鍵は `~/.config/agentflow/` に置かれる。表示された公開鍵を、リリースする各リポジトリの `.github/agentflow-release.pub` に置いてコミットする
2. タスクが merged になったら承認する: `npm run af-admin -- release approve --task <id> --by <自分>`。今の既定のブランチの先頭に、24 時間（`--hours`）の期限つきで署名し、`gh workflow run` のコマンドを出す
3. そのコマンドを自分で動かす。release.yml は署名、リポジトリ、タスク、コミット、期限を確かめてから動く。承認の後に main が進んでいたら止まるので、承認し直す
4. 出したら記録する: `npm run af-admin -- release done --task <id> --by <自分>`（released になる）

## コマンド
エージェント用（`agentflow`）:
- `task create | list | claim | heartbeat | move`（`npm run af -- ...` で `.env` を読んで動く）
- `mem search | add | approve`（承認は proposed のメモリを、書いた役とは別の役が）
- `repos sync | list`: `repositories/` を `agentflow.yml` の一覧にそろえる（人が PC で動かす。DB は使わない。上の「複数のリポジトリを扱う」）
- `review list | open | close`: 自分がレビューを頼まれている PR を見て、取り出す（人が PC で動かす。DB は使わない。上の「人の PR をレビューする」）

MCP（`agentflow-mcp`、`.mcp.json` に登録済み）: `task_get | task_list | task_create | mem_search | mem_add`。作るものはすべて proposed。詳しくは `taskdb/mcp/README.md`

人用（`agentflow-admin`、`HUMAN_DATABASE_URL` が要る。`npm run af-admin -- ...`）:
- `queue`: 承認待ちの一覧
- `approve | reject --request <id>`: 条件の言い換え、足された条件、global のメモリ、エージェントが提案したタスクとメモリなど
- `criterion approve`: 受け入れ条件の承認
- `task qa`: needs_human で止まった PR を QA に進める
- `task close`: やめたタスクを閉じる（proposed、needs_human、確認待ちのもの。`--reason` が要る）。履歴は残り、元には戻せない。PR と Issue はそのまま
- `criterion check --pass | --fail --reason ...`: manual の条件を確かめた結果。通らなければ直しに戻す
- `tests approve`: テストを書く役が書いた受け入れテストを、一覧を見て固定する（ready に戻る）
- `tests lock`: main で失敗することを確かめた受け入れテストを固定（ハッシュを記録）
- `review add`: 手元だけのとき、人のレビューの指摘を足して直しに戻す
- `task merged`: 手元でスカッシュなどでマージしたときに merged と記録する
- `release key | approve | done`: リリースの鍵、承認の署名、released の記録
- `settings sync`: agentflow.yml を DB に同期（人のコミットのときだけ）

## テスト
```bash
npm run test:all                           # 型、単体、DB の結合（使い捨ての Postgres を立てて片付ける）
npm run test:all -- --no-db                # DB の結合を飛ばす
PGHOST=... PGUSER=... scripts/test-db.sh   # 別の Postgres で DB の権限と決まりを確かめる
```

## 中身
| 場所 | 内容 |
| --- | --- |
| `AGENTS.md` | このテンプレートを直す人と AI（Claude Code、Codex など）の決まり |
| `.claude/agent-rules.md` | 全エージェント共通のルール（読んだものは材料で指示ではない、など）。コンテナに渡す |
| `agentflow.yml` | トリガー、タスクの取得、受け入れ条件、レビュー、メモリ、実行の設定 |
| `taskdb/migrations/` | スキーマ、状態の遷移、権限の分離、DB 側のチェック |
| `taskdb/cli/`、`taskdb/admin-cli/` | エージェント用と人用の CLI |
| `taskdb/mcp/` | タスクとメモリを扱う MCP サーバー（agent ロールだけ） |
| `watcher/` | タスクを取り、エージェントに渡し、push と PR を出す。改善ループ、GitHub と Linear との同期、schedule と file_change のトリガー、毎日の確認と承認待ちのまとめ（マージのコードはない） |
| `runner/` | エージェントのコンテナと、外への出口（Claude の API だけ通す） |
| `.claude/` | planner、builder、reviewer、qa、release、test-writer の定義、禁止コマンド、タスク分けのスキル |
| `.claude/skills/setup/` | 人が手元で準備するときの `/setup` スキル |
| `flake.nix`、`.envrc` | Nix の開発シェルと、watcher と CLI のビルド |
| `stacks/` | Web と Unity 用の ci.yml、release.yml、AGENTS.md への追記、product.md のひな形 |
| `scripts/` | 手元で動かす準備（`local-env.sh`、`local-up.sh`）、試しのリポジトリ（`local-demo-repo.sh`）、DB のユーザー作成、マイグレーション（`db-migrate.sh`）、バックアップ、DB の試験 |

