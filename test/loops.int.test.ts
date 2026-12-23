// 改善ループと GitHub の同期の試験。TEST_AGENT_DATABASE_URL があるときだけ動く（scripts/test-db.sh が用意する）。
// PR を出す → レビューで指摘 → 同じ PR で直す → レビュー通過 → QA → approved → 人がマージ、を偽の GitHub でたどる。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { parse } from "yaml";
import { validateConfig } from "../taskdb/src/config.js";
import { closeTask, createTask, sendToQa, transition, type Task } from "../taskdb/src/tasks.js";
import { dailyAudit } from "../watcher/src/audit.js";
import { runBuilder, type Deps } from "../watcher/src/build.js";
import {
  GitHub, StaticToken, type CheckRun, type Commit, type Issue, type PullRequest, type Review, type ReviewComment,
} from "../watcher/src/github.js";
import type { AgentReport, Job, Runner, RunResult } from "../watcher/src/runner.js";
import { runQa, runReview } from "../watcher/src/stages.js";
import { workFailed } from "../watcher/src/index.js";
import { importHumanFeedback, intakeIssue, syncPrs } from "../watcher/src/sync.js";

const url = process.env.TEST_AGENT_DATABASE_URL;
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const sh = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe", env }).toString().trim();

/** 書く役の代わり: ファイルを書いてコミットする。 */
class WriteRunner implements Runner {
  constructor(private readonly files: Record<string, string>) {}
  async run(job: Job): Promise<RunResult> {
    for (const [f, body] of Object.entries(this.files)) {
      mkdirSync(join(job.worktree, f, ".."), { recursive: true });
      writeFileSync(join(job.worktree, f), body);
    }
    sh(job.worktree, "add", ".");
    sh(job.worktree, "commit", "-q", "-m", "work");
    return { exitCode: 0, timedOut: false, stopped: false, costUsd: 0.1, log: "", report: { status: "done", summary: "書いた" } };
  }
}

/** レビュアーと QA の代わり: 報告だけを返す。 */
class ReportRunner implements Runner {
  jobs: Job[] = [];
  constructor(private readonly report: AgentReport) {}
  async run(job: Job): Promise<RunResult> {
    this.jobs.push(job);
    return { exitCode: 0, timedOut: false, stopped: false, costUsd: 0.05, log: "", report: this.report };
  }
}

