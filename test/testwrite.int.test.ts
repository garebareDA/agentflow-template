// テストを書く役の試験。TEST_AGENT_DATABASE_URL と TEST_HUMAN_DATABASE_URL があるときだけ動く（scripts/test-db.sh）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { parse } from "yaml";
import { validateConfig } from "../taskdb/src/config.js";
import { claimNext, claimTestWrite, createTask, transition, type Task } from "../taskdb/src/tasks.js";
import { lockTests } from "../taskdb/src/testlock.js";
import { lockedTestsBranch, type Deps } from "../watcher/src/build.js";
import { runTestWriter, testsBranch } from "../watcher/src/testwrite.js";
import type { AgentReport, Job, Runner, RunResult } from "../watcher/src/runner.js";

const url = process.env.TEST_AGENT_DATABASE_URL;
const humanUrl = process.env.TEST_HUMAN_DATABASE_URL;
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const sh = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe", env }).toString().trim();

/** テストを書く役の代わり。files を書いてコミットし、report を返す。 */
class FakeWriter implements Runner {
  prompts: string[] = [];
  constructor(private readonly files: Record<string, string>, private readonly report: AgentReport) {}
  async run(job: Job): Promise<RunResult> {
    this.prompts.push(job.prompt);
    for (const [p, body] of Object.entries(this.files)) {
      mkdirSync(join(job.worktree, p, ".."), { recursive: true });
      writeFileSync(join(job.worktree, p), body);
    }
    sh(job.worktree, "add", ".");
    sh(job.worktree, "commit", "-q", "-m", "tests");
    return { exitCode: 0, timedOut: false, stopped: false, costUsd: 0, log: "", report: this.report };
  }
}

/** 手元だけで回すリポジトリ（remote なし）を repositories/ に用意する。 */
function setup(name: string) {
  const root = mkdtempSync(join(tmpdir(), "af-tw-"));
  const human = join(root, "repositories", name);
  mkdirSync(human, { recursive: true });
  sh(human, "init", "-q", "-b", "main");
  writeFileSync(join(human, "README.md"), "hi\n");
  sh(human, "add", ".");
  sh(human, "commit", "-q", "-m", "init");
  const raw = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, any>;
  raw.repositories = [{ name, stack: "web" }];
  raw.execution.local.runner = "docker";
  return { root, human, cfg: validateConfig(raw) };
}

async function readyTask(db: pg.Pool, repo: string, criteria: Array<{ kind: "test" | "checklist"; body: string }>): Promise<Task> {
  const t = await createTask(db, { title: `テストを書く役の試験 ${repo}`, repo, criteria }, "me", 3);
  await transition(db, t.id, t.version, "ready", "me", "test");
  return (await db.query<Task>("select * from tasks where id = $1", [t.id])).rows[0]!;
}

async function claimOwn(db: pg.Pool, id: string): Promise<Task> {
  const seen: string[] = [];
  for (;;) {
    const t = await claimTestWrite(db, 30, seen);
    assert.ok(t, "テストを書く役に渡すタスクが取れない");
    if (t.id === id) return t;
    seen.push(t.id);
  }
}

test("[test] の条件はテストを書く役が先に書き、人が固定するとビルダーがそのブランチから始める", { skip: !url || !humanUrl }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const hdb = new pg.Pool({ connectionString: humanUrl });
  try {
    const name = `tw${Date.now()}`;
    const { root, human, cfg } = setup(name);
    const task = await readyTask(db, name, [
      { kind: "test", body: "[test] 足し算が 2 + 3 = 5 を返す" },
      { kind: "checklist", body: "README に使い方を書く" },
    ]);
    // テストがまだのタスクは、ビルダーには渡らない
    const other = await claimNext(db, "builder", 30, name, { skipUnwrittenTests: true });
    assert.equal(other, null);

    const runner = new FakeWriter({ "tests/acceptance/add.test.js": "assert(add(2, 3) === 5)\n" }, {
      status: "done", summary: "1件書いた",
      tests: [{ idx: 0, path: "tests/acceptance/add.test.js", checks: "add(2, 3) が 5", failed_on_main: true, output: "add is not defined" }],
    });
    const d: Deps = { db, cfg, root, log: () => {}, github: null, runner };
    await runTestWriter(d, await claimOwn(db, task.id));

    assert.match(runner.prompts[0]!, /tests\/acceptance\//);
    const t1 = (await db.query("select status from tasks where id = $1", [task.id])).rows[0];
    assert.equal(t1.status, "needs_human");
    const c = (await db.query("select test_path, failed_on_main, file_hash from acceptance_criteria where task_id = $1 and idx = 0", [task.id])).rows[0];
    assert.deepEqual(c, { test_path: "tests/acceptance/add.test.js", failed_on_main: true, file_hash: null });
    const req = (await db.query("select target, summary, status from approval_requests where task_id = $1 and kind = 'acceptance_tests'", [task.id])).rows[0];
    assert.equal(req.target, testsBranch(task.id));
    assert.match(req.summary, /add\(2, 3\) が 5/);
    // ブランチは人のリポジトリに置かれる
    assert.equal(sh(human, "show", `${testsBranch(task.id)}:tests/acceptance/add.test.js`), "assert(add(2, 3) === 5)");

    // 人が固定する
    const c2 = await hdb.connect();
    try {
      await c2.query("begin");
      const r = await lockTests(c2, task.id, "me", true, (b, p) => execFileSync("git", ["-C", human, "show", `refs/heads/${b}:${p}`]));
      await c2.query("commit");
      assert.equal(r.locked.length, 1);
    } finally {
      c2.release();
    }
    const t2 = (await db.query("select status from tasks where id = $1", [task.id])).rows[0];
    assert.equal(t2.status, "ready");
    const h = (await db.query("select file_hash from acceptance_criteria where task_id = $1 and idx = 0", [task.id])).rows[0];
    assert.match(h.file_hash, /^[0-9a-f]{64}$/);
    assert.equal(await lockedTestsBranch(db, task.id), testsBranch(task.id));
    const b = await claimNext(db, "builder", 30, name, { skipUnwrittenTests: true });
    assert.equal(b?.id, task.id);
  } finally {
    await db.end();
    await hdb.end();
  }
});

test("テストが tests/acceptance/ の外を変えたら、置かずに人に渡す", { skip: !url || !humanUrl }, async () => {
  const db = new pg.Pool({ connectionString: url });
  try {
    const name = `tw${Date.now()}b`;
    const { root, human, cfg } = setup(name);
    const task = await readyTask(db, name, [{ kind: "test", body: "test: ログインできる" }]);
    const runner = new FakeWriter({ "tests/acceptance/login.test.js": "x\n", "src/app.js": "cheat\n" }, {
      status: "done", summary: "",
      tests: [{ idx: 0, path: "tests/acceptance/login.test.js", checks: "ログイン", failed_on_main: true, output: "" }],
    });
    await runTestWriter({ db, cfg, root, log: () => {}, github: null, runner }, await claimOwn(db, task.id));
    const ev = (await db.query("select note from task_events where task_id = $1 and to_status = 'needs_human'", [task.id])).rows[0];
    assert.match(ev.note, /tests\/acceptance\/ の外を変えた: src\/app\.js/);
    assert.equal(sh(human, "branch", "--list", testsBranch(task.id)), "");
    const req = await db.query("select 1 from approval_requests where task_id = $1", [task.id]);
    assert.equal(req.rowCount, 0);
  } finally {
    await db.end();
  }
});
