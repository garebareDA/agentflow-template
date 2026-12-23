-- needs_human で止まった PR を、人が見て「これでよい」と判断したら QA に進められるようにする（af-admin task qa）。
-- それまでは直しに戻すしかなく、直すもののない PR は QA を通せなかった。
insert into status_transitions (from_status, to_status) values ('needs_human', 'qa');

create or replace function af_tasks_guard() returns trigger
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

    -- レビューを飛ばすことになるので、人だけ。QA は必ず通す（merged にできるのは approved の後だけのまま）
    if new.status = 'qa' and old.status = 'needs_human' then
      if not pg_has_role(current_user, 'agentflow_human', 'member') then
        raise exception 'agentflow: needs_human から qa に進められるのは人だけ';
      end if;
      if new.pr_number is null and not new.local_review then
        raise exception 'agentflow: PR（手元だけならブランチ）のないタスクは qa に進められない';
      end if;
    end if;
  end if;

  new.version := old.version + 1;   -- 呼び出し側は where version = <claim 時の値> で書く（6）
  new.updated_at := now();
  return new;
end $$;
