-- agentflow: メモリは、エージェントが一覧から選んで読む（009 の埋め込みはやめた）
-- このファイルは守るパス。変更は人がレビューしてマージする。

-- watcher が埋め込みを付けることはもうないので、009 で足した書き込みの権限を戻す
revoke update (embedding, embedding_model) on memories from agentflow_agent;
