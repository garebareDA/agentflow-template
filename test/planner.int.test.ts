// プランナーの試験。TEST_AGENT_DATABASE_URL があるときだけ動く（scripts/test-db.sh が用意する）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { parse } from "yaml";
import { validateConfig } from "../taskdb/src/config.js";
import { claimPlan, createTask } from "../taskdb/src/tasks.js";
import type { Deps } from "../watcher/src/build.js";
import { runPlanner } from "../watcher/src/plan.js";
import type { AgentReport, Job, Runner, RunResult } from "../watcher/src/runner.js";

const url = process.env.TEST_AGENT_DATABASE_URL;
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const sh = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe", env }).toString().trim();

/** プランナーの代わり。コミットもしてみる（捨てられるはず）。 */
class FakePlanner implements Runner {
  prompts: string[] = [];
  constructor(private readonly report: AgentReport) {}
  async run(job: Job): Promise<RunResult> {
    this.prompts.push(job.prompt);
    writeFileSync(join(job.worktree, "plan.txt"), "x\n");
    sh(job.worktree, "add", ".");
    sh(job.worktree, "commit", "-q", "-m", "plan");
    return { exitCode: 0, timedOut: false, stopped: false, costUsd: 0, log: "", report: this.report };
  }
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "af-plan-"));
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  sh(root, "init", "-q", "--bare", "-b", "main", origin);
  sh(root, "init", "-q", "-b", "main", seed);
  writeFileSync(join(seed, "README.md"), "hi\n");
  sh(seed, "add", ".");
  sh(seed, "commit", "-q", "-m", "init");
  sh(seed, "push", "-q", origin, "main");
  mkdirSync(join(root, "repositories"));
  sh(root, "clone", "-q", origin, join(root, "repositories", "plan"));
  const raw = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, any>;
  raw.repositories = [{ name: "plan", remote: "git@github.com:me/plan.git", stack: "web" }];
  raw.execution.local.runner = "docker";
  raw.planner = { enabled: true };
  return { root, cfg: validateConfig(raw), origin };
}

test("プランナーが条件のないタスクを分け、親は承認待ちを見るよう needs_human にする", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  try {
    const { root, cfg, origin } = setup();
    const parent = await createTask(db, { title: "プランナーの試験: 設定画面を作る", repo: "plan" }, "me", 3);
    const withCriteria = await createTask(db, { title: "プランナーの試験: 条件あり", repo: "plan",
      criteria: [{ kind: "checklist", body: "x" }] }, "me", 3);
    const runner = new FakePlanner({ status: "done", summary: "2つに分けた", tasks: [
      { title: "プランナーの試験: 画面の枠", criteria: ["設定画面が開く"], why: "最初に要る" },
      { title: "プランナーの試験: 保存", criteria: ["保存すると次に開いたときも残る"], why: "" },
    ] });
    const d: Deps = { db, cfg, root, log: () => {}, github: null, runner };

    const claimed = await claimPlan(db, 30, [withCriteria.id]);
    assert.ok(claimed);
    const seen: string[] = [];
    let t = claimed;
    // ほかの試験のタスクが先に来ることがあるので、親が取れるまで外して取り直す
    while (t && t.id !== parent.id) { seen.push(t.id); t = (await claimPlan(db, 30, [withCriteria.id, ...seen]))!; }
    assert.equal(t?.id, parent.id);
    await runPlanner(d, t!);

    assert.match(runner.prompts[0]!, /1つの PR で終わる大きさ/);
    const p = (await db.query("select status from tasks where id = $1", [parent.id])).rows[0];
    assert.equal(p.status, "needs_human");
    const kids = await db.query("select id, status, source from tasks where parent_task = $1 order by created_at", [parent.id]);
    assert.equal(kids.rowCount, 2);
    assert.ok(kids.rows.every((k) => k.status === "proposed" && k.source === `agent#${parent.id}`));
    const reqs = await db.query("select 1 from approval_requests where kind = 'agent_task' and task_id = $1", [parent.id]);
    assert.equal(reqs.rowCount, 2);
    // 同じタスクでプランナーは1回だけ。子タスクは条件つきなので取られない
    const again = await claimPlan(db, 30, [withCriteria.id, ...seen]);
    assert.ok(!again || ![parent.id, ...kids.rows.map((k) => k.id)].includes(again.id));
    // プランナーのコミットは捨てられ、push もされない
    assert.equal(sh(root, "--git-dir", origin, "branch", "--list", "agentflow/plan/*"), "");
  } finally {
    await db.end();
  }
});

test("プランナーが分けられなければ、問いを付けて needs_human にする", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  try {
    const { root, cfg } = setup();
    const parent = await createTask(db, { title: "プランナーの試験: 何か", repo: "plan" }, "me", 3);
    const runner = new FakePlanner({ status: "needs_human", summary: "範囲外", question: "対象の画面はどれ？" });
    const d: Deps = { db, cfg, root, log: () => {}, github: null, runner };
    await runPlanner(d, { ...parent, version: (await db.query("select version from tasks where id = $1", [parent.id])).rows[0].version });
    const ev = await db.query("select note from task_events where task_id = $1 and to_status = 'needs_human'", [parent.id]);
    assert.match(ev.rows[0].note, /対象の画面はどれ？/);
  } finally {
    await db.end();
  }
});
