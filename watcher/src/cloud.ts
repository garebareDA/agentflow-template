// cloud のランナー: エージェントのコンテナを、人が用意したサーバーの Docker で動かす。
// 借りる、払う、ログインするのは人。watcher は docker コマンドの --host（ssh://）で、そのサーバーに頼むだけ。
//
// - worktree は PC に置いたまま。送るのはタスクのブランチの git の中身（bundle）とプロンプトだけ
//   （allow_bundle_upload: true が要る）。PC のほかのファイル、GitHub と DB の接続情報は送らない
// - エージェントのコミットは bundle で受け取り、PC の worktree に早送りで取り込む。push と PR は
//   今までどおり PC の watcher がする。サーバーは GitHub に触れない
// - サーバーにも、外に出られないネットワークと出口（egress）を人が用意する（README）
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { userInfo } from "node:os";
import type { AgentflowConfig } from "../../taskdb/src/config.js";
import { dockerSettings } from "../../taskdb/src/config.js";
import { git, headSha } from "./git.js";
import { parseClaudeOutput, readReport, writeJobFiles, type DockerOptions, type Job, type RunResult, type Runner } from "./runner.js";

const AUTH_ENV = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"];
const MAX_BUNDLE_BYTES = 200 * 1024 * 1024;

export interface CloudOptions extends DockerOptions {
  host: string;              // ssh://user@host（鍵での ssh は人が用意する）
  maxParallel: number;
  maxMinutes: number;
}

/** サーバーのコンテナを作る引数（--host の後）。PC のパスは渡さない（中身は docker cp で入れる）。秘密は -e 名前 だけ。 */
export function cloudCreateArgs(job: Job, o: CloudOptions, name: string, env = process.env): string[] {
  const { uid, gid } = userInfo();
  const args = [
    "create", "--name", name, "--label", "agentflow=cloud",
    "--user", `${uid}:${gid}`,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--pids-limit", "1024", "--memory", o.memory, "--cpus", o.cpus,
    "--tmpfs", "/home/agent:rw,exec,size=1g",
    "-e", "HOME=/home/agent",
    "-e", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
    "-e", "DISABLE_AUTOUPDATER=1",
    "-e", `AGENTFLOW_TASK_ID=${job.taskId}`,
    "-e", `AGENTFLOW_ROLE=${job.role}`,
    "-e", "AGENTFLOW_BUNDLE=1",
    "-e", `GIT_AUTHOR_NAME=agentflow-${job.role}[bot]`,
    "-e", `GIT_AUTHOR_EMAIL=${job.role}@agentflow.invalid`,
    "-e", `GIT_COMMITTER_NAME=agentflow-${job.role}[bot]`,
    "-e", `GIT_COMMITTER_EMAIL=${job.role}@agentflow.invalid`,
    "-w", "/work",
  ];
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
  args.push(o.image);
  return args;
}

interface Exec { code: number | null; stdout: string; stderr: string }

export class CloudRunner implements Runner {
  private active = 0;
  private waiting: Array<() => void> = [];
  constructor(private readonly o: CloudOptions) {}

