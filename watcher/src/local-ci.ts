// 手元だけのときの CI（GitHub を使わないリポジトリ）。
// agentflow.yml の repositories[].ci に人が書いたコマンドを、コンテナの中で順に動かす。
// テストはネットワークなしで動かす。依存パッケージを入れるコマンドだけは、パッケージの置き場だけに
// 出られるネットワークで動かす。依存パッケージのファイルはエージェントが変えられない（28）ので、
// 入るのは人が承認した版だけになる。
import { spawn } from "node:child_process";
import { userInfo } from "node:os";
import { join } from "node:path";
import { dockerSettings, type AgentflowConfig, type RepoConfig } from "../../taskdb/src/config.js";
import type { Task } from "../../taskdb/src/tasks.js";
import type { Deps } from "./build.js";
import { git } from "./git.js";
import { matches } from "./guard.js";
import { imageForRepo } from "./preflight.js";

export interface CiJob {
  name: string;          // コンテナの名前
  worktree: string;
  image: string;
  command: string;
  /** none ならネットワークなし。packages なら、パッケージの置き場だけに出られるネットワーク */
  network: "none" | { network: string; proxyUrl: string };
  timeoutMinutes: number;
  memory: string;
  cpus: string;
}

export interface CiStepResult {
  exitCode: number | null;
  timedOut: boolean;
  stopped: boolean;
  log: string;
}

export interface CiRunner {
  step(job: CiJob, isStillOurs: () => Promise<boolean>): Promise<CiStepResult>;
}

export interface CiOutcome {
  state: "success" | "failure";
  failures: string[];
}

const TAIL = 1500;

/** docker run の引数。worktree の .git は読み取り専用にして、git の行き先を変えられないようにする。 */
export function ciDockerArgs(job: CiJob): string[] {
  const { uid, gid } = userInfo();
  const args = [
    "run", "--rm", "--name", job.name,
    "--user", `${uid}:${gid}`,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--read-only", "--tmpfs", "/tmp:rw,exec,size=1g",
    "--pids-limit", "1024", "--memory", job.memory, "--cpus", job.cpus,
    "-e", "HOME=/tmp", "-e", "CI=true",
    // インストール時のスクリプトは動かさない（dependencies.install_scripts: false）
    "-e", "npm_config_ignore_scripts=true", "-e", "YARN_ENABLE_SCRIPTS=false",
    "-v", `${job.worktree}:${job.worktree}:rw`,
    "-v", `${join(job.worktree, ".git")}:${join(job.worktree, ".git")}:ro`,
    "-w", job.worktree,
  ];
  if (job.network === "none") {
    args.push("--network", "none");
  } else {
    args.push("--network", job.network.network,
      "-e", `HTTPS_PROXY=${job.network.proxyUrl}`, "-e", `HTTP_PROXY=${job.network.proxyUrl}`,
      "-e", `https_proxy=${job.network.proxyUrl}`, "-e", `http_proxy=${job.network.proxyUrl}`);
  }
  // コマンドは人が agentflow.yml に書いたもの。PC のシェルを通さず、コンテナの sh に1つの引数で渡す
  args.push("--entrypoint", "sh", job.image, "-c", job.command);
  return args;
}

export class DockerCi implements CiRunner {
  constructor(private readonly heartbeatMs: number, private readonly docker = "docker") {}

