-- agentflow: メモリの意味検索（memory.search: semantic）
-- このファイルは守るパス。変更は人がレビューしてマージする。

-- 埋め込みの次元はモデルごとに違うので、決めないでおく。どのモデルで作ったかを一緒に残し、
-- 違うモデルの埋め込みとは比べない
alter table memories alter column embedding type vector;
alter table memories add column embedding_model text;

-- watcher が、まだ埋め込みのないメモリ（とモデルを変えたときのメモリ）に埋め込みを付ける
grant update (embedding, embedding_model) on memories to agentflow_agent;
