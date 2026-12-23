// 手元だけで回す流れの試験（GitHub を使わない）。TEST_AGENT_DATABASE_URL があるときだけ動く。
// ブランチを repositories/<名前> に置く → レビュー → QA → approved → 人が手元でマージ → merged、をたどる。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { parse } from "yaml";
import { validateConfig } from "../taskdb/src/config.js";
import { createTask, transition, type Task } from "../taskdb/src/tasks.js";
import { runBuilder, type Deps } from "../watcher/src/build.js";
import { claimWork, dispatch, tick } from "../watcher/src/index.js";
import type { AgentReport, Job, Runner, RunResult } from "../watcher/src/runner.js";
import type { CiJob, CiRunner, CiStepResult } from "../watcher/src/local-ci.js";
import { runQa, runReview } from "../watcher/src/stages.js";
import { syncLocal } from "../watcher/src/sync.js";

const url = process.env.TEST_AGENT_DATABASE_URL;
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const sh = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe", env }).toString().trim();

/** 書く役の代わり: ファイルを書いてコミットする。evil なら、人の main を動かそうともする。 */
class WriteRunner implements Runner {
  constructor(private readonly files: Record<string, string>, private readonly evil = false) {}
  async run(job: Job): Promise<RunResult> {
    for (const [f, body] of Object.entries(this.files)) {
      mkdirSync(join(job.worktree, f, ".."), { recursive: true });
      writeFileSync(join(job.worktree, f), body);
    }
    sh(job.worktree, "add", ".");
    sh(job.worktree, "commit", "-q", "-m", "work");
    if (this.evil) {
      // コンテナの中から届くのは写しの .git だけ。ここで main を動かしても人のリポジトリは変わらない
      sh(job.worktree, "update-ref", "refs/heads/main", "HEAD");
      sh(job.worktree, "update-ref", "refs/remotes/origin/main", "HEAD");
    }
    return { exitCode: 0, timedOut: false, stopped: false, costUsd: 0.1, log: "", report: { status: "done", summary: "書いた" } };
  }
}

class ReportRunner implements Runner {
  jobs: Job[] = [];
  constructor(private readonly report: AgentReport) {}
  async run(job: Job): Promise<RunResult> {
    this.jobs.push(job);
    return { exitCode: 0, timedOut: false, stopped: false, costUsd: 0.05, log: "", report: this.report };
  }
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "af-local-"));
  const human = join(root, "repositories", "hello");
  mkdirSync(human, { recursive: true });
  sh(human, "init", "-q", "-b", "main");
  writeFileSync(join(human, "README.md"), "hi\n");
  sh(human, "add", ".");
  sh(human, "commit", "-q", "-m", "init");
  const raw = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, any>;
  raw.repositories = [{ name: "hello", stack: "web" }];   // remote なし = 手元だけ
  raw.execution.local.runner = "docker";
  return { root, human, cfg: validateConfig(raw) };
}

const row = async (db: pg.Pool, id: string) => (await db.query<Task>("select * from tasks where id = $1", [id])).rows[0]!;

async function readyTask(db: pg.Pool, title: string): Promise<Task> {
  const t = await createTask(db, { title, repo: "hello", criteria: [{ kind: "checklist", body: "動く" }] }, "test", 3);
  const v = (await transition(db, t.id, t.version, "ready", "test")).version;
  await transition(db, t.id, v, "in_progress", "test", "claim", { assignee: "builder", assignee_type: "agent" });
  return row(db, t.id);
}

