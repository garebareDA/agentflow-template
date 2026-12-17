-- agentflow: エージェントを動かすための列（docker のランナー）
-- このファイルは守るパス。変更は人がレビューしてマージする。

alter table tasks add column branch text;          -- PR のブランチ。改善ループでは同じブランチに足す
alter table tasks add column base_sha text;        -- 作業を始めた時点の main
alter table runs  add column cost_usd numeric(10, 4);
alter table runs  add column container text;       -- docker のコンテナ名（止めるときに使う）
alter table runs  add column summary text;         -- エージェントの報告（材料として扱う）

grant update (cost_usd, container, summary) on runs to agentflow_agent;