  async step(job: CiJob, isStillOurs: () => Promise<boolean>): Promise<CiStepResult> {
    const child = spawn(this.docker, ciDockerArgs(job), { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const keep = (d: Buffer) => { out = (out + d.toString()).slice(-20_000); };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    let timedOut = false;
    let stopped = false;
    const kill = () => spawn(this.docker, ["kill", job.name], { stdio: "ignore" });
    const timer = setTimeout(() => { timedOut = true; kill(); }, job.timeoutMinutes * 60_000);
    const beat = setInterval(() => {
      isStillOurs().then((ok) => { if (!ok) { stopped = true; kill(); } }).catch(() => { stopped = true; kill(); });
    }, this.heartbeatMs);
    const exitCode = await new Promise<number | null>((res) => child.on("close", res));
    clearTimeout(timer);
    clearInterval(beat);
    return { exitCode, timedOut, stopped, log: out };
  }
}

/** docker のランナーのときだけ作る。手元の CI と、proof の条件の確認（proof.ts）で使う。 */
export function makeCi(cfg: AgentflowConfig): CiRunner | null {
  if (cfg.execution.local.runner !== "docker") return null;
  return new DockerCi(cfg.claim.heartbeat_minutes * 60_000);
}

function failure(label: string, command: string, r: CiStepResult, minutes: number): string {
  if (r.timedOut) return `CI の「${command}」が ${minutes} 分で終わらなかった（${label}）`;
  const tail = r.log.trim().slice(-TAIL);
  return `CI の「${command}」が終了コード ${r.exitCode} で失敗した（${label}）${tail ? `。出力の最後:\n${tail}` : ""}`;
}

/**
 * worktree（PR のブランチの先頭 sha）で CI を動かす。同じリポジトリの同じ sha の結果は DB から使い回す。
 * ランナーが dry-run のときは動かさずに通す（エージェントも動いていないので）。
 */
export async function localCi(
  d: Deps & { ci?: CiRunner | null }, task: Task, repo: RepoConfig, wtPath: string, sha: string,
  isStillOurs: () => Promise<boolean>,
): Promise<CiOutcome> {
  const c = repo.ci;
  if (!c) return { state: "success", failures: [] };
  const cached = await d.db.query<{ state: "success" | "failure"; failures: string }>(
    "select state, failures from local_ci where repo = $1 and sha = $2", [repo.name, sha]);
  if (cached.rows[0]) return { state: cached.rows[0].state, failures: JSON.parse(cached.rows[0].failures || "[]") as string[] };
  if (!d.ci) {
    d.log(`${task.id}: 手元の CI は docker のランナーのときだけ動かす（今は通したことにする）`);
    return { state: "success", failures: [] };
  }

  const ds = dockerSettings(d.cfg);
  const minutes = c.timeout_minutes ?? 20;
  const base = { worktree: wtPath, image: c.image ?? imageForRepo(repo.name) ?? ds.image, timeoutMinutes: minutes, memory: ds.memory, cpus: ds.cpus };
  const failures: string[] = [];
  const stop = () => { throw new Error("CI の途中で担当が外れたので止めた"); };

  if (c.install) {
    // 依存パッケージのファイルが元のブランチと違えば、置き場に出ない（人の承認が要る、28）
    const changed = task.base_sha ? (await git(wtPath, ["diff", "--name-only", `${task.base_sha}`, "HEAD"])).split("\n").filter(Boolean) : [];
    const deps = changed.filter((f) => matches(f, d.cfg.dependencies.files));
    if (deps.length) {
      failures.push(`依存パッケージのファイルが変わっているので、CI で依存パッケージを入れなかった（人の承認が要る）: ${deps.join(", ")}`);
    } else {
      const r = await d.ci.step({
        ...base, name: `agentflow-ci-${task.id}-install`, command: c.install,
        network: { network: ds.packagesNetwork, proxyUrl: ds.packagesProxyUrl },
      }, isStillOurs);
      if (r.stopped) stop();
      if (r.timedOut || r.exitCode !== 0) failures.push(failure("依存パッケージを入れる", c.install, r, minutes));
    }
  }
  if (!failures.length) {
    for (const [i, command] of c.commands.entries()) {
      const r = await d.ci.step({ ...base, name: `agentflow-ci-${task.id}-${i}`, command, network: "none" }, isStillOurs);
      if (r.stopped) stop();
      if (r.timedOut || r.exitCode !== 0) failures.push(failure("ネットワークなし", command, r, minutes));
    }
  }

  const out: CiOutcome = { state: failures.length ? "failure" : "success", failures };
  await d.db.query(
    "insert into local_ci (repo, sha, state, failures) values ($1, $2, $3, $4) on conflict do nothing",
    [repo.name, sha, out.state, JSON.stringify(failures)]);
  d.log(`${task.id}: 手元の CI が${out.state === "success" ? "通った" : `失敗した（${failures.length} 件）`}`);
  return out;
}
