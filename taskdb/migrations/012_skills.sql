-- agentflow: エージェントが使うスキルの一覧（Claude Code の SKILL.md）
-- このファイルは守るパス。変更は人がレビューしてマージする。
-- スキルの本文はそのままエージェントへの指示になるので、active にするのは人だけ。
-- エージェントは結果に書いて proposed で提案できる（global は提案できない）。
-- watcher は、タスクの範囲に合う active なスキルをコンテナの ~/.claude/skills/<名前>/SKILL.md に置く。

create table skills (
  id          text primary key,
  name        text not null check (name ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  description text not null check (length(description) between 1 and 1024),
  body        text not null check (length(body) between 1 and 50000),
  scope       text not null check (scope = 'global' or scope ~ '^(repo|stack):[A-Za-z0-9._-]+$'),
  status      text not null default 'proposed' check (status in ('proposed', 'active', 'retired')),
  source_task text references tasks (id),
  created_by  text not null,
  approved_by text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
-- 同じ範囲で同じ名前の active なスキルは1つだけ
create unique index skills_active_name on skills (scope, name) where status = 'active';

create function af_skills_guard() returns trigger
language plpgsql as $$
begin
  if pg_has_role(current_user, 'agentflow_agent', 'member')
     and not pg_has_role(current_user, 'agentflow_human', 'member') then
    if new.status <> 'proposed' then raise exception 'agentflow: スキルを active にするのは人だけ'; end if;
    if new.scope = 'global' then raise exception 'agentflow: global のスキルは人だけが足す'; end if;
  end if;
  new.updated_at := now();
  return new;
end $$;

create trigger skills_guard before insert or update on skills
  for each row execute function af_skills_guard();

grant select on skills to agentflow_agent, agentflow_human;
grant insert (id, name, description, body, scope, source_task, created_by) on skills to agentflow_agent;
grant insert, update, delete on skills to agentflow_human;