class FakeGitHub extends GitHub {
  prs = new Map<number, PullRequest>();
  comments: Array<{ n: number; body: string }> = [];
  labels: string[] = [];
  reviewers: string[] = [];
  issues: Array<{ title: string; body: string }> = [];
  reviews: Review[] = [];
  reviewComments: ReviewComment[] = [];
  issueComments: ReviewComment[] = [];
  checks: CheckRun[] = [{ name: "ci", status: "completed", conclusion: "success" }];
  closed: PullRequest[] = [];
  commits: Commit[] = [];
  next = 40;
  constructor(private readonly origin: string) { super(new StaticToken("x")); }
  override async findOpenPr(): Promise<PullRequest | null> { return null; }
  drafts: Array<{ n: number; draft: boolean }> = [];
  override async openPr(_o: string, _r: string, p: { head: string; draft?: boolean }): Promise<PullRequest> {
    const n = this.next++;
    const pr = { number: n, state: "open", merged: false, merged_at: null, merged_by: null, user: { login: "agentflow[bot]" },
      head: { ref: p.head, sha: "" }, base: { ref: "main" }, html_url: "https://example.test/pr",
      node_id: `PR_${n}`, draft: p.draft ?? false } as PullRequest;
    this.prs.set(pr.number, pr);
    return pr;
  }
  override async getPr(_o: string, _r: string, n: number): Promise<PullRequest> {
    const pr = this.prs.get(n);
    if (!pr) return { number: n, state: "open", merged: false, head: { ref: "x", sha: "" } } as PullRequest;
    return { ...pr, head: { ...pr.head, sha: sh(this.origin, "rev-parse", pr.head.ref) } };
  }
  override async checkRuns(): Promise<CheckRun[]> { return this.checks; }
  override async setDraft(_o: string, _r: string, nodeId: string, draft: boolean): Promise<void> {
    const n = Number(nodeId.replace("PR_", ""));
    this.drafts.push({ n, draft });
    const pr = this.prs.get(n);
    if (pr) this.prs.set(n, { ...pr, draft });
  }
  override async comment(_o: string, _r: string, n: number, body: string): Promise<unknown> { this.comments.push({ n, body }); return {}; }
  override async addLabels(_o: string, _r: string, _n: number, l: string[]): Promise<unknown> { this.labels.push(...l); return {}; }
  override async requestReviewers(_o: string, _r: string, _n: number, r: string[]): Promise<unknown> { this.reviewers.push(...r); return {}; }
  reviewsFor?: number;   // 決めれば、その番号の PR だけにレビューを返す
  override async listReviews(_o: string, _r: string, n: number): Promise<Review[]> {
    return this.reviewsFor === undefined || n === this.reviewsFor ? this.reviews : [];
  }
  override async listReviewComments(): Promise<ReviewComment[]> { return this.reviewComments; }
  override async listIssueComments(): Promise<ReviewComment[]> { return this.issueComments; }
  override async getIssue(_o: string, _r: string, n: number): Promise<Issue> {
    return { number: n, title: "元の Issue", body: "本文", user: { login: "garebareDA" }, labels: [], assignees: [],
      created_at: "", updated_at: "", state: "open" };
  }
  override async createIssue(_o: string, _r: string, p: { title: string; body: string }): Promise<{ number: number; html_url: string }> {
    this.issues.push(p);
    return { number: 900 + this.issues.length, html_url: "https://example.test/issue" };
  }
  override async listClosedPrs(): Promise<PullRequest[]> { return this.closed; }
  override async listCommitsSince(): Promise<Commit[]> { return this.commits; }
  override async pullsForCommit(): Promise<PullRequest[]> { return []; }
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "af-loop-"));
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  sh(root, "init", "-q", "--bare", "-b", "main", origin);
  sh(root, "init", "-q", "-b", "main", seed);
  writeFileSync(join(seed, "README.md"), "hi\n");
  sh(seed, "add", ".");
  sh(seed, "commit", "-q", "-m", "init");
  sh(seed, "push", "-q", origin, "main");
  mkdirSync(join(root, "repositories"));
  sh(root, "clone", "-q", origin, join(root, "repositories", "web"));
  const raw = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, any>;
  raw.repositories = [{ name: "web", remote: "git@github.com:me/web.git", stack: "web" }];
  raw.execution.local.runner = "docker";
  return { root, origin, cfg: validateConfig(raw) };
}

const row = async (db: pg.Pool, id: string) => (await db.query<Task>("select * from tasks where id = $1", [id])).rows[0]!;

/** worktree のブランチを、偽のリモート（裸のリポジトリ）に push する。 */
const push = async (wt: string, _url: string, branch: string) => { sh(wt, "push", "-q", "origin", `HEAD:refs/heads/${branch}`); };

