-- agentflow: Linear のチケットからタスクを作り、進み具合をチケットに返す
-- このファイルは守るパス。変更は人がレビューしてマージする。

-- 同じチケットから二度タスクを作らない
create unique index tasks_repo_linear on tasks (repo, source) where source like 'linear#%';

-- タスクと Linear のチケットのつながり。pushed は最後にチケットへ返した段階（in_progress、in_review、done）
create table linear_links (
  task_id    text primary key references tasks (id),
  team       text not null,
  issue_id   text not null,          -- Linear の id（識別子 ENG-123 ではない）
  identifier text not null,
  pushed     text,
  updated_at timestamptz not null default now()
);

grant select, insert, update on linear_links to agentflow_agent;
grant select, insert, update, delete on linear_links to agentflow_human;
