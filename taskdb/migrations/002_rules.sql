-- agentflow: DB 側で守る決まりと、エージェントと人の権限の分離（27）
-- このファイルは守るパス（protected_paths）。変更は人がレビューしてマージする。

alter table tasks add column built_by text;  -- PR を書いた役。レビュアーと同じなら拒否する

-- settings の値を読む ----------------------------------------------------
create function af_setting(path text[], fallback jsonb) returns jsonb
language sql stable as $$
  select coalesce((select value #> path[2:] from settings where key = path[1]), fallback)
$$;

-- タスクの更新: 遷移の許可表、version の自動更新、ready の条件 ------------
create function af_tasks_guard() returns trigger
language plpgsql as $$
begin
  if new.status is distinct from old.status then
    if not exists (select 1 from status_transitions
                    where from_status = old.status and to_status = new.status) then
      raise exception 'agentflow: % から % への遷移は許されていない', old.status, new.status;
    end if;

    if new.status = 'ready' then
      if af_setting(array['acceptance','required'], 'true'::jsonb) = 'true'::jsonb
         and not exists (select 1 from acceptance_criteria where task_id = new.id) then
        raise exception 'agentflow: 受け入れ条件のないタスクは ready にできない';
      end if;
      if exists (select 1 from acceptance_criteria
                  where task_id = new.id and origin = 'rewrite' and approval <> 'approved') then
        raise exception 'agentflow: 書き直し案が人に承認されるまで ready にできない';
      end if;
    end if;

    if new.status = 'merged' and old.status <> 'approved' then
      raise exception 'agentflow: merged にできるのは approved の後だけ';
    end if;
  end if;

  new.version := old.version + 1;   -- 呼び出し側は where version = <claim 時の値> で書く（6）
  new.updated_at := now();
  return new;
end $$;

create trigger tasks_guard before update on tasks
  for each row execute function af_tasks_guard();

-- レビュー: 書いた役は自分の PR を承認できない ----------------------------
create function af_reviews_guard() returns trigger
language plpgsql as $$
declare b text;
begin
  if af_setting(array['review','separate_reviewer'], 'true'::jsonb) = 'true'::jsonb then
    select built_by into b from tasks where id = new.task_id;
    if b is not null and b = new.reviewer then
      raise exception 'agentflow: 書いた役 % は自分の PR をレビューできない', b;
    end if;
  end if;
  return new;
end $$;

create trigger reviews_guard before insert on reviews
  for each row execute function af_reviews_guard();

-- メモリ: active にするのは承認の関数だけ --------------------------------
create function af_memories_guard() returns trigger
language plpgsql as $$
begin
  if new.status = 'active' and (tg_op = 'INSERT' or old.status <> 'active')
     and pg_has_role(current_user, 'agentflow_agent', 'member')
     and not pg_has_role(current_user, 'agentflow_human', 'member') then
    raise exception 'agentflow: メモリを active にするのは承認の手順だけ';
  end if;
  return new;
end $$;

create trigger memories_guard before insert or update on memories
  for each row execute function af_memories_guard();

-- 別の役によるメモリの承認。global と external は人だけ（5、25）
create function af_approve_memory(memory_id text, approver text) returns void
language plpgsql security definer set search_path = public as $$
declare m memories;
begin
  select * into m from memories where id = memory_id for update;
  if not found then raise exception 'agentflow: メモリ % がない', memory_id; end if;
  if m.status <> 'proposed' then raise exception 'agentflow: proposed のメモリだけ承認できる'; end if;
  if m.created_by = approver then raise exception 'agentflow: 書いた役は自分のメモリを承認できない'; end if;
  if (m.scope = 'global' or m.source_kind = 'external')
     and not pg_has_role(session_user, 'agentflow_human', 'member') then
    raise exception 'agentflow: global と external のメモリは人が承認する';
  end if;
  update memories set status = 'active', approved_by = approver where id = memory_id;
  if m.supersedes is not null then
    update memories set status = 'superseded' where id = m.supersedes;
  end if;
end $$;

-- 権限 ------------------------------------------------------------------
-- ログインできるユーザーは scripts/db-init.sh が作り、どちらかのロールに入れる。
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'agentflow_agent') then
    create role agentflow_agent nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'agentflow_human') then
    create role agentflow_human nologin;
  end if;
end $$;

revoke all on all tables in schema public from public;
grant usage on schema public to agentflow_agent, agentflow_human;
grant select on all tables in schema public to agentflow_agent, agentflow_human;
grant usage on all sequences in schema public to agentflow_agent, agentflow_human;

-- エージェント（watcher も含む）: 作業の記録は書けるが、承認、設定、テストのハッシュは書けない
grant insert, update on tasks, task_deps to agentflow_agent;
grant insert on task_events, reviews, review_items, approval_requests, memory_reads, runs to agentflow_agent;
grant update (status, fixed_in) on review_items to agentflow_agent;
grant update (ended_at, outcome) on runs to agentflow_agent;
grant insert (task_id, idx, kind, body, original_body, origin, approval, test_path) on acceptance_criteria to agentflow_agent;
grant update (passed, checked_by, failed_on_main, test_path) on acceptance_criteria to agentflow_agent;
grant insert (id, scope, kind, body, status, supersedes, source_task, source_kind, created_by, expires_at, embedding)
  on memories to agentflow_agent;
grant update (status, expires_at) on memories to agentflow_agent;   -- superseded や retired にするため
grant execute on function af_approve_memory(text, text) to agentflow_agent, agentflow_human;
-- approvals と settings には insert も update も渡さない。

-- 人: すべて書ける
grant insert, update, delete on all tables in schema public to agentflow_human;

-- エージェントが自分で承認を作れないことを、承認の行の中身でも確かめる
create function af_approvals_guard() returns trigger
language plpgsql as $$
begin
  if not pg_has_role(session_user, 'agentflow_human', 'member') then
    raise exception 'agentflow: 承認は人の接続からだけ入れられる';
  end if;
  return new;
end $$;

create trigger approvals_guard before insert or update on approvals
  for each row execute function af_approvals_guard();
create trigger settings_guard before insert or update on settings
  for each row execute function af_approvals_guard();
