// DB を使う試験。TEST_AGENT_DATABASE_URL があるときだけ動く（scripts/test-db.sh が用意する）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { validateConfig } from "../taskdb/src/config.js";
import { claimNext, createTask, transition } from "../taskdb/src/tasks.js";
import { runBuilder, type Deps } from "../watcher/src/build.js";
import { GitHub, StaticToken, type PullRequest } from "../watcher/src/github.js";
import type { Job, Runner, RunResult } from "../watcher/src/runner.js";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

const url = process.env.TEST_AGENT_DATABASE_URL;
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const sh = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe", env }).toString().trim();

/** コンテナの代わりに、渡された worktree でファイルを書いてコミットする。 */
class FakeRunner implements Runner {
  constructor(private readonly files: Record<string, string>, private readonly status = "done") {}
  async run(job: Job): Promise<RunResult> {
    for (const [f, body] of Object.entries(this.files)) {
      mkdirSync(join(job.worktree, f, ".."), { recursive: true });
      writeFileSync(join(job.worktree, f), body);
    }
    sh(job.worktree, "add", ".");
    sh(job.worktree, "commit", "-q", "-m", "work");
    return { exitCode: 0, timedOut: false, stopped: false, costUsd: 0.1, log: "",
      report: { status: this.status as "done", summary: "書いた" } };
  }
}

class FakeGitHub extends GitHub {
  opened: string[] = [];
  constructor() { super(new StaticToken("x")); }
  override async findOpenPr(): Promise<PullRequest | null> { return null; }
  override async openPr(_o: string, _r: string, p: { head: string }): Promise<PullRequest> {
    this.opened.push(p.head);
    return { number: 5, head: { ref: p.head, sha: "" } } as PullRequest;
  }
  override async addLabels(): Promise<unknown> { return {}; }
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "af-int-"));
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
  return { root, cfg: validateConfig(raw) };
}

async function readyTask(db: pg.Pool, title: string) {
  const t = await createTask(db, { title, repo: "web", criteria: [{ kind: "checklist", body: "動く" }] }, "test", 3);
  await transition(db, t.id, t.version, "ready", "test");
  return t.id;
}

test("ビルダーの1回: push して PR を出し、in_review にする", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, cfg } = setup();
  const gh = new FakeGitHub();
  const pushed: string[] = [];
  const id = await readyTask(db, "足し算");
  const task = (await claimNext(db, "builder", 30))!;
  assert.equal(task.id, id);
  const d: Deps = { db, cfg, root, log: () => {}, github: gh, runner: new FakeRunner({ "src/add.ts": "export const add = 1;\n" }),
    push: async (_w, _u, branch) => { pushed.push(branch); } };
  await runBuilder(d, task);
  const after = (await db.query("select status, pr_number, built_by, branch from tasks where id = $1", [id])).rows[0];
  assert.deepEqual(after, { status: "in_review", pr_number: 5, built_by: "builder", branch: `agent/${id}/try-1` });
  assert.deepEqual(pushed, [`agent/${id}/try-1`]);
  const run = (await db.query("select outcome, cost_usd from runs where task_id = $1", [id])).rows[0];
  assert.equal(run.outcome, "check");
  assert.equal(Number(run.cost_usd), 0.1);
  await db.end();
});

test("守るパスを変えたら push せず needs_human", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, cfg } = setup();
  const pushed: string[] = [];
  const id = await readyTask(db, "CI を変える");
  const task = (await claimNext(db, "builder", 30))!;
  assert.equal(task.id, id);
  await runBuilder({ db, cfg, root, log: () => {}, github: new FakeGitHub(),
    runner: new FakeRunner({ ".github/workflows/ci.yml": "x" }), push: async (_w, _u, b) => { pushed.push(b); } }, task);
  const after = (await db.query("select status from tasks where id = $1", [id])).rows[0];
  assert.equal(after.status, "needs_human");
  assert.deepEqual(pushed, []);
  await db.end();
});

test("GitHub と一緒でも、worktree は写しから作り、人のリポジトリの .git はコンテナに渡さない", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, cfg } = setup();
  const human = join(root, "repositories", "web");
  const id = await readyTask(db, "写しから");
  const task = (await claimNext(db, "builder", 30, "web"))!;
  assert.equal(task.id, id);
  const dirs: string[] = [];
  const inner = new FakeRunner({ "src/m.ts": "export const m = 1;\n" });
  const runner: Runner = { run: (job) => { dirs.push(job.gitCommonDir); return inner.run(job); } };
  const pushed: string[] = [];
  await runBuilder({ db, cfg, root, log: () => {}, github: new FakeGitHub(), runner,
    push: async (_w, _u, b) => { pushed.push(b); } }, task);
  assert.deepEqual(dirs, [join(root, ".worktrees", "_mirror", "web", ".git")]);
  assert.equal(pushed.length, 1);
  assert.equal(sh(human, "worktree", "list").split("\n").length, 1);           // 人のリポジトリに worktree はない
  assert.equal(sh(human, "branch", "--list", "agent/*"), "");                   // ブランチも作らない
  // 写しの origin は人のリポジトリの origin（GitHub）と同じ
  assert.equal(sh(join(root, ".worktrees", "_mirror", "web"), "remote", "get-url", "origin"), sh(human, "remote", "get-url", "origin"));
  await db.end();
});

test("メモリは一覧をプロンプトに、本文を /out/memories.md に置き、読んだと報告したものだけ残す", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const { root, cfg } = setup();
  const { addMemory, approveMemory } = await import("../taskdb/src/memory.js");
  const body = `ボタンの色は ${Date.now()} 番にそろえる\n理由: 前に揃っていなくて戻された`;
  const m = await addMemory(db, { scope: "stack:web", kind: "convention", body, createdBy: "builder" });
  await approveMemory(db, m.id, "reviewer");
  const id = await readyTask(db, "メモリを読む");
  const task = (await claimNext(db, "builder", 30))!;
  assert.equal(task.id, id);
  const jobs: Job[] = [];
  const inner = new FakeRunner({ "src/mem.ts": "export const m = 1;\n" });
  const runner: Runner = {
    run: async (job) => {
      jobs.push(job);
      const r = await inner.run(job);
      return { ...r, report: { status: "done", summary: "読んだ", memories_read: [m.id, "m_not_offered"] } };
    },
  };
  await runBuilder({ db, cfg, root, log: () => {}, github: new FakeGitHub(), runner, push: async () => {} }, task);
  const job = jobs[0]!;
  assert.match(job.prompt, new RegExp(`\\(${m.id}, stack:web, convention\\) ボタンの色は`));
  assert.ok(!job.prompt.includes("理由: 前に"), "プロンプトには1行目だけ");
  assert.match(job.prompt, /\/out\/memories\.md/);
  assert.ok(job.files!["memories.md"]!.includes(body));
  const reads = await db.query("select memory_id from memory_reads where task_id = $1", [id]);
  assert.deepEqual(reads.rows.map((r) => r.memory_id), [m.id]);
  await db.end();
});