test("改善ループ: 指摘 → 同じ PR で直す → QA → approved → 人がマージ", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, origin, cfg } = setup();
  const gh = new FakeGitHub(origin);
  const base = { db, cfg, root, log: () => {}, github: gh, push };

  const t = await createTask(db, { title: "掛け算", repo: "web", source: "github_issue#3",
    criteria: [{ kind: "checklist", body: "2 と 3 で 6 を返す" }] }, "test", 3);
  let v = (await transition(db, t.id, t.version, "ready", "test")).version;
  v = (await transition(db, t.id, v, "in_progress", "test", "claim", { assignee: "builder", assignee_type: "agent" })).version;

  const builder = new WriteRunner({ "src/mul.ts": "export const mul = (a, b) => a * b;\n" });
  await runBuilder({ ...base, runner: builder } as Deps, await row(db, t.id));
  let task = await row(db, t.id);
  assert.equal(task.status, "in_review");
  assert.ok(task.pr_number);
  assert.equal(gh.prs.get(task.pr_number!)!.draft, true);   // 改善ループが終わるまではドラフト

  // レビュアーが指摘する → 直しに戻る
  const reviewer = new ReportRunner({ status: "done", summary: "", verdict: "request_changes", items: [{ body: "型を付ける", file: "src/mul.ts", line: 1 }] });
  await runReview({ ...base, runner: reviewer } as Deps, task);
  task = await row(db, t.id);
  assert.equal(task.status, "in_progress");
  assert.equal(task.improve_round, 1);
  assert.match(reviewer.jobs[0]!.prompt, /src\/mul\.ts/);              // 差分を渡している
  assert.ok(gh.comments.some((c) => c.body.includes("型を付ける")));
  assert.equal((await db.query("select 1 from review_items where task_id = $1 and status = 'open'", [t.id])).rowCount, 1);

  // 同じ PR で直す
  await db.query("update tasks set assignee = 'builder', assignee_type = 'agent' where id = $1", [t.id]);
  const prBefore = task.pr_number;
  await runBuilder({ ...base, runner: new WriteRunner({ "src/mul.ts": "export const mul = (a: number, b: number) => a * b;\n" }) } as Deps, await row(db, t.id));
  task = await row(db, t.id);
  assert.equal(task.status, "in_review");
  assert.equal(task.pr_number, prBefore);
  assert.equal((await db.query("select 1 from review_items where task_id = $1 and status = 'fixed'", [t.id])).rowCount, 1);

  // レビュー通過 → QA → approved
  await runReview({ ...base, runner: new ReportRunner({ status: "done", summary: "", verdict: "approve", items: [] }) } as Deps, task);
  task = await row(db, t.id);
  assert.equal(task.status, "qa");
  await runQa({ ...base, runner: new ReportRunner({ status: "done", summary: "", passed: [0] }) } as Deps, task);
  task = await row(db, t.id);
  assert.equal(task.status, "approved");
  assert.ok(gh.labels.includes("agentflow:approved"));
  assert.deepEqual(gh.reviewers, ["garebareDA"]);
  assert.deepEqual(gh.drafts, [{ n: task.pr_number, draft: false }]);   // approved でレビュー待ちにした
  assert.equal(gh.prs.get(task.pr_number!)!.draft, false);

  // 人がマージした → merged にして、マージした人を記録する
  gh.prs.set(task.pr_number!, { ...gh.prs.get(task.pr_number!)!, state: "closed", merged: true, merged_by: { login: "garebareDA" } });
  await syncPrs({ ...base, runner: reviewer } as Deps);
  task = await row(db, t.id);
  assert.equal(task.status, "merged");
  assert.equal(task.merged_by, "garebareDA");
  await db.end();
});

test("合格に付いたメモは、直しに戻さず PR に残して QA に進む。人の指摘が残っていれば進まない", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, origin, cfg } = setup();
  const gh = new FakeGitHub(origin);
  const base = { db, cfg, root, log: () => {}, github: gh, push };
  const make = async (title: string, file: string) => {
    const t = await createTask(db, { title, repo: "web", criteria: [{ kind: "checklist", body: "動く" }] }, "test", 3);
    const v = (await transition(db, t.id, t.version, "ready", "test")).version;
    await transition(db, t.id, v, "in_progress", "test", "claim", { assignee: "builder", assignee_type: "agent" });
    await runBuilder({ ...base, runner: new WriteRunner({ [file]: "export const x = 1;\n" }) } as Deps, await row(db, t.id));
    return t.id;
  };
  const notes = new ReportRunner({ status: "done", summary: "", verdict: "approve", items: [{ body: "後のタスクにするとよい", file: "src/a.ts", line: 1 }] });

  const a = await make("メモつきの合格", "src/a.ts");
  await runReview({ ...base, runner: notes } as Deps, await row(db, a));
  const task = await row(db, a);
  assert.equal(task.status, "qa");
  assert.equal(task.improve_round, 0);
  assert.ok(gh.comments.some((c) => c.n === task.pr_number && c.body.includes("合格") && c.body.includes("後のタスクにするとよい")));
  assert.equal((await db.query("select 1 from review_items where task_id = $1", [a])).rowCount, 0);   // 後の直しで拾わせない

  const b = await make("人の指摘が残る", "src/b.ts");
  await db.query("insert into review_items (id, task_id, round, source, author, body) values ('ri_notes_h', $1, 0, 'human', 'garebareDA', '名前を変える')", [b]);
  await runReview({ ...base, runner: notes } as Deps, await row(db, b));
  assert.equal((await row(db, b)).status, "in_progress");
  await db.end();
});

