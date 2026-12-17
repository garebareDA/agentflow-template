-- 手元だけで回す（GitHub を使わない）ための列。
-- local_review: PR の代わりに、手元のリポジトリにブランチを置いてレビューに回したしるし
-- pushed_sha:   最後に置いた（push した）コミット。人がマージしたかどうかをこれで確かめる
alter table tasks add column local_review boolean not null default false;
alter table tasks add column pushed_sha text;
