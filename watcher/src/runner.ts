// エージェントを動かす。docker のランナーは、タスクの worktree だけをコンテナに渡し、
// GitHub と DB の接続情報は渡さない。外への通信は Claude の API だけに絞る（34）。
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { userInfo } from "node:os";

export type Role = "planner" | "builder" | "reviewer" | "qa" | "test-writer";

export interface Job {
  taskId: string;
  runId: number;
  role: Role;
  prompt: string;
  worktree: string;        // ホストの絶対パス
  gitCommonDir: string;    // worktree の元になったリポジトリの .git（ホストの絶対パス）
  outDir: string;          // エージェントが result.json を書く場所
  timeoutMinutes: number;
  model?: string;          // reviewer_model など、役ごとに変えるとき
  files?: Record<string, string>;  // /out に置くほかのファイル（名前 → 中身）。メモリの本文など
  image?: string;          // リポジトリの Lean の版に合わせた image（preflight.ts）。なければ既定の image
  toolsImage?: string;     // /tools に読み取り専用で重ねる image（repositories[].tools_image）
}

/** /out に置くファイルの名前は、1つの名前だけ（パスにしない）。 */
export function writeJobFiles(dir: string, files: Record<string, string> | undefined): void {
  for (const [name, body] of Object.entries(files ?? {})) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(name) || ["prompt.md", "result.json"].includes(name)) {
      throw new Error(`/out に置けない名前: ${name}`);
    }
    writeFileSync(join(dir, name), body);
  }
}

/** エージェントが /out/result.json に書く報告。中身は材料として扱う。 */
export interface AgentReport {
  status: "done" | "needs_human" | "failed";
  summary: string;
  question?: string;
  // reviewer と qa の結果（改善ループで使う）
  verdict?: "approve" | "request_changes";
  items?: Array<{ body: string; file?: string; line?: number }>;
  passed?: number[];
  failed?: Array<{ idx: number; reason: string }>;
  // コンテナからは DB に触れないので、メモリとタスクの提案は結果に書いてもらい、watcher が proposed で入れる
  memories?: Array<{ kind: "decision" | "convention" | "lesson" | "fact"; scope: "task" | "repo" | "stack"; body: string }>;
  tasks?: Array<{ title: string; criteria: string[]; why: string }>;
  memory_rejects?: string[];   // reviewer: このタスクで提案されたメモリのうち、入れないもの
  // test-writer: 書いた受け入れテスト。人が一覧を承認してから固定する
  // path が .agentflow/acceptance/ の下ならリポジトリの外に置く。リポジトリの中なら、根拠のルールのファイルを rule に書く
  tests?: Array<{ idx: number; path: string; checks: string; failed_on_main: boolean; output: string; rule?: string }>;
  memories_read?: string[];    // 一覧から選んで読んだメモリの id
  // 繰り返し使える手順の提案。人が承認するまで使われない（global は提案できない）
  skills?: Array<{ name: string; description: string; scope: "repo" | "stack"; body: string }>;
}

const MEMORY_KINDS = ["decision", "convention", "lesson", "fact"];
const MEMORY_SCOPES = ["task", "repo", "stack"];

export interface RunResult {
  exitCode: number | null;
  timedOut: boolean;
  stopped: boolean;
  costUsd: number | null;
  report: AgentReport | null;
  log: string;
}

export interface Runner {
  run(job: Job, isStillOurs: () => Promise<boolean>): Promise<RunResult>;
}

/** 何も動かさず、プロンプトを記録するだけ。 */
export class DryRunner implements Runner {
  constructor(private readonly log: (s: string) => void = console.log) {}
  async run(job: Job): Promise<RunResult> {
    this.log(`[dry-run] ${job.taskId} (${job.role}) のプロンプト:\n${job.prompt}\n`);
    return { exitCode: 0, timedOut: false, stopped: false, costUsd: 0, report: null, log: "dry-run" };
  }
}

export interface DockerOptions {
  image: string;
  network: "limited" | "none";
  internalNetwork: string;   // limited のとき、外に出られない docker のネットワーク
  proxyUrl: string;          // limited のときの出口（許可した宛先だけ通す）
  agentflowDir: string;      // テンプレートの .claude/（agent-rules.md、agents/、settings.json）を読み取り専用で渡す
  memory: string;
  cpus: string;
  heartbeatMs: number;
  docker?: string;
}

const AUTH_ENV = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"];