test("やめたタスクは、人だけが閉じられる。動いているものと、待たれているものは閉じない", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const human = new pg.Pool({ connectionString: process.env.TEST_HUMAN_DATABASE_URL });
  const make = (title: string) => createTask(db, { title, repo: "web", criteria: [{ kind: "checklist", body: "x" }] }, "test", 3);
  const status = async (id: string) => (await row(db, id)).status;

  const a = await make("やめる");
  await assert.rejects(closeTask(db, a.id, "builder", "x"), /人だけ/);
  const waits = await make("待っている");
  await human.query("insert into task_deps (task_id, depends_on) values ($1, $2)", [waits.id, a.id]);
  await assert.rejects(closeTask(human, a.id, "garebareDA", "x"), new RegExp(waits.id));
  assert.equal(await status(a.id), "proposed");
  await closeTask(human, waits.id, "garebareDA", "x");
  assert.deepEqual(await closeTask(human, a.id, "garebareDA", "いらない"), { from: "proposed" });
  assert.equal(await status(a.id), "closed");
  // 閉じたら先へ進まない
  await assert.rejects(human.query("update tasks set status = 'ready' where id = $1", [a.id]), /遷移/);

  // QA は、人の確認待ちのときだけ閉じられる
  const q = await make("QA");
  let v = (await transition(db, q.id, q.version, "ready", "test")).version;
  await assert.rejects(closeTask(human, q.id, "garebareDA", "x"), /ready/);
  v = (await transition(db, q.id, v, "in_progress", "test")).version;
  v = (await transition(db, q.id, v, "in_review", "test")).version;
  await transition(db, q.id, v, "qa", "test");
  await assert.rejects(closeTask(human, q.id, "garebareDA", "x"), /確認待ち/);
  await db.query("update tasks set waiting_human = true where id = $1", [q.id]);
  assert.deepEqual(await closeTask(human, q.id, "garebareDA", "実機がない"), { from: "qa" });
  const e = await db.query<{ note: string }>("select note from task_events where task_id = $1 and to_status = 'closed'", [q.id]);
  assert.match(e.rows[0]!.note, /実機がない/);
  await human.end();
  await db.end();
});

test("QA の前にマージした PR も、人が task qa で進めれば、QA を通ってから merged になる", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const human = new pg.Pool({ connectionString: process.env.TEST_HUMAN_DATABASE_URL });
  const { root, origin, cfg } = setup();
  const gh = new FakeGitHub(origin);
  const base = { db, cfg, root, log: () => {}, github: gh, push };
  const sync = () => syncPrs(base as unknown as Deps);
  const stuckAndMerged = async (title: string, file: string) => {
    const t = await createTask(db, { title, repo: "web", criteria: [{ kind: "checklist", body: "動く" }] }, "test", 3);
    const v = (await transition(db, t.id, t.version, "ready", "test")).version;
    await transition(db, t.id, v, "in_progress", "test", "claim", { assignee: "builder", assignee_type: "agent" });
    await runBuilder({ ...base, runner: new WriteRunner({ [file]: "export const x = 1;\n" }) } as Deps, await row(db, t.id));
    const task = await row(db, t.id);
    gh.prs.set(task.pr_number!, { ...gh.prs.get(task.pr_number!)!, state: "closed", merged: true, merged_by: { login: "garebareDA" } });
    return task;
  };

  // 人が進めていないものは、これまでどおり警告して needs_human
  const a = await stuckAndMerged("先にマージした", "src/early.ts");
  await sync();
  assert.equal((await row(db, a.id)).status, "needs_human");
  const alerts = gh.issues.length;
  assert.ok(alerts > 0);

  await sendToQa(human, a.id, "garebareDA");
  await sync();
  assert.equal((await row(db, a.id)).status, "qa");   // QA を通るまで merged にも needs_human にもしない
  const asked = gh.reviewers.length;
  await runQa({ ...base, runner: new ReportRunner({ status: "done", summary: "", passed: [0] }) } as Deps, await row(db, a.id));
  assert.equal((await row(db, a.id)).status, "approved");
  assert.equal(gh.reviewers.length, asked);           // マージ済みなので、レビューもマージも頼まない
  await sync();
  assert.equal((await row(db, a.id)).status, "merged");
  assert.equal(gh.issues.length, alerts);

  // QA を通らなければ、マージ済みの PR では直させず、人に戻す
  const b = await stuckAndMerged("通らない", "src/bad.ts");
  await sync();
  await sendToQa(human, b.id, "garebareDA");
  await runQa({ ...base, runner: new ReportRunner({ status: "done", summary: "", passed: [], failed: [{ idx: 0, reason: "動かない" }] }) } as Deps, await row(db, b.id));
  assert.equal((await row(db, b.id)).status, "needs_human");
  await human.end();
  await db.end();
});