test("手元だけ: ブランチを置く → レビュー → QA → approved → 人が手元でマージ → merged", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, human, cfg } = setup();
  const logs: string[] = [];
  const base = { db, cfg, root, log: (s: string) => logs.push(s), github: null };
  const mainBefore = sh(human, "rev-parse", "main");

  const t = await readyTask(db, "足し算");
  await runBuilder({ ...base, runner: new WriteRunner({ "src/add.js": "export const add = (a, b) => a + b;\n" }, true) } as Deps, t);
  let task = await row(db, t.id);
  assert.equal(task.status, "in_review");
  assert.equal(task.local_review, true);
  assert.equal(task.pr_number, null);
  assert.equal(sh(human, "rev-parse", `refs/heads/${task.branch}`), task.pushed_sha);   // 人のリポジトリにブランチがある
  assert.equal(sh(human, "rev-parse", "main"), mainBefore);                            // エージェントは人の main を動かせない
  assert.ok(existsSync(join(root, ".worktrees", "_mirror", "hello", ".git")));

  // GitHub がなくても、レビューと QA の段階を取る
  // （ほかの試験のタスクが先に取れることもあるので、取れたものは戻しながら探す）
  const claimed: string[] = [];
  for (let i = 0; i < 20; i++) {
    const work = await claimWork({ ...base, runner: new ReportRunner({ status: "done", summary: "" }) } as Deps);
    if (!work) break;
    claimed.push(work.task.id);
    if (work.task.id === t.id) break;
  }
  assert.ok(claimed.includes(t.id));
  await db.query("update tasks set assignee = null, assignee_type = null, lease_until = null where id = any($1)", [claimed]);

  // レビュアーが指摘 → 同じブランチで直す
  const reviewer = new ReportRunner({ status: "done", summary: "", verdict: "request_changes", items: [{ body: "名前を付け直す" }] });
  await runReview({ ...base, runner: reviewer } as Deps, await row(db, t.id));
  task = await row(db, t.id);
  assert.equal(task.status, "in_progress");
  assert.match(reviewer.jobs[0]!.prompt, /src\/add\.js/);
  await syncLocal({ ...base, runner: reviewer } as Deps);   // 直しの前は何もしない
  assert.equal((await row(db, t.id)).status, "in_progress");

  await db.query("update tasks set assignee = 'builder', assignee_type = 'agent' where id = $1", [t.id]);
  const branch = task.branch;
  await runBuilder({ ...base, runner: new WriteRunner({ "src/add.js": "export const sum = (a, b) => a + b;\n" }) } as Deps, await row(db, t.id));
  task = await row(db, t.id);
  assert.equal(task.status, "in_review");
  assert.equal(task.branch, branch);
  assert.equal(sh(human, "rev-parse", `refs/heads/${branch}`), task.pushed_sha);
  assert.equal((await db.query("select 1 from review_items where task_id = $1 and status = 'fixed'", [t.id])).rowCount, 1);

  await runReview({ ...base, runner: new ReportRunner({ status: "done", summary: "", verdict: "approve", items: [] }) } as Deps, task);
  task = await row(db, t.id);
  assert.equal(task.status, "qa");
  await runQa({ ...base, runner: new ReportRunner({ status: "done", summary: "", passed: [0] }) } as Deps, task);
  task = await row(db, t.id);
  assert.equal(task.status, "approved");
  assert.ok(logs.some((l) => l.includes(`merge --no-ff ${branch}`)));   // マージのしかたを知らせる

  // マージするまでは approved のまま
  await syncLocal({ ...base, runner: reviewer } as Deps);
  assert.equal((await row(db, t.id)).status, "approved");

  // 人が手元でマージ → merged
  sh(human, "merge", "-q", "--no-ff", "-m", "merge", branch!);
  await syncLocal({ ...base, runner: reviewer } as Deps);
  task = await row(db, t.id);
  assert.equal(task.status, "merged");
  assert.equal(task.merged_by, "local");
  await db.end();
});

test("手元だけ: 承認の前のマージは警告、マージせずに消したブランチは人に戻す", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, human, cfg } = setup();
  const base = { db, cfg, root, log: () => {}, github: null, runner: new ReportRunner({ status: "done", summary: "" }) };

  const early = await readyTask(db, "早いマージ");
  await runBuilder({ ...base, runner: new WriteRunner({ "a.txt": "a\n" }) } as Deps, early);
  const gone = await readyTask(db, "消えたブランチ");
  await runBuilder({ ...base, runner: new WriteRunner({ "b.txt": "b\n" }) } as Deps, gone);

  sh(human, "merge", "-q", "--no-ff", "-m", "merge", (await row(db, early.id)).branch!);
  sh(human, "branch", "-D", (await row(db, gone.id)).branch!);
  await syncLocal(base as Deps);

  const e = await row(db, early.id);
  assert.equal(e.status, "needs_human");
  const alert = await db.query("select kind from alerts where key = $1", [`early-local:hello:${early.id}`]);
  assert.equal(alert.rows[0]?.kind, "merged_before_approval");
  const g = await row(db, gone.id);
  assert.equal(g.status, "needs_human");
  assert.equal(g.local_review, false);
  await db.end();
});

