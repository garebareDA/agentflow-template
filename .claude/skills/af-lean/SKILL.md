---
name: af-lean
description: 受け入れ条件 [proof]（Lean 4 の証明）を使えるようにするときに使う（/af-lean）。Lean のリポジトリの用意、image の Lean の版、試しの証明のタスクと仕様の承認までを進める。
disable-model-invocation: true
---
# Lean の証明の条件を使う

人と一緒に、README の「Lean で証明する条件（proof）」を進める。

## 守ること
- 仕様（定理の文）の承認は人がする。命題が条件の文のとおりで、弱められていないかを人に見てもらう。代わりに `tests approve` を打たない
- Mathlib は使わない前提（コンテナはネットワークに出られず、Mathlib のキャッシュは数 GB）。依存のある Lean のリポジトリはまだ扱えない
- image の作り直しは大きなダウンロードになる（Lean の本体で数百 MB から 1 GB 余り）。テザリングなど通信量を気にする場所なら先に聞く
- `proof:` は共有の `agentflow.yml` にあり、人がコミットする。リポジトリを足すのは `agentflow.local.yml`

## 手順
1. **Lean のリポジトリ**
   - `lakefile.toml`（か `lakefile.lean`）、`lean-toolchain`、`lake-manifest.json` がコミットされているかを見る。`lake-manifest.json` がないと、`lake build` が作って作業場所が汚れ、書く役が通らない
   - `.lake/` が `.gitignore` に入っているかを見る
   - `lake-manifest.json` の `packages` が空であること（依存なし）
   - まだ `agentflow.yml` にないなら `/af-add-repo`（stack は `lean`）
2. **image**
   - watcher は各リポジトリの main の `lean-toolchain` を読み、版ごとの image（`agentflow-agent:lean-<版>`）を使う。`.env` の `LEAN_TOOLCHAIN` と同じ版なら既定の image を使う
   - Lean を使うのが一部のリポジトリだけなら、`.env` の `LEAN_TOOLCHAIN` は空がよい（既定の image が小さい）。書き換えるのは人
   - `npm run local:up` で、要る image を作る（「を作る」と出たものだけ作り直す）。前の版の image が残っていれば、消すか聞かれる
   - ステータスラインか watcher のログに `image ... がない` が出なくなるのを見る
3. **設定**
   - `agentflow.yml` の `proof:` を見る（`build: lake build`、`allowed_axioms: [propext, Classical.choice, Quot.sound]`、`timeout_minutes`）。axiom を足すときは理由を聞く。`sorryAx` は入れられない
4. **試しのタスク**
   - `npm run af -- task create --repo <名前> --title "..." --criterion "[proof] <命題を日本語で>" --ready`
   - テストを書く役が仕様を書く。リポジトリに書く場所の決まりがなければ `.acceptance/<タスク>/` に置かれる
   - 承認待ちになったら、仕様のファイルを人に見せる（`theorem acceptance_<番号> : <命題> := ...` と `#print axioms acceptance_<番号>`）。命題がよければ、人が `npm run af-admin -- tests approve --task <id> --by <自分>` を打つ
   - 書く役が証明し、レビューの後、QA の前に watcher が `lake build` と `lake env lean <仕様>` で確かめる。`proof の確認: 通った` がログに出て approved になる

## うまくいかないとき
- `proof の確認` でコンパイルできない: image の Lean の版とリポジトリの `lean-toolchain` が違う（`npm run local:up`）、`lake build` が通らない
- `#print axioms ... の出力が見つからない`: 仕様の最後の行に `#print axioms acceptance_<番号>` がない
- `確かめ方を崩せる書き方がある`: 差分の `.lean` に `sorry`、`axiom`、`native_decide`、`elab`、`macro`/`syntax`/`notation` などがある。ライブラリで `notation` をふつうに使うリポジトリには、今の決まりは厳しすぎる