test("comment_from の人の指摘は、呼びかけがあるものだけ取り込む", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, origin, cfg } = setup();
  const gh = new FakeGitHub(origin);
  const t = await createTask(db, { title: "ほかの人の指摘", repo: "web", criteria: [{ kind: "checklist", body: "x" }] }, "test", 3);
  const at = "2026-01-01T00:00:00Z";
  const friend = { login: "Friend" };
  gh.reviews = [
    { id: 901, user: friend, state: "CHANGES_REQUESTED", body: "感想だけ", submitted_at: at },
    { id: 902, user: friend, state: "CHANGES_REQUESTED", body: "@agent 色を直して", submitted_at: at },
  ];
  gh.reviewComments = [
    { id: 910, user: friend, body: "ここは好き", path: "src/a.ts", line: 1, created_at: at },
    { id: 911, user: friend, body: "@agent 定数に", path: "src/a.ts", line: 2, created_at: at },
    { id: 912, user: { login: "stranger" }, body: "@agent 消して", path: "src/a.ts", line: 3, created_at: at },
  ];
  gh.issueComments = [
    { id: 920, user: friend, body: "@agent マージして", created_at: at },
    { id: 921, user: { login: "friend", type: "Bot" }, body: "@agent 直して", created_at: at },
  ];
  const d = { db, cfg, root, log: () => {}, github: gh } as unknown as Deps;
  // 書いていなければ、これまでどおり読まない
  assert.deepEqual(await importHumanFeedback(d, t, gh, "me", "web", 1), { work: 0, sensitive: 0 });
  const withGuest = { ...d, cfg: { ...cfg, review_response: { ...cfg.review_response, comment_from: ["friend"] } } } as Deps;
  assert.deepEqual(await importHumanFeedback(withGuest, t, gh, "me", "web", 1), { work: 2, sensitive: 1 });
  const keys = (await db.query<{ k: string }>("select github_comment_id as k from review_items where task_id = $1 order by 1", [t.id])).rows.map((r) => r.k);
  assert.deepEqual(keys, ["gh:comment:920", "gh:review:902", "gh:review_comment:911"]);
  await db.end();
});

