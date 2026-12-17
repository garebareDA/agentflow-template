-- agentflow: schedule と file_change のトリガー
-- このファイルは守るパス。変更は人がレビューしてマージする。

-- トリガーごとに覚えておく値（schedule は最後に見た時刻、file_change は最後に見たコミット）
create table trigger_state (
  key        text primary key,          -- schedule:<名前>、file_change:<名前>
  value      text not null,
  updated_at timestamptz not null default now()
);

-- タスクの元になった文（トリガーの設定に人が書いた説明や、変わったファイルの一覧）。書く役に材料として渡す
create table task_material (
  task_id text primary key references tasks (id),
  body    text not null
);

-- 同じ時刻、同じコミットから二度タスクを作らない
create unique index tasks_repo_trigger on tasks (repo, source)
  where source like 'schedule#%' or source like 'file_change#%';

grant select, insert, update on trigger_state to agentflow_agent;
grant select, insert, update, delete on trigger_state to agentflow_human;
grant select, insert on task_material to agentflow_agent;
grant select, insert, update, delete on task_material to agentflow_human;