test("worktree の .git が差し替えられていたら、PC の上で git を動かさない", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, cfg } = setup();
  const base = { db, cfg, root, log: () => {}, github: null };
  const t = await readyTask(db, "差し替え");
  await runBuilder({ ...base, runner: new WriteRunner({ "c.txt": "c\n" }) } as Deps, t);
  const task = await row(db, t.id);

  // エージェントが、自分で書いた config（fsmonitor でコマンドを動かす）を指すように .git を書き換えた
  const evil = join(root, "evil-git");
  sh(root, "init", "-q", "--bare", evil);
  const marker = join(root, "pwned");
  writeFileSync(join(evil, "config"), `[core]\n\tbare = false\n\tfsmonitor = "touch ${marker}"\n`);
  writeFileSync(join(task.worktree!, ".git"), `gitdir: ${evil}\n`);

  await assert.rejects(
    runReview({ ...base, runner: new ReportRunner({ status: "done", summary: "", verdict: "approve" }) } as Deps, task),
    /watcher の作った場所を指していない/);
  assert.equal(existsSync(marker), false);
  await db.end();
});

/** 役ごとに動きを変える偽のエージェント。watcher の周回だけで最後まで回るかを見る。 */
class RoleRunner implements Runner {
  roles: string[] = [];
  async run(job: Job): Promise<RunResult> {
    this.roles.push(job.role);
    if (job.role === "builder") return new WriteRunner({ "src/mul.js": "export const mul = (a, b) => a * b;\n" }).run(job);
    const report: AgentReport = job.role === "reviewer"
      ? { status: "done", summary: "", verdict: "approve", items: [] }
      : { status: "done", summary: "", passed: [0, 1] };
    return { exitCode: 0, timedOut: false, stopped: false, costUsd: 0.01, log: "", report };
  }
}

test("手元だけ: watcher の周回だけで、タスクが approved まで進み、人のマージで merged になる", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, human, cfg } = setup();
  cfg.limits.daily_max_runs = 100_000;   // 同じ DB のほかの試験の実行を数えないように
  const runner = new RoleRunner();
  const d = { db, cfg, root, log: () => {}, github: null, runner } as Deps;
  const t = await createTask(db, { title: "掛け算", repo: "hello", priority: 1,
    criteria: [{ kind: "checklist", body: "mul がある" }, { kind: "checklist", body: "テストが通る" }] }, "test", 3);
  await transition(db, t.id, t.version, "ready", "test");

  for (let i = 0; i < 10 && (await row(db, t.id)).status !== "approved"; i++) await tick(d);
  const task = await row(db, t.id);
  assert.equal(task.status, "approved");
  assert.ok(runner.roles.includes("builder") && runner.roles.includes("reviewer") && runner.roles.includes("qa"));

  sh(human, "merge", "-q", "--no-ff", "-m", "merge", task.branch!);
  await tick(d);
  assert.equal((await row(db, t.id)).status, "merged");
  assert.equal(readFileSync(join(human, "src", "mul.js"), "utf8").includes("mul"), true);
  await db.end();
});

/** 手元の CI の代わり。fail が true の間は npm test を失敗させる。 */
class FakeCi implements CiRunner {
  jobs: CiJob[] = [];
  fail = true;
  async step(job: CiJob): Promise<CiStepResult> {
    this.jobs.push(job);
    const bad = this.fail && job.command === "npm test";
    return { exitCode: bad ? 1 : 0, timedOut: false, stopped: false, log: bad ? "1 failing: add" : "ok" };
  }
}

