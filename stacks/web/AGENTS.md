## Web のルール（AGENTS.md への追記）
- テストは `npm test`、受け入れテストは `npm run test:acceptance` で流す。
- 画面の変更は、受け入れ条件に合う画面の様子を PR に添える。
- 本番の環境変数や API キーは触らない。必要なら needs_human にする。
