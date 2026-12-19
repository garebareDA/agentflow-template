\set ON_ERROR_STOP 1
\i test/db_rules.sql
-- エージェントとして
insert into tasks (id, title, repo) values ('t_a', 'テスト', 'web');
select pg_temp.expect_error($$update tasks set status = 'ready' where id = 't_a'$$, '受け入れ条件なしで ready');
insert into acceptance_criteria (task_id, idx, kind, body, original_body) values ('t_a', 0, 'checklist', '動く', '動く');
update tasks set status = 'ready' where id = 't_a';
select pg_temp.expect_error($$update tasks set status = 'merged' where id = 't_a'$$, 'ready から merged');
select pg_temp.expect_error($$insert into approvals (task_id, kind, approved_by) values ('t_a', 'release', 'garebareDA')$$, 'エージェントが承認を作る');
select pg_temp.expect_error($$insert into settings (key, value) values ('merge', '{"by":"agent"}')$$, 'エージェントが設定を書く');
select pg_temp.expect_error($$update acceptance_criteria set file_hash = 'x' where task_id = 't_a'$$, 'エージェントがテストのハッシュを書く');
select pg_temp.expect_error($$update acceptance_criteria set approval = 'approved' where task_id = 't_a'$$, 'エージェントが条件を承認する');
insert into acceptance_criteria (task_id, idx, kind, body, origin, approval) values ('t_a', 1, 'checklist', 'あいまい', 'rewrite', 'pending');
update tasks set status = 'in_progress', built_by = 'builder' where id = 't_a';
select pg_temp.expect_error($$insert into reviews (task_id, reviewer, verdict) values ('t_a', 'builder', 'approve')$$, '書いた役が自分をレビュー');
insert into reviews (task_id, reviewer, verdict) values ('t_a', 'reviewer', 'approve');
insert into memories (id, scope, kind, body, created_by) values ('m_1', 'repo:web', 'lesson', 'テストは日本語で書く', 'builder');
select pg_temp.expect_error($$update memories set status = 'active' where id = 'm_1'$$, 'メモリを直接 active にする');
select pg_temp.expect_error($$select af_approve_memory('m_1', 'builder')$$, '書いた役が自分のメモリを承認');
select af_approve_memory('m_1', 'reviewer');
insert into memories (id, scope, kind, body, created_by) values ('m_g', 'global', 'convention', '全体の約束', 'builder');
select pg_temp.expect_error($$select af_approve_memory('m_g', 'reviewer')$$, 'エージェントが global のメモリを承認');
select pg_temp.expect_error($$insert into memories (id, scope, kind, body, created_by, status) values ('m_2', 'repo:web', 'fact', 'x', 'builder', 'active')$$, 'active で入れる');
select pg_temp.expect_error($$update tasks set status = 'ready' where id = 't_a' and false; update tasks set status = 'in_review' where id = 't_a'; update tasks set status = 'qa' where id = 't_a'; update tasks set status = 'ready' where id = 't_a'$$, 'qa から ready');
insert into acceptance_criteria (task_id, idx, kind, body, original_body) values ('t_a', 2, 'manual', '見た目が崩れていない', '見た目が崩れていない');
select pg_temp.expect_error($$update acceptance_criteria set passed = true where task_id = 't_a' and idx = 2$$, 'エージェントが manual の条件に合格を付ける');
update acceptance_criteria set passed = true, checked_by = 'qa' where task_id = 't_a' and idx = 0;
insert into alerts (key, kind, body) values ('k1', 'bot_merge', 'x');
select pg_temp.expect_error($$delete from alerts where key = 'k1'$$, 'エージェントが警告を消す');
insert into skills (id, name, description, body, scope, created_by) values ('sk_1', 'lean-proof', 'Lean の証明', '手順', 'repo:web', 'builder');
select pg_temp.expect_error($$insert into skills (id, name, description, body, scope, created_by, status) values ('sk_2', 'x', 'x', 'x', 'repo:web', 'builder', 'active')$$, 'エージェントがスキルを active で入れる');
select pg_temp.expect_error($$insert into skills (id, name, description, body, scope, created_by) values ('sk_3', 'x', 'x', 'x', 'global', 'builder')$$, 'エージェントが global のスキルを足す');
select pg_temp.expect_error($$update skills set status = 'active' where id = 'sk_1'$$, 'エージェントがスキルを active にする');
select pg_temp.expect_error($$insert into skills (id, name, description, body, scope, created_by) values ('sk_4', 'Bad Name', 'x', 'x', 'repo:web', 'builder')$$, 'スキルの名前が不正');
select pg_temp.expect_error($$select af_sync_skill('agent', 'repo:web', 'x', 'x', 'x', 'p', 's')$$, 'エージェントの提案をファイルから入れたことにする');
select pg_temp.expect_error($$select af_sync_skill('template', 'repo:web', 'x', 'x', 'x', 'p', 's')$$, 'template のスキルを global 以外に入れる');
select pg_temp.expect_error($$select af_sync_skill('repo', 'global', 'x', 'x', 'x', 'p', 's')$$, 'repo のスキルを global に入れる');
select pg_temp.expect_error($$set agentflow.skill_sync = 'on'; insert into skills (id, name, description, body, scope, created_by, status) values ('sk_5', 'x', 'x', 'x', 'repo:web', 'builder', 'active')$$, '設定を変えて active で入れる');
select af_sync_skill('repo', 'repo:web', 'fmt', '整形', '手順', '.claude/skills/fmt/SKILL.md', 'a1');
select pg_temp.expect_error($$select 1/(select count(*) - 1 from skills where name = 'fmt' and status = 'active' and source = 'repo')$$, 'ファイルから入れたスキルが active でない');
select af_sync_skill('repo', 'repo:web', 'fmt', '整形', '手順2', '.claude/skills/fmt/SKILL.md', 'a2');
select pg_temp.expect_error($$select 1/(select count(*) - 1 from skills where name = 'fmt' and status = 'retired')$$, '変わったスキルの前の版が retired でない');
select af_retire_synced_skills('repo', 'repo:web', array[]::text[]);
-- 2つの版がどちらも retired になっていれば 0 で割る
select pg_temp.expect_error($$select 1/((select count(*) from skills where name = 'fmt' and status = 'retired') - 2)$$, '消えたスキルが active のまま');
select 'agent checks passed' as result;