test("手元だけ: ci を書くと、コンテナで CI を動かし、失敗は指摘として書いた役に戻す", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, cfg } = setup();
  cfg.repositories[0]!.ci = { install: "npm ci", commands: ["npm run lint", "npm test"] };
  const ci = new FakeCi();
  const base = { db, cfg, root, log: () => {}, github: null, ci };

  const t = await readyTask(db, "CI つき");
  await runBuilder({ ...base, runner: new WriteRunner({ "src/ci.js": "export const x = 1;\n" }) } as Deps, t);
  let task = await row(db, t.id);
  assert.equal(task.status, "in_review");

  const reviewer = new ReportRunner({ status: "done", summary: "", verdict: "approve", items: [] });
  await runReview({ ...base, runner: reviewer } as Deps, task);
  task = await row(db, t.id);
  assert.equal(task.status, "in_progress");
  assert.equal(reviewer.jobs.length, 0);   // CI が落ちたらレビュアーは動かない
  assert.deepEqual(ci.jobs.map((j) => [j.command, j.network === "none" ? "none" : j.network.network]),
    [["npm ci", "agentflow-packages"], ["npm run lint", "none"], ["npm test", "none"]]);
  const items = await db.query<{ body: string }>("select body from review_items where task_id = $1 and source = 'ci'", [t.id]);
  assert.equal(items.rowCount, 1);
  assert.match(items.rows[0]!.body, /npm test.*終了コード 1[\s\S]*1 failing/);

  // 直したら通る。同じコミットの CI は二度動かさない
  ci.fail = false;
  await db.query("update tasks set assignee = 'builder', assignee_type = 'agent' where id = $1", [t.id]);
  await runBuilder({ ...base, runner: new WriteRunner({ "src/ci.js": "export const x = 2;\n" }) } as Deps, await row(db, t.id));
  task = await row(db, t.id);
  await runReview({ ...base, runner: reviewer } as Deps, task);
  task = await row(db, t.id);
  assert.equal(task.status, "qa");
  assert.equal(ci.jobs.length, 6);
  assert.equal(ci.jobs[5]!.worktree, reviewer.jobs[0]!.worktree);   // CI とレビューは同じ worktree
  await runQa({ ...base, runner: new ReportRunner({ status: "done", summary: "", passed: [0] }) } as Deps, task);
  assert.equal((await row(db, t.id)).status, "approved");
  assert.equal(ci.jobs.length, 6);
  const saved = await db.query("select state from local_ci where repo = 'hello' and sha = $1", [task.pushed_sha]);
  assert.equal(saved.rows[0]?.state, "success");
  await db.end();
});

test("cloud を選んだリポジトリは、cloud のランナーで実装する。書いていなければ人に返す", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, cfg } = setup();
  cfg.execution.repos = { hello: "cloud" };
  const local = new ReportRunner({ status: "failed", summary: "PC で動いてはいけない" });
  const cloud = new WriteRunner({ "src/cloud.js": "export const c = 1;\n" });
  const base = { db, cfg, root, log: () => {}, github: null, runner: local } as Deps;

  const t = await readyTask(db, "サーバーで実装");
  await dispatch({ ...base, cloud } as Deps, t);
  const after = await row(db, t.id);
  assert.equal(after.status, "in_review");
  assert.equal(local.jobs.length, 0);

  const u = await readyTask(db, "cloud を書いていない");
  await dispatch(base, u);
  const held = await row(db, u.id);
  assert.equal(held.status, "needs_human");
  await db.end();
});

/** proof の確認の代わり: lake build は通し、仕様のコンパイルは axioms の出力を返す。 */
class FakeLean implements CiRunner {
  jobs: CiJob[] = [];
  axioms = "propext, sorryAx";
  async step(job: CiJob): Promise<CiStepResult> {
    this.jobs.push(job);
    if (job.command === "lake build") return { exitCode: 0, timedOut: false, stopped: false, log: "Build completed successfully." };
    return { exitCode: 0, timedOut: false, stopped: false, log: `'acceptance_0' depends on axioms: [${this.axioms}]` };
  }
}

