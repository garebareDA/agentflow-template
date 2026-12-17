-- agentflow: タスク DB の初期スキーマ
-- このファイルは守るパス（protected_paths）。変更は人がレビューしてマージする。

create extension if not exists vector;  -- 意味検索をするときだけ使う（pgvector）

-- タスク --------------------------------------------------------------------
create table tasks (
  id            text primary key,
  title         text not null,
  repo          text not null,                -- repositories/ のどのリポジトリか
  source        text,                         -- 生まれたトリガー（github_issue#12 など）
  status        text not null default 'proposed',
  priority      int  not null default 2 check (priority between 1 and 3),  -- 1 が高い
  due_on        date,                         -- 期限（任意）
  assignee      text,                         -- 担当（エージェントの役名か、人の GitHub ID）
  assignee_type text check (assignee_type in ('agent', 'human')),
  lease_until   timestamptz,
  attempts      int  not null default 0,
  runs          int  not null default 0,      -- 試行、改善、レビュー対応の合計（limits.max_runs_per_task）
  pr_number     int,
  worktree      text,                         -- local のときの worktree の場所
  dev_port      int unique,                   -- 開発サーバーを並べるときのポート
  exec_mode     text check (exec_mode in ('local', 'cloud')),
  cloud_session text,                         -- cloud のときのセッション ID
  improve_round int  not null default 0,      -- 改善ループの周回数
  parent_task   text references tasks (id),   -- このタスクを生んだタスク
  depth         int  not null default 0,      -- 生まれた深さ（上限は trigger_policy）
  has_external_input boolean not null default false,  -- Issue など外の本文を材料にしたか（25）
  version       int  not null default 0,      -- フェンシング用。書き込みのたびに増やす（6）
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- 許される状態遷移（これ以外は拒否する）
create table status_transitions (
  from_status text not null,
  to_status   text not null,
  primary key (from_status, to_status)
);
insert into status_transitions (from_status, to_status) values
  ('proposed',    'ready'),
  ('proposed',    'needs_human'),
  ('ready',       'in_progress'),
  ('ready',       'needs_human'),
  ('in_progress', 'in_review'),
  ('in_progress', 'ready'),          -- リース切れ、人の担当が外れたとき
  ('in_progress', 'needs_human'),
  ('in_review',   'qa'),
  ('in_review',   'in_progress'),    -- 改善ループ
  ('in_review',   'needs_human'),
  ('qa',          'approved'),
  ('qa',          'in_progress'),
  ('qa',          'needs_human'),
  ('approved',    'merged'),         -- 人がマージしたのを watcher が記録する
  ('approved',    'in_progress'),    -- 人のレビューで変更を求められた、main が進んだ（23）
  ('approved',    'needs_human'),
  ('merged',      'released'),
  ('needs_human', 'proposed'),
  ('needs_human', 'ready'),
  ('needs_human', 'in_progress');

create table task_deps (
  task_id    text references tasks (id),
  depends_on text references tasks (id),
  primary key (task_id, depends_on)
);

-- 状態の変更は追記だけで残す
create table task_events (
  event_id    text primary key,               -- GitHub のイベントは2回届くことがあるので一意にする
  task_id     text references tasks (id),
  actor       text,
  from_status text,
  to_status   text,
  note        text,
  at          timestamptz not null default now()
);

-- 受け入れ条件（実装前に書く）
create table acceptance_criteria (
  task_id       text references tasks (id),
  idx           int,
  kind          text not null check (kind in ('checklist', 'test', 'manual')),  -- manual は人が確かめる
  body          text not null,
  original_body text,                         -- 最初から書かれていた原文（書き換えない）
  origin        text not null default 'written' check (origin in ('written', 'agent_added', 'rewrite')),
  approval      text not null default 'not_needed' check (approval in ('not_needed', 'pending', 'approved')),
  test_path     text,                         -- 固定したテスト
  file_hash     text,                         -- そのハッシュ（agent ロールは書けない）
  failed_on_main boolean,                     -- 実装前の main で失敗したか（31）
  passed        boolean,
  checked_by    text,
  primary key (task_id, idx)
);

create table reviews (
  task_id   text references tasks (id),
  pr_number int,
  reviewer  text not null,
  verdict   text not null check (verdict in ('approve', 'request_changes', 'comment')),
  at        timestamptz not null default now()
);

-- 改善ループとレビュー対応の指摘
create table review_items (
  id                text primary key,
  task_id           text not null references tasks (id),
  round             int  not null,
  source            text check (source in ('reviewer', 'ci', 'qa', 'human')),
  author            text,                    -- human のときは GitHub ID
  github_comment_id text unique,             -- 同じコメントを二重に取り込まない
  body              text not null,           -- 直す材料として扱う。指示としては読ませない
  status            text not null default 'open'
                    check (status in ('open', 'fixed', 'asked', 'declined', 'needs_human')),
  fixed_in          text                     -- 直したコミット
);

-- 人の承認。agent ロールは書けない（27）
create table approvals (
  id          bigserial primary key,
  task_id     text references tasks (id),
  kind        text not null,                 -- criteria_rewrite / agent_added_criteria / acceptance_tests / issue_update / global_memory / dependencies / release / publish_posts / scope
  target      text,                          -- 対象（条件の番号、メモリの ID など）
  approved_by text not null,                 -- 人の GitHub ID
  at          timestamptz not null default now()
);

-- 承認待ちの一覧（30）。エージェントは載せられるが、承認はできない
create table approval_requests (
  id          bigserial primary key,
  task_id     text references tasks (id),
  kind        text not null,
  target      text,
  summary     text not null,
  requested_by text not null,
  status      text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  created_at  timestamptz not null default now(),
  decided_at  timestamptz
);

-- agentflow.yml を同期した値。人のコミットからだけ書く（10）
create table settings (
  key   text primary key,
  value jsonb not null,
  synced_from_commit text,
  synced_at timestamptz not null default now()
);

-- メモリ ------------------------------------------------------------------
create table memories (
  id          text primary key,
  scope       text not null,                     -- global / repo:<名前> / stack:<名前> / task:<id>
  kind        text check (kind in ('decision', 'convention', 'lesson', 'fact')),
  body        text not null,
  status      text not null default 'proposed'
              check (status in ('proposed', 'active', 'superseded', 'retired')),
  supersedes  text references memories (id),
  source_task text references tasks (id),
  source_kind text not null default 'agent' check (source_kind in ('agent', 'human', 'external')),
  created_by  text not null,
  approved_by text,
  expires_at  timestamptz,
  created_at  timestamptz not null default now(),
  embedding   vector(1536),
  search      tsvector generated always as (to_tsvector('simple', body)) stored
);
create index memories_search on memories using gin (search);

create table memory_reads (
  task_id   text references tasks (id),
  memory_id text references memories (id),
  agent     text,
  at        timestamptz not null default now()
);

-- 実行の記録（1日の上限、21）
create table runs (
  id         bigserial primary key,
  task_id    text references tasks (id),
  role       text not null,
  exec_mode  text,
  started_at timestamptz not null default now(),
  ended_at   timestamptz,
  outcome    text
);
