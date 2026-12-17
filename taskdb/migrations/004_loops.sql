-- agentflow: 改善ループ、人のレビュー対応、GitHub の取り込み、毎日の確認
-- このファイルは守るパス。変更は人がレビューしてマージする。

alter table tasks add column qa_sha text;                          -- QA が通ったときの PR の先頭
alter table tasks add column waiting_human boolean not null default false;  -- manual の条件の確認待ちなど
alter table tasks add column merged_by text;                       -- マージした GitHub ID（watcher が記録）
-- 同じ Issue から二度タスクを作らない（cli や mcp の source は重なってよい）
create unique index tasks_repo_issue on tasks (repo, source) where source like 'github_issue#%';

-- GitHub をどこまで読んだか
create table github_cursor (
  repo  text not null,
  kind  text not null,                 -- issues、audit_commits など
  since timestamptz not null,
  primary key (repo, kind)
);

-- 毎日の仕事（bot のマージの確認など）を最後に動かした時刻
create table jobs (
  name     text primary key,
  last_run timestamptz not null
);

-- 人に知らせる警告。同じものを二度出さない
create table alerts (
  key        text primary key,
  repo       text,
  kind       text not null,            -- bot_merge、direct_push、merged_before_approval など
  body       text not null,
  created_at timestamptz not null default now(),
  issue_url  text
);

grant select on github_cursor, jobs, alerts to agentflow_agent;
grant select, insert, update, delete on github_cursor, jobs, alerts to agentflow_human;
grant insert, update on github_cursor, jobs to agentflow_agent;
grant insert on alerts to agentflow_agent;
grant update (issue_url) on alerts to agentflow_agent;

-- manual の受け入れ条件の合否は人だけが付ける
create function af_criteria_guard() returns trigger
language plpgsql as $$
begin
  if new.kind = 'manual' and new.passed is distinct from old.passed
     and not pg_has_role(session_user, 'agentflow_human', 'member') then
    raise exception 'agentflow: manual の条件の合否は人だけが付ける';
  end if;
  return new;
end $$;

create trigger criteria_guard before update on acceptance_criteria
  for each row execute function af_criteria_guard();
