# taskdb MCP サーバー

エージェントや、人が手元で動かす Claude Code が、CLI の代わりに MCP でタスクとメモリを扱うための stdio サーバーです。
CLI（`taskdb/cli`）と同じ関数を呼び、エージェント用のロール（`AGENT_DATABASE_URL`）だけで動きます。依存パッケージは増やしていません。

## ツール
| 名前 | すること |
| --- | --- |
| `task_get` | タスクと受け入れ条件を読む |
| `task_list` | タスクの一覧。人が担当しているタスクも含む |
| `task_create` | タスクを proposed で作る。条件は agent_added になり、人が承認するまで必須にならない |
| `mem_search` | 承認済みのメモリを探す |
| `mem_add` | メモリを proposed で足す。global は人だけ。権限や守るパスに触れる内容は断る |

状態の遷移、claim、承認、設定、テストの固定、マージはありません。遷移と claim は watcher が、承認は人が `agentflow-admin` でします。

## 範囲を絞る
`AGENTFLOW_TASK_ID` を渡すと、そのタスクだけを扱います。
- 読めるのはそのタスクと子のタスク、そのタスクに関係する範囲（global、repo、stack、task）のメモリ
- 作るタスクはそのタスクの子（`trigger_policy.max_task_depth` まで）
- 足すメモリは task、repo、stack の範囲だけ。元のタスクが Issue など外の材料から来ていれば、メモリは external になり自動では有効にならない

`AGENTFLOW_ROLE` は、作ったものに残す役の名前です（既定は `mcp`）。

## 使い方
ルートの `.mcp.json` に登録してあります（`npm run build` の後、`AGENT_DATABASE_URL` を環境に置いて Claude Code を起動）。
人が手元で planner を動かしてタスクを分けるときに使う想定です。

docker で動かすエージェントのコンテナには DB の接続情報を渡さないので、今はこのサーバーをコンテナの中では使いません。
タスクと条件、メモリは watcher がプロンプトに入れて渡します。
