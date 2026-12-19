\set ON_ERROR_STOP 1
-- 人として: 承認、設定、global のメモリの承認ができる
insert into approvals (task_id, kind, approved_by) values ('t_a', 'release', 'garebareDA');
insert into settings (key, value) values ('review', '{"separate_reviewer": true}');
update acceptance_criteria set approval = 'approved' where task_id = 't_a' and idx = 1;
select af_approve_memory('m_g', 'garebareDA');
select status, approved_by from memories where id = 'm_g';
update acceptance_criteria set passed = true, checked_by = 'garebareDA' where task_id = 't_a' and idx = 2;
update skills set status = 'active', approved_by = 'garebareDA' where id = 'sk_1';
insert into skills (id, name, description, body, scope, created_by, status) values ('sk_g', 'review', '全体のレビュー', '手順', 'global', 'garebareDA', 'active');
select 'human checks passed' as result;