  private exec(args: string[], keep = 200_000): { child: ReturnType<typeof spawn>; done: Promise<Exec> } {
    const child = spawn(this.o.docker ?? "docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (d: Buffer) => { stdout = (stdout + d.toString()).slice(-keep); });
    child.stderr!.on("data", (d: Buffer) => { stderr = (stderr + d.toString()).slice(-50_000); });
    const done = new Promise<Exec>((res) => {
      child.on("error", (e) => res({ code: -1, stdout, stderr: `${stderr}${e.message}` }));
      child.on("close", (code) => res({ code, stdout, stderr }));
    });
    return { child, done };
  }

  private async docker(args: string[]): Promise<Exec> {
    const r = await this.exec(["--host", this.o.host, ...args]).done;
    if (r.code !== 0) throw new Error(`docker ${args[0]} が失敗した: ${r.stderr.trim().slice(-500)}`);
    return r;
  }

  /** 同時に動かす数を max_parallel_sessions までにする。 */
  private async slot(): Promise<() => void> {
    while (this.active >= this.o.maxParallel) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
    return () => { this.active--; this.waiting.shift()?.(); };
  }

  /** サーバーに要るものがあるか（docker、イメージ、ネットワーク）。足りないものを返す。 */
  async check(): Promise<string[]> {
    const out: string[] = [];
    const v = await this.exec(["--host", this.o.host, "version", "--format", "{{.Server.Version}}"]).done;
    if (v.code !== 0) return [`${this.o.host} の Docker に届かない（ssh の鍵と、サーバーの docker を確かめる）`];
    if ((await this.exec(["--host", this.o.host, "image", "inspect", this.o.image]).done).code !== 0) {
      out.push(`サーバーにイメージ ${this.o.image} がない`);
    }
    if (this.o.network !== "none" &&
        (await this.exec(["--host", this.o.host, "network", "inspect", this.o.internalNetwork]).done).code !== 0) {
      out.push(`サーバーにネットワーク ${this.o.internalNetwork} がない（出口の egress も要る）`);
    }
    return out;
  }

  async run(job: Job, isStillOurs: () => Promise<boolean>): Promise<RunResult> {
    const release = await this.slot();
    const name = `agentflow-${job.taskId}-${job.runId}`;
    try {
      return await this.runIn(job, name, isStillOurs);
    } finally {
      await this.exec(["--host", this.o.host, "rm", "-f", name]).done;
      release();
    }
  }

  private async runIn(job: Job, name: string, isStillOurs: () => Promise<boolean>): Promise<RunResult> {
    rmSync(job.outDir, { recursive: true, force: true });
    const stage = join(job.outDir, "_stage");
    for (const dir of ["in", "out", "work", "agentflow"]) mkdirSync(join(stage, dir), { recursive: true });
    writeFileSync(join(job.outDir, "prompt.md"), job.prompt);
    writeFileSync(join(stage, "out", "prompt.md"), job.prompt);
    writeJobFiles(join(stage, "out"), job.files);
    cpSync(resolve(this.o.agentflowDir, "AGENTS.md"), join(stage, "agentflow", "AGENTS.md"));
    cpSync(resolve(this.o.agentflowDir, ".claude"), join(stage, "agentflow", ".claude"), { recursive: true });
    // 送るのはタスクのブランチの git の中身だけ
    const start = await headSha(job.worktree);
    await git(job.worktree, ["bundle", "create", join(stage, "in", "repo.bundle"), "HEAD"]);

    await this.docker(cloudCreateArgs(job, this.o, name));
    await this.docker(["cp", "-a", `${stage}/.`, `${name}:/`]);
    rmSync(stage, { recursive: true, force: true });

    const { child, done } = this.exec(["--host", this.o.host, "start", "-a", name]);
    let timedOut = false;
    let stopped = false;
    const kill = () => { this.exec(["--host", this.o.host, "kill", name]); };
    const minutes = Math.min(job.timeoutMinutes, this.o.maxMinutes);
    const timer = setTimeout(() => { timedOut = true; kill(); }, minutes * 60_000);
    const beat = setInterval(() => {
      isStillOurs().then((ok) => { if (!ok) { stopped = true; kill(); } }).catch(() => { stopped = true; kill(); });
    }, this.o.heartbeatMs);
    const r = await done;
    clearTimeout(timer);
    clearInterval(beat);
    void child;

    // 報告とコミットを受け取る
    await this.docker(["cp", `${name}:/out/.`, job.outDir]).catch(() => undefined);
    const { costUsd } = parseClaudeOutput(r.stdout);
    let log = `${r.stdout.slice(-4000)}\n--- stderr ---\n${r.stderr.slice(-4000)}`;
    let exitCode = r.code;
    if (!timedOut && !stopped) {
      const problem = existsSync(join(job.outDir, "dirty"))
        ? "コミットされていない変更が残っていた"
        : await takeCommits(job.worktree, join(job.outDir, "result.bundle"), start).catch((e: unknown) =>
            `コミットを取り込めない（${e instanceof Error ? e.message : e}）`);
      if (problem) {
        exitCode = exitCode === 0 ? 1 : exitCode;
        log = `${problem}\n${log}`;
      }
    }
    return { exitCode, timedOut, stopped, costUsd, report: readReport(job.outDir), log };
  }
}

/**
 * サーバーから戻った bundle のコミットを、PC の worktree に早送りで取り込む。
 * 今の HEAD から続くコミットだけを受け付ける。問題があれば理由を返す。
 */
export async function takeCommits(worktree: string, bundle: string, start: string): Promise<string | null> {
  if (!existsSync(bundle)) return null;              // コミットがなかった
  if (statSync(bundle).size > MAX_BUNDLE_BYTES) return "戻ってきたコミットが大きすぎる";
  if ((await headSha(worktree)) !== start) return "実行中に PC の worktree が動いた";
  await git(worktree, ["bundle", "verify", "-q", bundle]);
  await git(worktree, ["fetch", "-q", "--no-tags", bundle, "refs/heads/result"]);
  const fetched = await git(worktree, ["rev-parse", "FETCH_HEAD"]);
  try {
    await git(worktree, ["merge-base", "--is-ancestor", start, fetched]);
  } catch {
    return "サーバーの履歴が、送ったコミットから続いていない";
  }
  await git(worktree, ["merge", "--ff-only", "-q", fetched]);
  return null;
}

/** cloud のランナーを作る。provider を書いていなければ null（cloud を選んだタスクは人に返す）。 */
export function makeCloud(cfg: AgentflowConfig, root: string): CloudRunner | null {
  const c = cfg.execution.cloud;
  if (c.provider !== "docker-host" || !c.docker_host || cfg.execution.local.runner !== "docker") return null;
  const ds = dockerSettings(cfg);
  return new CloudRunner({
    host: c.docker_host, image: c.image ?? ds.image, network: "limited",
    internalNetwork: ds.internalNetwork, proxyUrl: ds.proxyUrl, agentflowDir: root,
    memory: ds.memory, cpus: ds.cpus, heartbeatMs: cfg.claim.heartbeat_minutes * 60_000,
    maxParallel: c.max_parallel_sessions, maxMinutes: c.max_session_minutes,
  });
}
