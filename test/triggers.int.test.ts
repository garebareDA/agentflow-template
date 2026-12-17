// schedule と file_change のトリガーの試験。TEST_AGENT_DATABASE_URL があるときだけ動く。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { parse } from "yaml";
import { validateConfig } from "../taskdb/src/config.js";
import type { Task } from "../taskdb/src/tasks.js";
import type { Deps } from "../watcher/src/build.js";
import { syncFileChanges, syncSchedules } from "../watcher/src/triggers.js";
import { DryRunner } from "../watcher/src/runner.js";

const url = process.env.TEST_AGENT_DATABASE_URL;
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const sh = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe", env }).toString().trim();

function setup(triggers: Array<Record<string, unknown>>) {
  const root = mkdtempSync(join(tmpdir(), "af-trig-"));
  const human = join(root, "repositories", "trig");
  mkdirSync(join(human, "docs"), { recursive: true });
  sh(human, "init", "-q", "-b", "main");
  writeFileSync(join(human, "docs", "product.md"), "方針\n");
  writeFileSync(join(human, "README.md"), "hi\n");
  sh(human, "add", ".");
  sh(human, "commit", "-q", "-m", "init");
  const raw = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, any>;
  raw.repositories = [{ name: "trig", stack: "web" }];
  raw.triggers = [{ type: "task_created" }, ...triggers];
  return { root, human, cfg: validateConfig(raw) };
}

const commit = (dir: string, file: string, body: string) => {
  writeFileSync(join(dir, file), body);
  sh(dir, "add", ".");
  sh(dir, "commit", "-q", "-m", `change ${file}`);
};

const tasksOf = async (db: pg.Pool, prefix: string) =>
  (await db.query<Task>("select * from tasks where repo = 'trig' and source like $1 order by created_at", [`${prefix}%`])).rows;

test("schedule: 最初は覚えるだけ、時刻が来たら1つ、前のが終わるまで次は作らない", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, cfg } = setup([{ type: "schedule", name: "nightly", cron: "0 3 * * *", repo: "trig", title: "夜の見直し",
    body: "依存の更新がないかを見る", criteria: ["テストが通る"] }]);
  const logs: string[] = [];
  const d: Deps = { db, cfg, root, log: (s) => logs.push(s), github: null, runner: new DryRunner() };

  await syncSchedules(d, new Date("2026-12-18T01:00:00"));
  assert.equal((await tasksOf(db, "schedule#nightly@")).length, 0);
  await syncSchedules(d, new Date("2026-12-18T02:59:00"));
  assert.equal((await tasksOf(db, "schedule#nightly@")).length, 0);

  await syncSchedules(d, new Date("2026-12-18T03:00:30"));
  const made = await tasksOf(db, "schedule#nightly@");
  assert.equal(made.length, 1);
  assert.equal(made[0]!.status, "ready");
  const mat = await db.query<{ body: string }>("select body from task_material where task_id = $1", [made[0]!.id]);
  assert.match(mat.rows[0]!.body, /依存の更新/);

  // 次の日の3時。前のタスクがまだ ready なので作らない
  await syncSchedules(d, new Date("2026-12-19T03:01:00"));
  assert.equal((await tasksOf(db, "schedule#nightly@")).length, 1);
  assert.ok(logs.some((l) => l.includes("終わっていない")));

  // skip_if_open: false なら、前のが残っていても次の時刻で作る
  const loose = setup([{ type: "schedule", name: "hourly", cron: "0 * * * *", repo: "trig", title: "毎時", skip_if_open: false }]);
  const d2: Deps = { ...d, cfg: loose.cfg };
  await syncSchedules(d2, new Date("2026-12-18T00:30:00"));
  await syncSchedules(d2, new Date("2026-12-18T01:00:00"));
  await syncSchedules(d2, new Date("2026-12-18T02:00:00"));
  const hourly = await tasksOf(db, "schedule#hourly@");
  assert.equal(hourly.length, 2);
  assert.ok(hourly.every((t) => t.status === "needs_human"));   // 条件がない
  await db.end();
});

test("file_change: 決めたパスが main で変わったときだけ1つ作る。条件がなければ needs_human", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, human, cfg } = setup([{ type: "file_change", name: "product", paths: ["docs/product.md"], repo: "trig",
    title: "方針の変更に合わせてタスクを見直す" }]);
  const d: Deps = { db, cfg, root, log: () => {}, github: null, runner: new DryRunner() };

  await syncFileChanges(d);                       // 最初は今の先頭を覚えるだけ
  assert.equal((await tasksOf(db, "file_change#product@")).length, 0);

  commit(human, "README.md", "changed\n");        // 関係ないファイル
  await syncFileChanges(d);
  assert.equal((await tasksOf(db, "file_change#product@")).length, 0);

  commit(human, "docs/product.md", "新しい方針\n");
  const head = sh(human, "rev-parse", "main");
  await syncFileChanges(d);
  const made = await tasksOf(db, "file_change#product@");
  assert.equal(made.length, 1);
  assert.equal(made[0]!.source, `file_change#product@${head}`);
  assert.equal(made[0]!.status, "needs_human");
  const mat = await db.query<{ body: string }>("select body from task_material where task_id = $1", [made[0]!.id]);
  assert.match(mat.rows[0]!.body, /docs\/product\.md/);

  // 同じ先頭ではもう作らない
  await syncFileChanges(d);
  assert.equal((await tasksOf(db, "file_change#product@")).length, 1);

  // エージェントのブランチ（main 以外）の変更は見ない
  sh(human, "checkout", "-q", "-b", "agentflow/x");
  commit(human, "docs/product.md", "ブランチの変更\n");
  sh(human, "checkout", "-q", "main");
  await syncFileChanges(d);
  assert.equal((await tasksOf(db, "file_change#product@")).length, 1);
  await db.end();
});