/** docker run の引数を組み立てる。秘密は -e 名前 だけで渡し、値はコマンドラインに出さない。 */
export function dockerArgs(job: Job, o: DockerOptions, name: string, env = process.env): string[] {
  const { uid, gid } = userInfo();
  const args = [
    "run", "--rm", "--name", name,
    "--user", `${uid}:${gid}`,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--pids-limit", "1024", "--memory", o.memory, "--cpus", o.cpus,
    "--tmpfs", "/home/agent:rw,exec,size=1g",
    "-e", "HOME=/home/agent",
    "-e", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
    "-e", "DISABLE_AUTOUPDATER=1",
    "-e", `AGENTFLOW_TASK_ID=${job.taskId}`,
    "-e", `AGENTFLOW_ROLE=${job.role}`,
    "-e", `GIT_AUTHOR_NAME=agentflow-${job.role}[bot]`,
    "-e", `GIT_AUTHOR_EMAIL=${job.role}@agentflow.invalid`,
    "-e", `GIT_COMMITTER_NAME=agentflow-${job.role}[bot]`,
    "-e", `GIT_COMMITTER_EMAIL=${job.role}@agentflow.invalid`,
    // worktree の .git はホストの絶対パスを指すので、同じパスで渡す
    "-v", `${job.worktree}:${job.worktree}:rw`,
    "-v", `${job.gitCommonDir}:${job.gitCommonDir}:rw`,
    // config と hooks は読み取り専用にする。書けると、watcher が PC の上で git を動かしたときに
    // エージェントの書いたコマンド（フック、fsmonitor、フィルター）が PC の上で動いてしまう
    "-v", `${join(job.gitCommonDir, "config")}:${join(job.gitCommonDir, "config")}:ro`,
    "-v", `${join(job.gitCommonDir, "hooks")}:${join(job.gitCommonDir, "hooks")}:ro`,
    "-v", `${job.outDir}:/out:rw`,
    "-v", `${resolve(o.agentflowDir, ".claude")}:/agentflow/.claude:ro`,
    "-w", job.worktree,
  ];
  if (job.toolsImage) args.push("--mount", `type=image,source=${job.toolsImage},destination=/tools`);   // image のマウントは読み取り専用
  for (const k of AUTH_ENV) if (env[k]) args.push("-e", k);
  if (job.model) {
    if (!/^[A-Za-z0-9._:-]+$/.test(job.model)) throw new Error(`モデル名が不正: ${job.model}`);
    args.push("-e", `AGENTFLOW_MODEL=${job.model}`);
  }
  if (o.network === "none") {
    args.push("--network", "none");
  } else {
    args.push("--network", o.internalNetwork, "-e", `HTTPS_PROXY=${o.proxyUrl}`, "-e", `HTTP_PROXY=${o.proxyUrl}`,
      "-e", "NO_PROXY=localhost,127.0.0.1");
  }
  args.push(job.image ?? o.image);
  return args;
}

/** claude -p --output-format json の最後の行から費用を読む。 */
export function parseClaudeOutput(stdout: string): { costUsd: number | null; isError: boolean } {
  const lines = stdout.trim().split("\n").reverse();
  for (const l of lines) {
    try {
      const j = JSON.parse(l) as { total_cost_usd?: number; is_error?: boolean; type?: string };
      if (j.type === "result" || "total_cost_usd" in j) {
        return { costUsd: typeof j.total_cost_usd === "number" ? j.total_cost_usd : null, isError: !!j.is_error };
      }
    } catch {
      /* JSON でない行は飛ばす */
    }
  }
  return { costUsd: null, isError: false };
}