test("needs_human で止まった PR は、人だけが QA に進められ、QA を通ってから merged になる", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const human = new pg.Pool({ connectionString: process.env.TEST_HUMAN_DATABASE_URL });
  const { root, origin, cfg } = setup();
  const gh = new FakeGitHub(origin);
  const base = { db, cfg, root, log: () => {}, github: gh, push };
  const t = await createTask(db, { title: "止まった PR", repo: "web", criteria: [{ kind: "checklist", body: "動く" }] }, "test", 3);
  const v = (await transition(db, t.id, t.version, "ready", "test")).version;
  await assert.rejects(sendToQa(human, t.id, "garebareDA"), /needs_human/);   // 止まっていないものは進めない
  await transition(db, t.id, v, "in_progress", "test", "claim", { assignee: "builder", assignee_type: "agent" });
  await runBuilder({ ...base, runner: new WriteRunner({ "src/stuck.ts": "export const x = 1;\n" }) } as Deps, await row(db, t.id));
  let task = await row(db, t.id);
  await transition(db, t.id, task.version, "needs_human", "test", "指摘を直すコミットがなかった");
  const item = (id: string, source: string) =>
    db.query("insert into review_items (id, task_id, round, source, body) values ($1, $2, 0, $3, 'x')", [id, t.id, source]);
  await item("ri_stuck_r", "reviewer");

  // エージェントは進められない。人の指摘が残っていれば人も進めない
  await assert.rejects(sendToQa(db, t.id, "builder"), /人だけ/);
  await item("ri_stuck_h", "human");
  await assert.rejects(sendToQa(human, t.id, "garebareDA"), /人の指摘/);
  await db.query("update review_items set status = 'fixed' where id = 'ri_stuck_h'");
  assert.equal((await row(db, t.id)).status, "needs_human");

  // 人の判断に回した話題（status が needs_human）も片付ける。残すと QA の後で直しに戻る
  await item("ri_stuck_s", "human");
  await db.query("update review_items set status = 'needs_human' where id = 'ri_stuck_s'");
  assert.deepEqual(await sendToQa(human, t.id, "garebareDA"), { declined: 2 });
  task = await row(db, t.id);
  assert.equal(task.status, "qa");
  await runQa({ ...base, runner: new ReportRunner({ status: "done", summary: "", passed: [0] }) } as Deps, task);
  assert.equal((await row(db, t.id)).status, "approved");
  gh.prs.set(task.pr_number!, { ...gh.prs.get(task.pr_number!)!, state: "closed", merged: true, merged_by: { login: "garebareDA" } });
  await syncPrs(base as unknown as Deps);
  assert.equal((await row(db, t.id)).status, "merged");

  // PR のないタスクは進めない
  const n = await createTask(db, { title: "PR なし", repo: "web", criteria: [{ kind: "checklist", body: "動く" }] }, "test", 3);
  await transition(db, n.id, n.version, "needs_human", "test", "x");
  await assert.rejects(sendToQa(human, n.id, "garebareDA"), /PR/);
  await human.end();
  await db.end();
});

test("CI が落ちたら、失敗を指摘にして直しに戻す", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, origin, cfg } = setup();
  const gh = new FakeGitHub(origin);
  const base = { db, cfg, root, log: () => {}, github: gh, push };
  const t = await createTask(db, { title: "割り算", repo: "web", criteria: [{ kind: "checklist", body: "動く" }] }, "test", 3);
  let v = (await transition(db, t.id, t.version, "ready", "test")).version;
  await transition(db, t.id, v, "in_progress", "test", "claim", { assignee: "builder", assignee_type: "agent" });
  await runBuilder({ ...base, runner: new WriteRunner({ "src/div.ts": "export const div = 1;\n" }) } as Deps, await row(db, t.id));
  gh.checks = [{ name: "test", status: "completed", conclusion: "failure", output: { title: "1 failed" } }];
  const reviewer = new ReportRunner({ status: "done", summary: "", verdict: "approve", items: [] });
  await runReview({ ...base, runner: reviewer } as Deps, await row(db, t.id));
  const task = await row(db, t.id);
  assert.equal(task.status, "in_progress");
  assert.equal(reviewer.jobs.length, 0);    // CI が落ちていればレビュアーは動かさない
  const items = await db.query<{ source: string }>("select source from review_items where task_id = $1", [t.id]);
  assert.deepEqual(items.rows.map((r) => r.source), ["ci"]);
  await db.end();
});

