---
name: af-skills
description: エージェントに使わせるスキルを足す、見る、承認する、止めるときに使う（/af-skills）。DB の skills、main の .claude/skills/ からの自動の取り込み、エージェントの提案の承認を扱う。
disable-model-invocation: true
---
# エージェントが使うスキル

人と一緒に、README の「エージェントが使うスキル（DB の skills）」を進める。

## 守ること
- スキルの本文はそのままエージェントへの指示になる。active にするのは人だけ。エージェントの提案を代わりに承認しない
- 承認の前に、本文に権限や手順を緩める文（マージ、push、守るパス、依存、秘密、ネットワーク）がないかを人と一緒に見る
- 人だけが `/名前` で呼ぶスキルには `disable-model-invocation: true` を付ける（エージェントに渡らない）

## 足し方は3つ
1. **リポジトリに置く（おすすめ）**: そのリポジトリの main の `.claude/skills/<名前>/SKILL.md` に置いてマージする。watcher が周回ごとに自動で DB に入れる（範囲 `repo:<名前>`）。変えればそのまま入れ直し、消せば retired
2. **テンプレートに置く**: このテンプレートの `.claude/skills/<名前>/SKILL.md` にコミットする。全部のリポジトリに渡る（範囲 `global`）
3. **コマンドで足す**: `npm run af-admin -- skill add --file <SKILL.md> --scope global|repo:<名前>|stack:<名前> --by <自分>`。stack ごとに渡したいときはこれ

SKILL.md の形:
```markdown
---
name: lake-check              # 英小文字、数字、-（フォルダの名前と同じにする）
description: Lean のリポジトリで、証明を書いた後に確かめるときに使う
---
本文（手順）
```

## 見る、承認する、止める
- 一覧: `npm run af-admin -- skill list`（`--all` で proposed と retired も）。source が `repo` と `template` のものは自動で入れたもの
- 中身: `npm run af-admin -- skill show --id <id>`
- エージェントの提案は `npm run af-admin -- queue` の承認待ち（kind が `skill`）に載る。中身を見せて、人が `approve --request <id> --by <自分>` か `reject --request <id> --by <自分>`
- 止める: `npm run af-admin -- skill retire --id <id> --by <自分>`。自動で入れたものは、ファイルを消すほうがよい（残っていると次の周回で入れ直す）

## うまくいかないとき
- 自動で入らない: main にマージされていない、`description` がない、`disable-model-invocation: true` が付いている、名前が英小文字と `-` でない
- エージェントが使わない: プロンプトの「人が承認したスキル」の一覧に出ているか、`description` がいつ使うかを書いているか