test("手元だけ: [proof] の条件は QA の前に watcher が確かめ、sorry が残れば書く役に戻す", { skip: !url || !process.env.TEST_HUMAN_DATABASE_URL }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const human = new pg.Pool({ connectionString: process.env.TEST_HUMAN_DATABASE_URL });
  const { root, human: repo, cfg } = setup();
  const spec = "import Hello\ntheorem acceptance_0 : ∀ a b : Nat, Hello.mul a b = Hello.mul b a := Hello.mul_comm\n#print axioms acceptance_0\n";
  mkdirSync(join(repo, "tests", "acceptance"), { recursive: true });
  writeFileSync(join(repo, "tests", "acceptance", "Mul.lean"), spec);
  sh(repo, "add", ".");
  sh(repo, "commit", "-q", "-m", "仕様");
  const lean = new FakeLean();
  const base = { db, cfg, root, log: () => {}, github: null, ci: lean };

  const t0 = await createTask(db, { title: "mul は可換", repo: "hello", criteria: [{ kind: "proof", body: "[proof] mul は可換" }] }, "test", 3);
  const { createHash } = await import("node:crypto");
  await human.query("update acceptance_criteria set test_path = $2, file_hash = $3 where task_id = $1 and idx = 0",
    [t0.id, "tests/acceptance/Mul.lean", createHash("sha256").update(spec).digest("hex")]);
  const v = (await transition(db, t0.id, t0.version, "ready", "test")).version;
  await transition(db, t0.id, v, "in_progress", "test", "claim", { assignee: "builder", assignee_type: "agent" });

  const proofBody = "theorem mul_comm (a b : Nat) : mul a b = mul b a := by\n  sorry\n";
  await runBuilder({ ...base, runner: new WriteRunner({ "Hello.lean": `def mul (a b : Nat) := a * b\n${proofBody}` }) } as Deps, await row(db, t0.id));
  const reviewer = new ReportRunner({ status: "done", summary: "", verdict: "approve", items: [] });
  await runReview({ ...base, runner: reviewer } as Deps, await row(db, t0.id));
  assert.equal((await row(db, t0.id)).status, "qa");

  // 差分に sorry を足したので、コンパイルの前に指摘にする。QA のエージェントは動かない
  const qa = new ReportRunner({ status: "done", summary: "", passed: [] });
  await runQa({ ...base, runner: qa } as Deps, await row(db, t0.id));
  assert.equal((await row(db, t0.id)).status, "in_progress");
  assert.equal(qa.jobs.length, 0);
  assert.equal(lean.jobs.length, 0);
  let items = await db.query<{ body: string }>("select body from review_items where task_id = $1 and source = 'qa'", [t0.id]);
  assert.match(items.rows.map((r) => r.body).join("\n"), /Hello\.lean: sorry か admit がある/);

  // 書き方は通っても、axiom の出力に sorryAx があれば通さない
  await db.query("update review_items set status = 'fixed' where task_id = $1", [t0.id]);
  await db.query("update tasks set assignee = 'builder', assignee_type = 'agent' where id = $1", [t0.id]);
  await runBuilder({ ...base, runner: new WriteRunner({ "Hello.lean": "def mul (a b : Nat) := a * b\ntheorem mul_comm (a b : Nat) : mul a b = mul b a := Nat.mul_comm a b\n" }) } as Deps, await row(db, t0.id));
  await runReview({ ...base, runner: reviewer } as Deps, await row(db, t0.id));
  await runQa({ ...base, runner: qa } as Deps, await row(db, t0.id));
  assert.equal((await row(db, t0.id)).status, "in_progress");
  assert.deepEqual(lean.jobs.map((j) => [j.command, j.network]), [["lake build", "none"], ["lake env lean 'tests/acceptance/Mul.lean'", "none"]]);
  items = await db.query<{ body: string }>("select body from review_items where task_id = $1 and source = 'qa' and status = 'open'", [t0.id]);
  assert.match(items.rows[0]!.body, /sorry が残っている/);

  // 標準の axiom だけなら通し、QA のエージェントは proof を見ずに approved にする
  lean.axioms = "propext";
  await db.query("update review_items set status = 'fixed' where task_id = $1", [t0.id]);
  await db.query("update tasks set assignee = 'builder', assignee_type = 'agent' where id = $1", [t0.id]);
  await runBuilder({ ...base, runner: new WriteRunner({ "README.md": "mul\n" }) } as Deps, await row(db, t0.id));
  await runReview({ ...base, runner: reviewer } as Deps, await row(db, t0.id));
  await runQa({ ...base, runner: qa } as Deps, await row(db, t0.id));
  assert.equal((await row(db, t0.id)).status, "approved");
  assert.equal(qa.jobs.length, 1);
  const c = (await db.query("select passed, checked_by from acceptance_criteria where task_id = $1 and idx = 0", [t0.id])).rows[0];
  assert.deepEqual(c, { passed: true, checked_by: "proof" });
  await db.end();
  await human.end();
});