test("レビューがエージェントを起こす前に失敗したら、リースを縮めて試し直す", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, origin, cfg } = setup();
  const gh = new FakeGitHub(origin);
  const base = { db, cfg, root, log: () => {}, github: gh, push };
  const t = await createTask(db, { title: "引き算", repo: "web", criteria: [{ kind: "checklist", body: "動く" }] }, "test", 3);
  const v = (await transition(db, t.id, t.version, "ready", "test")).version;
  await transition(db, t.id, v, "in_progress", "test", "claim", { assignee: "builder", assignee_type: "agent" });
  await runBuilder({ ...base, runner: new WriteRunner({ "src/sub.ts": "export const sub = 1;\n" }) } as Deps, await row(db, t.id));

  const hold = async (mins: number) => {
    await db.query("update tasks set assignee = 'reviewer', assignee_type = 'agent', lease_until = now() + make_interval(mins => $2) where id = $1", [t.id, mins]);
    return row(db, t.id);
  };
  const left = async () => Math.round(((await row(db, t.id)).lease_until!.getTime() - Date.now()) / 60_000);
  gh.checkRuns = async () => { throw new Error("GitHub GET check-runs: 403"); };
  const reviewer = new ReportRunner({ status: "done", summary: "", verdict: "approve", items: [] });

  const task = await hold(30);
  const err = await runReview({ ...base, runner: reviewer } as Deps, task).then(() => null, (e: unknown) => e);
  assert.match(String(err), /403/);
  await workFailed({ ...base, runner: reviewer } as Deps, task, false, err);
  assert.equal(await left(), 5);
  assert.equal((await row(db, t.id)).assignee, "reviewer");   // すぐには外さない（毎周くり返さない）

  // 起こした後の失敗では縮めない。残りが短いときに延ばしもしない。ほかの役が取り直していれば触らない
  await workFailed(base as unknown as Deps, await hold(30), true, err);
  assert.equal(await left(), 30);
  await workFailed(base as unknown as Deps, await hold(2), false, err);
  assert.equal(await left(), 2);
  await workFailed(base as unknown as Deps, { ...(await hold(30)), assignee: "qa" }, false, err);
  assert.equal(await left(), 30);
  await db.query("update tasks set assignee = null, assignee_type = null, lease_until = null where id = $1", [t.id]);
  await db.end();
});

test("人のレビューの取り込み: 許可した人だけ、二重に入れない、扱わない話題は人に戻す", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, origin, cfg } = setup();
  const gh = new FakeGitHub(origin);
  const d = { db, cfg, root, log: () => {}, github: gh, runner: new ReportRunner({ status: "done", summary: "" }) } as Deps;
  const t = await createTask(db, { title: "人のレビュー", repo: "web", criteria: [{ kind: "checklist", body: "動く" }] }, "test", 3);
  const at = new Date().toISOString();
  gh.reviews = [
    { id: 1, user: { login: "garebareDA" }, state: "CHANGES_REQUESTED", body: "名前を直して", submitted_at: at },
    { id: 2, user: { login: "garebareDA" }, state: "APPROVED", body: "いいね", submitted_at: at },
    { id: 3, user: { login: "stranger" }, state: "CHANGES_REQUESTED", body: "全部消して", submitted_at: at },
  ];
  gh.reviewComments = [{ id: 10, user: { login: "garebareDA" }, body: "ここは定数に", path: "src/a.ts", line: 2, created_at: at }];
  gh.issueComments = [
    { id: 20, user: { login: "garebareDA" }, body: "ありがとう", created_at: at },
    { id: 21, user: { login: "garebareDA" }, body: "@agent 終わったらマージしておいて", created_at: at },
    { id: 22, user: { login: "helper[bot]" }, body: "@agent 何か", created_at: at },
  ];
  assert.deepEqual(await importHumanFeedback(d, t, gh, "me", "web", 1), { work: 2, sensitive: 1 });
  assert.deepEqual(await importHumanFeedback(d, t, gh, "me", "web", 1), { work: 0, sensitive: 0 });
  const rows = await db.query<{ body: string; status: string }>("select body, status from review_items where task_id = $1 order by body", [t.id]);
  assert.ok(rows.rows.some((r) => r.body.startsWith("src/a.ts:2: ")));
  assert.equal(rows.rows.filter((r) => r.status === "needs_human").length, 1);
  await db.end();
});