/** result.json を読み、形が違えば null。長すぎる文は切る。 */
export function readReport(outDir: string): AgentReport | null {
  const p = join(outDir, "result.json");
  if (!existsSync(p)) return null;
  try {
    const r = JSON.parse(readFileSync(p, "utf8")) as AgentReport;
    if (!["done", "needs_human", "failed"].includes(r.status)) return null;
    const cut = (s: unknown, n = 4000) => (typeof s === "string" ? s.slice(0, n) : "");
    return {
      status: r.status,
      summary: cut(r.summary),
      question: r.question ? cut(r.question, 1000) : undefined,
      verdict: r.verdict === "approve" || r.verdict === "request_changes" ? r.verdict : undefined,
      items: Array.isArray(r.items)
        ? r.items.slice(0, 50).map((i) => ({ body: cut(i.body, 2000), file: i.file ? cut(i.file, 300) : undefined,
            line: typeof i.line === "number" ? i.line : undefined }))
        : undefined,
      passed: Array.isArray(r.passed) ? r.passed.filter((n) => Number.isInteger(n)) : undefined,
      failed: Array.isArray(r.failed)
        ? r.failed.filter((f) => Number.isInteger(f?.idx)).map((f) => ({ idx: f.idx, reason: cut(f.reason, 1000) }))
        : undefined,
      memories: Array.isArray(r.memories)
        ? r.memories
            .filter((m) => MEMORY_KINDS.includes(m?.kind) && MEMORY_SCOPES.includes(m?.scope) && typeof m.body === "string" && m.body.trim())
            .slice(0, 5).map((m) => ({ kind: m.kind, scope: m.scope, body: cut(m.body, 1000) }))
        : undefined,
      tasks: Array.isArray(r.tasks)
        ? r.tasks
            .filter((t) => typeof t?.title === "string" && t.title.trim() && Array.isArray(t.criteria))
            .slice(0, 5).map((t) => ({
              title: cut(t.title, 200),
              criteria: t.criteria.filter((c): c is string => typeof c === "string" && c.trim() !== "").slice(0, 10).map((c) => cut(c, 500)),
              why: cut(t.why, 1000),
            }))
            .filter((t) => t.criteria.length > 0)
        : undefined,
      tests: Array.isArray(r.tests)
        ? r.tests
            .filter((t) => Number.isInteger(t?.idx) && typeof t.path === "string" && t.path.trim())
            .slice(0, 20).map((t) => ({
              idx: t.idx, path: cut(t.path, 300).trim(), checks: cut(t.checks, 1000),
              failed_on_main: t.failed_on_main === true, output: cut(t.output, 2000),
              rule: typeof t.rule === "string" && t.rule.trim() ? cut(t.rule, 300).trim() : undefined,
            }))
        : undefined,
      skills: Array.isArray(r.skills)
        ? r.skills
            .filter((k) => typeof k?.name === "string" && typeof k.description === "string" && typeof k.body === "string" &&
              (k.scope === "repo" || k.scope === "stack"))
            .slice(0, 3).map((k) => ({ name: cut(k.name, 64).trim(), description: cut(k.description, 1024), scope: k.scope, body: cut(k.body, 20_000) }))
        : undefined,
      memories_read: Array.isArray(r.memories_read)
        ? r.memories_read.filter((x): x is string => typeof x === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(x)).slice(0, 50)
        : undefined,
      memory_rejects: Array.isArray(r.memory_rejects)
        ? r.memory_rejects.filter((x): x is string => typeof x === "string").slice(0, 20).map((x) => x.slice(0, 100))
        : undefined,
    };
  } catch {
    return null;
  }
}

export class DockerRunner implements Runner {
  constructor(private readonly o: DockerOptions) {}

  async run(job: Job, isStillOurs: () => Promise<boolean>): Promise<RunResult> {
    rmSync(job.outDir, { recursive: true, force: true });
    mkdirSync(job.outDir, { recursive: true });
    writeFileSync(join(job.outDir, "prompt.md"), job.prompt);
    writeJobFiles(job.outDir, job.files);
    mkdirSync(join(job.gitCommonDir, "hooks"), { recursive: true });   // 読み取り専用で渡すために要る
    const name = `agentflow-${job.taskId}-${job.runId}`;
    const docker = this.o.docker ?? "docker";
    const child = spawn(docker, dockerArgs(job, this.o, name), { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => { stdout = (stdout + d.toString()).slice(-200_000); });
    child.stderr.on("data", (d: Buffer) => { stderr = (stderr + d.toString()).slice(-50_000); });

    let timedOut = false;
    let stopped = false;
    const kill = () => spawn(docker, ["kill", name], { stdio: "ignore" });
    const timer = setTimeout(() => { timedOut = true; kill(); }, job.timeoutMinutes * 60_000);
    // リースを延ばせなくなったら（ほかに取られた、人が止めた）その場で止める（6）
    const beat = setInterval(() => {
      isStillOurs().then((ok) => { if (!ok) { stopped = true; kill(); } }).catch(() => { stopped = true; kill(); });
    }, this.o.heartbeatMs);

    const exitCode = await new Promise<number | null>((res) => child.on("close", res));
    clearTimeout(timer);
    clearInterval(beat);
    const { costUsd } = parseClaudeOutput(stdout);
    return {
      exitCode, timedOut, stopped, costUsd,
      report: readReport(job.outDir),
      log: `${stdout.slice(-4000)}\n--- stderr ---\n${stderr.slice(-4000)}`,
    };
  }
}

/** worktree の .git ファイルから、元のリポジトリの .git を読む。 */
export function gitCommonDir(worktree: string): string {
  const dotgit = readFileSync(join(worktree, ".git"), "utf8").trim();
  const m = /^gitdir:\s*(.+)$/.exec(dotgit);
  if (!m) throw new Error(`${worktree} は worktree ではない`);
  // <repo>/.git/worktrees/<name> の2つ上が <repo>/.git
  return dirname(dirname(resolve(worktree, m[1]!)));
}