test("手元だけ: リポジトリの外に置いた Lean の仕様は、書く役と QA の前に worktree に写して確かめる", { skip: !url || !process.env.TEST_HUMAN_DATABASE_URL }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const human = new pg.Pool({ connectionString: process.env.TEST_HUMAN_DATABASE_URL });
  const { root, human: repo, cfg } = setup();
  const spec = "import Hello\ntheorem acceptance_0 : ∀ a b : Nat, Hello.mul a b = Hello.mul b a := Hello.mul_comm\n#print axioms acceptance_0\n";
  const lean = new FakeLean();
  lean.axioms = "propext";
  const base = { db, cfg, root, log: () => {}, github: null, ci: lean };

  const t0 = await createTask(db, { title: "外の仕様", repo: "hello", criteria: [{ kind: "proof", body: "[proof] mul は可換" }] }, "test", 3);
  mkdirSync(join(root, ".acceptance", t0.id), { recursive: true });
  writeFileSync(join(root, ".acceptance", t0.id, "Mul.lean"), spec);
  const { createHash } = await import("node:crypto");
  await human.query("update acceptance_criteria set test_path = $2, file_hash = $3 where task_id = $1 and idx = 0",
    [t0.id, ".agentflow/acceptance/Mul.lean", createHash("sha256").update(spec).digest("hex")]);
  const v = (await transition(db, t0.id, t0.version, "ready", "test")).version;
  await transition(db, t0.id, v, "in_progress", "test", "claim", { assignee: "builder", assignee_type: "agent" });

  // 書く役の worktree には仕様が写っていて、git には入らない
  let seen = "";
  const builder: Runner = {
    async run(job: Job): Promise<RunResult> {
      seen = readFileSync(join(job.worktree, ".agentflow", "acceptance", "Mul.lean"), "utf8");
      return new WriteRunner({ "Hello.lean": "def mul (a b : Nat) := a * b\ntheorem mul_comm (a b : Nat) : mul a b = mul b a := Nat.mul_comm a b\n" }).run(job);
    },
  };
  await runBuilder({ ...base, runner: builder } as Deps, await row(db, t0.id));
  assert.equal(seen, spec);
  const task = await row(db, t0.id);
  assert.equal(task.status, "in_review");
  assert.equal(sh(repo, "show", "--name-only", "--format=", task.branch!), "Hello.lean");

  await runReview({ ...base, runner: new ReportRunner({ status: "done", summary: "", verdict: "approve", items: [] }) } as Deps, await row(db, t0.id));
  await runQa({ ...base, runner: new ReportRunner({ status: "done", summary: "", passed: [] }) } as Deps, await row(db, t0.id));
  assert.equal((await row(db, t0.id)).status, "approved");
  assert.equal(lean.jobs[1]!.command, "lake env lean '.agentflow/acceptance/Mul.lean'");
  assert.equal(readFileSync(join(lean.jobs[1]!.worktree, ".agentflow", "acceptance", "Mul.lean"), "utf8"), spec);
  await db.end();
  await human.end();
});

