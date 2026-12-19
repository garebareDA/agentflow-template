-- agentflow: 人がマージしたスキルのファイルを、watcher が skills に自動で入れる
-- このファイルは守るパス。変更は人がレビューしてマージする。
--   - template: テンプレートにコミットした .claude/skills/<名前>/SKILL.md（範囲 global）
--   - repo:     各リポジトリの既定のブランチの .claude/skills/<名前>/SKILL.md（範囲 repo:<名前>）
-- どちらも人がコミットかマージしたものなので、入れたときから active にする。
-- 入れられるのは af_sync_skill だけ。エージェントの提案（source = agent）は今までどおり人の承認が要る。

alter table skills add column source text not null default 'agent'
  check (source in ('manual', 'agent', 'repo', 'template'));
alter table skills add column source_path text;
alter table skills add column content_sha text;
update skills set source = 'manual' where created_by not in ('builder', 'reviewer', 'qa', 'test-writer', 'planner');

-- エージェントのロールが入れるのは提案だけ（source は agent のまま）。
-- af_sync_skill は security definer なので、持ち主のロールで動き、この決まりにかからない
create or replace function af_skills_guard() returns trigger
language plpgsql as $$
begin
  if pg_has_role(current_user, 'agentflow_agent', 'member')
     and not pg_has_role(current_user, 'agentflow_human', 'member') then
    if new.status <> 'proposed' then raise exception 'agentflow: スキルを active にするのは人だけ'; end if;
    if new.scope = 'global' then raise exception 'agentflow: global のスキルは人だけが足す'; end if;
    if new.source <> 'agent' then raise exception 'agentflow: エージェントの提案の source は agent'; end if;
  end if;
  new.updated_at := now();
  return new;
end $$;

-- ファイルから入れる。同じ中身ならなにもしない。変わっていれば前のものを retired にして入れ直す。
-- 人が足したもの（manual）が同じ範囲と名前で active なら、そちらを残して入れない。
create function af_sync_skill(p_source text, p_scope text, p_name text, p_description text, p_body text,
                              p_path text, p_sha text) returns text
language plpgsql security definer set search_path = public as $$
declare cur skills;
        had boolean;
begin
  if p_source = 'template' and p_scope <> 'global' then raise exception 'agentflow: template のスキルの範囲は global'; end if;
  if p_source = 'repo' and p_scope !~ '^repo:[A-Za-z0-9._-]+$' then raise exception 'agentflow: repo のスキルの範囲は repo:<名前>'; end if;
  if p_source not in ('template', 'repo') then raise exception 'agentflow: ファイルから入れられるのは template と repo だけ'; end if;
  select * into cur from skills where scope = p_scope and name = p_name and status = 'active' for update;
  had := found;   -- 後の insert で found が変わるので、先に取っておく
  if had and cur.source not in ('template', 'repo') then return 'kept'; end if;
  if had and cur.content_sha = p_sha and cur.source = p_source then return 'same'; end if;
  if had then update skills set status = 'retired' where id = cur.id; end if;
  insert into skills (id, name, description, body, scope, status, source, source_path, content_sha, created_by, approved_by)
    values ('sk_' || substr(md5(random()::text || clock_timestamp()::text), 1, 16), p_name, p_description, p_body, p_scope,
            'active', p_source, p_path, p_sha, 'watcher', 'sync:' || p_source);
  return case when had then 'updated' else 'added' end;
end $$;

-- ファイルから消えたものを retired にする
create function af_retire_synced_skills(p_source text, p_scope text, p_keep text[]) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if p_source not in ('template', 'repo') then raise exception 'agentflow: template と repo だけ'; end if;
  update skills set status = 'retired'
   where source = p_source and scope = p_scope and status = 'active' and not (name = any(p_keep));
  get diagnostics n = row_count;
  return n;
end $$;

revoke all on function af_sync_skill(text, text, text, text, text, text, text) from public;
revoke all on function af_retire_synced_skills(text, text, text[]) from public;
grant execute on function af_sync_skill(text, text, text, text, text, text, text) to agentflow_agent, agentflow_human;
grant execute on function af_retire_synced_skills(text, text, text[]) to agentflow_agent, agentflow_human;