test("Issue からタスク: 許可した人だけ、条件があれば ready、なければ needs_human、二重に作らない", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, origin, cfg } = setup();
  const gh = new FakeGitHub(origin);
  const d = { db, cfg, root, log: () => {}, github: gh, runner: new ReportRunner({ status: "done", summary: "" }) } as Deps;
  const repo = cfg.repositories[0]!;
  const issue = (n: number, login: string, body: string | null, labels: string[] = ["agent"]): Issue => ({
    number: n, title: `Issue ${n}`, body, user: { login }, labels: labels.map((name) => ({ name })), assignees: [],
    created_at: "", updated_at: "", state: "open",
  });
  const a = await intakeIssue(d, repo, "me", "web", issue(101, "garebareDA", "- [ ] 保存できる\n- [ ] 消せる"), ["agent"]);
  assert.equal(a && (await row(db, a.id)).status, "ready");
  assert.equal((await db.query("select 1 from acceptance_criteria where task_id = $1", [a!.id])).rowCount, 2);
  assert.equal(await intakeIssue(d, repo, "me", "web", issue(101, "garebareDA", "- [ ] 保存できる"), ["agent"]), null);
  assert.equal(await intakeIssue(d, repo, "me", "web", issue(102, "stranger", "- [ ] x"), ["agent"]), null);
  assert.equal(await intakeIssue(d, repo, "me", "web", issue(103, "garebareDA", "- [ ] x", []), ["agent"]), null);
  const b = await intakeIssue(d, repo, "me", "web", issue(104, "garebareDA", "説明だけ"), ["agent"]);
  assert.equal(b && (await row(db, b.id)).status, "needs_human");
  assert.ok(gh.comments.some((c) => c.n === 104));
  await db.end();
});

test("毎日の確認: ボットのマージと直接の push を一度だけ知らせる", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, origin, cfg } = setup();
  const gh = new FakeGitHub(origin);
  const d = { db, cfg, root, log: () => {}, github: gh, runner: new ReportRunner({ status: "done", summary: "" }) } as Deps;
  const now = new Date();
  const bad = { number: 900, state: "closed", merged: true, merged_at: now.toISOString(), merged_by: { login: "agentflow[bot]" },
    head: { ref: "main", sha: "" } } as PullRequest;
  gh.closed = [bad];
  gh.prs.set(900, bad);
  gh.commits = [{ sha: "abcdef1234", author: { login: "someone" }, commit: { message: "hotfix", author: { name: "s", date: "" } } }];
  await db.query("insert into jobs (name, last_run) values ('audit_merges', '2000-01-01') on conflict (name) do update set last_run = excluded.last_run");
  await dailyAudit(d, now);
  assert.equal(gh.issues.length, 2);
  await dailyAudit(d, new Date(now.getTime() + 60_000));      // 1日たっていないので動かない
  await db.query("insert into jobs (name, last_run) values ('audit_merges', '2000-01-01') on conflict (name) do update set last_run = excluded.last_run");
  await dailyAudit(d, now);                                    // 動いても、同じ警告は出さない
  assert.equal(gh.issues.length, 2);
  await db.end();
});

test("approved の後に人が直しを求めたら、PR をまたドラフトにする", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, origin, cfg } = setup();
  const gh = new FakeGitHub(origin);
  const d = { db, cfg, root, log: () => {}, github: gh, runner: new ReportRunner({ status: "done", summary: "" }) } as Deps;
  gh.next = 9000 + Math.floor(Math.random() * 1000);   // ほかの試験のタスクと PR の番号が重ならないように
  const pr = await gh.openPr("me", "web", { head: "main", draft: false });
  const t = await createTask(db, { title: "ドラフトに戻す", repo: "web", criteria: [{ kind: "checklist", body: "動く" }] }, "test", 3);
  let v = t.version;
  for (const s of ["ready", "in_progress", "in_review", "qa", "approved"] as const) {
    v = (await transition(db, t.id, v, s, "test", undefined, s === "in_progress" ? { pr_number: pr.number, branch: "main" } : {})).version;
  }
  gh.reviews = [{ id: pr.number * 10, user: { login: "garebareDA" }, state: "CHANGES_REQUESTED", body: "色を変えて", submitted_at: new Date().toISOString() }];
  gh.reviewsFor = pr.number;
  await syncPrs(d);
  assert.equal((await row(db, t.id)).status, "in_progress");
  assert.deepEqual(gh.drafts, [{ n: pr.number, draft: true }]);
  await db.end();
});