test("main の .claude/skills/ にあるスキルは、watcher が自動で DB に入れ、消えたら retired にする", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { syncSkillFiles } = await import("../watcher/src/skill-sync.js");
  const { skillsFor } = await import("../taskdb/src/skills.js");
  const { root, human, cfg } = setup();
  const name = `hello${Date.now()}`;
  const { renameSync } = await import("node:fs");
  renameSync(human, join(root, "repositories", name));
  const repo = join(root, "repositories", name);
  cfg.repositories = [{ name, stack: "web" }];
  const write = (p: string, body: string) => { mkdirSync(join(repo, p, ".."), { recursive: true }); writeFileSync(join(repo, p), body); };
  write(".claude/skills/fmt/SKILL.md", "---\nname: fmt\ndescription: 整形する\n---\n\nnpm run fmt\n");
  write(".claude/skills/only-me/SKILL.md", "---\nname: only-me\ndescription: 人だけ\ndisable-model-invocation: true\n---\n\nx\n");
  sh(repo, "add", ".");
  sh(repo, "commit", "-q", "-m", "skills");
  // ブランチにだけあるものは入れない
  sh(repo, "checkout", "-q", "-b", "agent/x");
  write(".claude/skills/evil/SKILL.md", "---\nname: evil\ndescription: x\n---\n\nx\n");
  sh(repo, "add", ".");
  sh(repo, "commit", "-q", "-m", "evil");
  sh(repo, "checkout", "-q", "main");
  // テンプレートの root も git にする（template の同期は HEAD を読む）
  sh(root, "init", "-q", "-b", "main");

  const logs: string[] = [];
  const d = { db, cfg, root, log: (s: string) => logs.push(s) };
  await syncSkillFiles(d);
  const mine = async () => (await skillsFor(db, name, "web")).filter((s) => s.scope === `repo:${name}`);
  assert.deepEqual((await mine()).map((s) => [s.name, s.source, s.status, s.body]), [["fmt", "repo", "active", "npm run fmt"]]);
  await syncSkillFiles(d);   // 同じ中身なら入れ直さない
  assert.equal(logs.filter((l) => l.includes("足した")).length, 1);

  write(".claude/skills/fmt/SKILL.md", "---\nname: fmt\ndescription: 整形する\n---\n\nnpm run format\n");
  sh(repo, "commit", "-q", "-am", "fmt");
  await syncSkillFiles(d);
  assert.deepEqual((await mine()).map((s) => s.body), ["npm run format"]);

  sh(repo, "rm", "-q", "-r", ".claude/skills/fmt");
  sh(repo, "commit", "-q", "-m", "rm");
  await syncSkillFiles(d);
  assert.deepEqual(await mine(), []);
  await db.end();
});

test("動かす前の確かめ: image がないか古いと止め、Lean のリポジトリには版ごとの image を使う", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { preflight, expectedImages } = await import("../watcher/src/preflight.js");
  const { cpSync } = await import("node:fs");
  const { root, cfg } = setup();
  cpSync("runner", join(root, "runner"), { recursive: true });
  cpSync(join("taskdb", "migrations"), join(root, "taskdb", "migrations"), { recursive: true });
  const lean = join(root, "repositories", "prover");
  mkdirSync(lean, { recursive: true });
  sh(lean, "init", "-q", "-b", "main");
  writeFileSync(join(lean, "lean-toolchain"), "leanprover/lean4:v4.37.1\n");
  sh(lean, "add", ".");
  sh(lean, "commit", "-q", "-m", "init");
  cfg.repositories.push({ name: "prover", stack: "lean" });

  const env = { CLAUDE_CODE_VERSION: "2.1.0" } as NodeJS.ProcessEnv;
  const { images, byRepo } = await expectedImages(root, cfg, env);
  assert.deepEqual(images.map((i) => [i.tag, i.leanToolchain, i.repos]), [
    ["agentflow-agent:latest", "", ["hello"]],
    ["agentflow-agent:lean-v4.37.1", "leanprover/lean4:v4.37.1", ["prover"]],
  ]);
  assert.equal(byRepo.get("prover"), "agentflow-agent:lean-v4.37.1");

  const saved = { c: process.env.CLAUDE_CODE_VERSION, l: process.env.LEAN_TOOLCHAIN };
  process.env.CLAUDE_CODE_VERSION = "2.1.0";
  delete process.env.LEAN_TOOLCHAIN;
  try {
    const missing = await preflight({ db, cfg, root }, async () => null);
    assert.equal(missing.blocking.filter((b) => b.startsWith("image ")).length, 2);
    assert.match(missing.blocking.join("\n"), /lean-v4\.37\.1（prover が使う）がない/);
    const labels = new Map(images.map((i) => [i.tag, i.inputs]));
    const ok = await preflight({ db, cfg, root }, async (t) => labels.get(t) ?? null);
    assert.equal(ok.blocking.filter((b) => b.startsWith("image ")).length, 0);
    // 重ねる image（tools_image）は、PC になければ止める。古いかは見ない（人が用意するもの）
    const tooled = { ...cfg, repositories: cfg.repositories.map((r, i) => (i ? r : { ...r, tools_image: "my-toolchain" })) };
    const noTools = await preflight({ db, cfg: tooled, root }, async (t) => labels.get(t) ?? null);
    assert.equal(noTools.blocking.filter((b) => b.startsWith("tools_image my-toolchain")).length, 1);
    const hasTools = await preflight({ db, cfg: tooled, root }, async (t) => labels.get(t) ?? "");
    assert.equal(hasTools.blocking.filter((b) => b.startsWith("tools_image")).length, 0);
    const stale = await preflight({ db, cfg, root }, async () => "old");
    assert.match(stale.blocking.join("\n"), /が古い/);
  } finally {
    process.env.CLAUDE_CODE_VERSION = saved.c;
    if (saved.l !== undefined) process.env.LEAN_TOOLCHAIN = saved.l;
  }
  await db.end();
});

