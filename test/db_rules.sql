-- DB 側の決まりを確かめる。scripts/test-db.sh から af_agent と af_human で流す。
-- 失敗するはずの操作は、失敗したら「ok」を出す。
\set ON_ERROR_STOP 1

create or replace function pg_temp.expect_error(sql text, label text) returns void
language plpgsql as $$
begin
  begin
    execute sql;
  exception when others then
    raise notice 'ok: % (%)', label, sqlerrm;
    return;
  end;
  raise exception 'NG: % が通ってしまった', label;
end $$;
