-- agentflow: 手元だけのときの CI の結果
-- このファイルは守るパス。変更は人がレビューしてマージする。

-- 同じコミットで二度動かさない（レビューの前と、approved にする前の両方で見るため）
create table local_ci (
  repo       text not null,
  sha        text not null,
  state      text not null check (state in ('success', 'failure')),
  failures   text not null default '',   -- 失敗したコマンドと出力の最後（指摘として書いた役に戻す）
  created_at timestamptz not null default now(),
  primary key (repo, sha)
);

grant select, insert on local_ci to agentflow_agent;
grant select, insert, update, delete on local_ci to agentflow_human;
