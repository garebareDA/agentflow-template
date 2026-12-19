---
name: setup
description: 人がこのテンプレートを自分の PC で動かす準備をするときに使う（/setup）。道具の確認、.env、DB と出口、エージェントの image、試しのリポジトリとタスクまでを順に進める。エージェントのタスクの中では使わない。
disable-model-invocation: true
---
# 手元で動かす準備

人と一緒に、README の「手元で動かす（GitHub なし）」を最後まで進める。1つずつ確かめ、できたことと残りを短く伝える。

## 守ること
- `.env` は読まない、表示しない。中の値をチャットに貼ってもらわない。値の確認は `scripts/local-env.sh` と `scripts/local-up.sh` の出力（値は出ない）で見る
- Claude の認証（`CLAUDE_CODE_OAUTH_TOKEN` か `ANTHROPIC_API_KEY`）は、人が自分で `.env` に書く。`claude setup-token` は人に手元で動かしてもらう
- 道具（Nix、Docker、Node）を PC に入れるのは人がする。入れ方を伝えるだけにする
- `agentflow.yml` は人が直してコミットする。直す行を示すだけにする
- マージは人がする

## 手順
1. **道具をそろえる**
   - `command -v nix` があれば Nix を使う。`nix develop`（direnv があれば `direnv allow`）で node 22、git、psql、docker の CLI がそろう。シェルの中かは `echo $AGENTFLOW_NIX` が 1 かで分かる
   - Nix がなければ、`node --version`（22 以上）、`git --version`、`docker compose version` を確かめる
   - どちらでも、Docker の本体は別に要る。`docker info` が通るか確かめる。通らなければ Docker Desktop、OrbStack、colima などを起こしてもらう
2. **.env を作る**
   - `npm view @anthropic-ai/claude-code version` で Claude Code の版を見て、`scripts/local-env.sh --claude-version <版>` を動かす。パスワードは乱数で埋まる
   - 「残り:」と出たものを人にしてもらう（多くは Claude の認証を書くこと）。済んだら、もう一度 `scripts/local-env.sh` を動かし「.env はそろった」と出るのを見る
3. **DB、出口、image、watcher を準備する**
   - `npm run local:up`。止まったら `!!` の行が理由。DB が起きないときは `docker compose logs db` を見る
   - local:up が足りないマイグレーションを入れる。記録のない前の版の DB だと止まるので、入れてある番号を聞いて `scripts/db-migrate.sh --baseline <番号>` を一度だけ動かしてもらう
4. **試しのリポジトリを作る**
   - `scripts/local-demo-repo.sh hello`
   - `agentflow.yml` の `repositories` に `- { name: hello, stack: web }` を足し、`execution.local.runner` を `docker` にして、コミットしてもらう
5. **タスクを1つ回す**
   - README の例のとおり `npm run af -- task create --repo hello ... --ready`
   - `npm run watch -- --once` で1周、または `npm run watch` で回し続ける。進み具合は `npm run af-admin -- queue`
   - approved になったら、watcher のログに出る `git -C repositories/hello diff ...` で人に見てもらう。マージは人がする

6. **自分のリポジトリを足すなら（いくつでも）**
   - 扱うリポジトリの名前、GitHub の URL（手元だけなら不要）、stack（web か game-unity）を聞き、README の「複数のリポジトリを扱う」の形で `agentflow.yml` の `repositories` に書く行を示す。人がコミットする
   - `npm run af -- repos sync` で GitHub のものを `repositories/` に clone してもらう（PC の git の認証を使う。ssh の鍵のパスフレーズは人が打つ）。手元だけのものは人が `repositories/<名前>` に置く
   - 確かめる: `npm run af -- repos list` がすべて `ok` で、`!!` がない

7. **Linear を使うなら（任意）**
   - API キーは使わない。人に一度だけ、README の「Linear のチケットを取り込む」の `claude mcp add` の2行を打ってもらい、`claude` の `/mcp` でブラウザからログインしてもらう（ログインは人がする）
   - 確かめる: `claude mcp list` に `linear-readonly`（と書くなら `linear`）が出て、つながっていること
   - チームの運用を聞く: チームのキー、取ってよい状態の名前、ラベル、進み具合を返す状態の名前。README の「Linear のチケットを取り込む」の形で `agentflow.yml` に書く行を示し、人がコミットする
8. **Web アプリの QA を Chrome でするなら（任意）**
   - 拡張機能の導入、Claude へのログイン、Chrome のプロフィールづくりは人がする。README の「Web アプリの QA を Chrome で確かめる」の 1 から 3 を見せる。ふだんのプロフィールでは使わず、サイトへのアクセスは `http://localhost/*` だけにしてもらう
   - 確かめる: 人に `claude --chrome` を開いて `/chrome` でつながっているかを見てもらう
   - リポジトリの `qa` に書く行（mode、start、port）を示し、人がコミットする

## うまくいかないとき
- `docker` が権限で失敗する: Docker の本体が起きていないか、ユーザーが docker グループにいない
- image が作れない: `CLAUDE_CODE_VERSION` が空か、存在しない版
- タスクが進まない: watcher を起こした後に `agentflow.yml` を直した（起こし直す）、`--repo` の名前が `repositories` にない、または `execution.local.runner` が dry-run のまま（プロンプトを記録するだけ）
- 「repositories/<名前> がない」で needs_human になる: `npm run af -- repos sync`（手元だけなら人が置く）の後、`task move ... --to ready` で戻す
- `repos sync` で `origin が ... と違う`: `repositories/<名前>` に別のリポジトリがある。`agentflow.yml` の `remote` か、そのフォルダを人が直す
- Linear のチケットが取り込まれない: 最初の1回は時刻を覚えるだけ。`poll_minutes` おきにしか見ない。チケットが自分に付いているか、`pick.states` の名前がチームの状態と同じかを見る。`Linear を読めない` と出たら、`claude` の `/mcp` でログインし直してもらう
- Chrome の QA で needs_human になる: Chrome が開いていない、拡張機能がつながっていない（`/chrome`）、`qa.start` でサーバーが起きない（`ready_seconds` を過ぎた）、ポートがほかで使われている
- schedule や file_change でタスクができない: 最初の1回は覚えるだけ。cron は PC の時刻で見る。前のタスクが終わっていないと作らない（`skip_if_open`）。file_change は main に入った変更だけを見る
- 依存パッケージを入れるプロジェクトは、まだ動かない（コンテナは Claude の API にしか出られない）