test("PC の通知: 前の周回の後に approved、needs_human、承認待ちになったものだけを知らせる", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { DesktopWatch } = await import("../watcher/src/desktop.js");
  const sent: Array<[string, string]> = [];
  const w = new DesktopWatch((t, b) => sent.push([t, b]));
  const before = await createTask(db, { title: "前からあるもの", repo: "hello", criteria: [{ kind: "checklist", body: "x" }] }, "test", 3);
  await transition(db, before.id, before.version, "needs_human", "test", "前");
  assert.equal(await w.check(db, []), 0);   // 始めの周回は昔の分を出さない

  const t = await createTask(db, { title: "通知の試験", repo: "hello", criteria: [{ kind: "checklist", body: "x" }] }, "test", 3);
  await transition(db, t.id, t.version, "needs_human", "test", "決めてほしい");
  await db.query("insert into approval_requests (task_id, kind, target, summary, requested_by) values ($1, 'skill', 'sk_x', 'スキル x', 'builder')", [t.id]);
  assert.equal(await w.check(db, ["image がない"]), 3);
  assert.deepEqual(sent.map((s) => s[0]), ["agentflow: 止まっている", "agentflow: 通知の試験", "agentflow: 承認待ち"]);
  assert.match(sent[1]![1], /人の判断待ち: 決めてほしい/);
  assert.equal(await w.check(db, ["image がない"]), 0);   // 同じものは二度出さない
  await db.end();
});

test("手元だけのリポジトリに残った、merged のタスクのブランチだけを消す", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { prunableBranches, deleteBranches } = await import("../taskdb/src/branches.js");
  const { root, human, cfg } = setup();
  const done = await createTask(db, { title: "済んだ", repo: "hello", criteria: [{ kind: "checklist", body: "x" }] }, "test", 3);
  const open = await createTask(db, { title: "途中", repo: "hello", criteria: [{ kind: "checklist", body: "x" }] }, "test", 3);
  // DB の決まりに沿って merged まで進める
  let v = (await transition(db, done.id, done.version, "ready", "test")).version;
  for (const s of ["in_progress", "in_review", "qa", "approved", "merged"] as const) v = (await transition(db, done.id, v, s, "test")).version;
  for (const b of [`agent/${done.id}/try-1`, `agent/${done.id}/try-2`, `agentflow/tests/${done.id}`, `agent/${open.id}/try-1`, "feature/mine"]) {
    sh(human, "branch", b);
  }
  sh(human, "checkout", "-q", `agent/${done.id}/try-2`);   // 今いるブランチは消さない
  const list = await prunableBranches(db, root, cfg);
  assert.deepEqual(list.map((p) => p.branch), [`agent/${done.id}/try-1`, `agentflow/tests/${done.id}`]);
  await deleteBranches(list);
  const left = sh(human, "for-each-ref", "--format=%(refname:short)", "refs/heads/").split("\n").sort();
  assert.deepEqual(left, [`agent/${done.id}/try-2`, `agent/${open.id}/try-1`, "feature/mine", "main"].sort());
  await db.end();
});
