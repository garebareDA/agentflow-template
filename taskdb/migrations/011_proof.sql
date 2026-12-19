-- agentflow: 受け入れ条件に proof（Lean の証明）を足す
-- このファイルは守るパス。変更は人がレビューしてマージする。
-- proof の条件は、テストを書く役が tests/acceptance/ に Lean の仕様（定理の文）を書き、人が固定する。
-- 書く役が証明を書き、QA の前に watcher が lake でコンパイルして、使った axiom を確かめる。

alter table acceptance_criteria drop constraint acceptance_criteria_kind_check;
alter table acceptance_criteria add constraint acceptance_criteria_kind_check
  check (kind in ('checklist', 'test', 'manual', 'proof'));
