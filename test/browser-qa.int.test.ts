// Web アプリの Chrome の QA（qa.mode: browser）の流れの試験。TEST_AGENT_DATABASE_URL があるときだけ動く。
// 偽の Chrome の QA で、通らなければ直しに戻し、通れば approved、動かなければ人に渡すことをたどる。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { parse } from "yaml";
import { validateConfig } from "../taskdb/src/config.js";
import { createTask, transition, type Task } from "../taskdb/src/tasks.js";
import { runBuilder, type Deps } from "../watcher/src/build.js";
import type { BrowserQa, BrowserResult, BrowserTarget } from "../watcher/src/browser-qa.js";
import type { AgentReport, Job, Runner, RunResult } from "../watcher/src/runner.js";
import { runQa, runReview } from "../watcher/src/stages.js";

const url = process.env.TEST_AGENT_DATABASE_URL;
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const sh = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe", env }).toString().trim();

class WriteRunner implements Runner {
  constructor(private readonly body: string) {}
  async run(job: Job): Promise<RunResult> {
    mkdirSync(join(job.worktree, "src"), { recursive: true });
    writeFileSync(join(job.worktree, "src", "index.html"), this.body);
    sh(job.worktree, "add", ".");
    sh(job.worktree, "commit", "-q", "-m", "work");
    return { exitCode: 0, timedOut: false, stopped: false, costUsd: 0.1, log: "", report: { status: "done", summary: "書いた" } };
  }
}

class ReportRunner implements Runner {
  constructor(private readonly report: AgentReport) {}
  async run(): Promise<RunResult> {
    return { exitCode: 0, timedOut: false, stopped: false, costUsd: 0.05, log: "", report: this.report };
  }
}

/** 偽の Chrome の QA。呼ばれた中身を記録し、決めた答えを返す。 */
class FakeBrowser {
  calls: Array<{ worktree: string; target: BrowserTarget; criteria: Array<{ idx: number; body: string }> }> = [];
  constructor(public answer: BrowserResult | Error) {}
  async run(_id: string, worktree: string, target: BrowserTarget, criteria: Array<{ idx: number; body: string }>) {
    this.calls.push({ worktree, target, criteria });
    if (this.answer instanceof Error) throw this.answer;
    return this.answer;
  }
}

const row = async (db: pg.Pool, id: string) => (await db.query<Task>("select * from tasks where id = $1", [id])).rows[0]!;

test("Chrome の QA: 通らなければ直しに戻し、通れば approved、動かなければ人に渡す", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const root = mkdtempSync(join(tmpdir(), "af-browser-"));
  const name = `web${Date.now().toString(36)}`;
  const human = join(root, "repositories", name);
  mkdirSync(human, { recursive: true });
  sh(human, "init", "-q", "-b", "main");
  writeFileSync(join(human, "README.md"), "hi\n");
  sh(human, "add", ".");
  sh(human, "commit", "-q", "-m", "init");
  const raw = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, any>;
  raw.repositories = [{ name, stack: "web", qa: { mode: "browser", start: "npx serve -l 5173 src", port: 5173 } }];
  raw.execution.local.runner = "docker";
  const cfg = validateConfig(raw);
  const logs: string[] = [];
  const base = { db, cfg, root, log: (s: string) => logs.push(s), github: null };

  const t = await createTask(db, { title: "ボタン", repo: name, criteria: [
    { kind: "checklist", body: "保存ボタンを押すと「保存しました」と出る" },
    { kind: "manual", body: "見た目が好み" },
  ] }, "test", 3);
  let v = (await transition(db, t.id, t.version, "ready", "test")).version;
  await transition(db, t.id, v, "in_progress", "test", "claim", { assignee: "builder", assignee_type: "agent" });

  const toQa = async (body: string) => {
    await runBuilder({ ...base, runner: new WriteRunner(body) } as Deps, await row(db, t.id));
    await runReview({ ...base, runner: new ReportRunner({ status: "done", summary: "", verdict: "approve", items: [] }) } as Deps, await row(db, t.id));
    assert.equal((await row(db, t.id)).status, "qa");
  };
  const qaPass = new ReportRunner({ status: "done", summary: "", passed: [0] });

  // 1. Chrome で通らない → 直しに戻す
  await toQa("<button>保存</button>\n");
  const chrome = new FakeBrowser({ summary: "押しても何も出ない", passed: [], failed: [{ idx: 0, reason: "押しても何も出ない" }] });
  await runQa({ ...base, runner: qaPass, browserQa: chrome as unknown as BrowserQa } as Deps, await row(db, t.id));
  let task = await row(db, t.id);
  assert.equal(task.status, "in_progress");
  assert.equal(chrome.calls.length, 1);
  assert.deepEqual(chrome.calls[0]!.criteria.map((c) => c.idx), [0]);           // manual は Chrome に渡さない
  assert.equal(chrome.calls[0]!.target.port, 5173);
  assert.ok(chrome.calls[0]!.worktree.startsWith(root));
  const items = await db.query<{ body: string }>("select body from review_items where task_id = $1 and source = 'qa'", [t.id]);
  assert.ok(items.rows.some((r) => r.body.includes("Chrome で通らない") && r.body.includes("押しても何も出ない")));

  // 2. 直して、Chrome でも通る → 自動の条件は済み、manual を人が確かめるのを待つ
  await db.query("update tasks set assignee = 'builder', assignee_type = 'agent' where id = $1", [t.id]);
  await toQa("<button onclick=\"alert('保存しました')\">保存</button>\n");
  chrome.answer = { summary: "出た", passed: [0], failed: [] };
  await runQa({ ...base, runner: qaPass, browserQa: chrome as unknown as BrowserQa } as Deps, await row(db, t.id));
  task = await row(db, t.id);
  assert.equal(task.status, "qa");
  assert.equal(task.waiting_human, true);

  // 3. Chrome の QA が動かない → 人に渡す（勝手に approved にしない）
  const t2 = await createTask(db, { title: "一覧", repo: name, criteria: [{ kind: "checklist", body: "一覧が出る" }] }, "test", 3);
  v = (await transition(db, t2.id, t2.version, "ready", "test")).version;
  await transition(db, t2.id, v, "in_progress", "test", "claim", { assignee: "builder", assignee_type: "agent" });
  await runBuilder({ ...base, runner: new WriteRunner("<ul></ul>\n") } as Deps, await row(db, t2.id));
  await runReview({ ...base, runner: new ReportRunner({ status: "done", summary: "", verdict: "approve", items: [] }) } as Deps, await row(db, t2.id));
  const broken = new FakeBrowser(new Error("Chrome がつながっていない"));
  await runQa({ ...base, runner: qaPass, browserQa: broken as unknown as BrowserQa } as Deps, await row(db, t2.id));
  assert.equal((await row(db, t2.id)).status, "needs_human");
  assert.ok(logs.some((l) => l.includes("Chrome がつながっていない")));
  await db.end();
});
