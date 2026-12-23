#!/usr/bin/env node
// agentflow-watch: 定期的に GitHub と DB を見て、片付けと割り当てをする。
//   - GitHub と同期する: 人のマージ、閉じた PR、人のレビュー、Issue、担当者（sync.ts）
//   - 1日1回、許可した人以外のマージや直接の push がないか確かめる（audit.ts）
//   - 1日1回、承認待ちをまとめて知らせる（digest.ts）
//   - 期限切れのリースを外す、回数と金額の上限を超えたタスクを needs_human にする
//   - 使い終わった worktree を片付ける（15）
//   - 空きの数だけ、直し → レビュー → QA → 新しいタスクの順に取って動かす
//   - 手元だけで回すリポジトリでは、人が手元でマージしたかを確かめる（syncLocal）
//   - schedule と file_change のトリガーでタスクを作る（triggers.ts）
// watcher はマージの処理を持たない（32）。
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type pg from "pg";
import { dockerSettings, execModeFor, isLocalRepo, loadConfig, testWriterEnabled, type AgentflowConfig } from "../../taskdb/src/config.js";
import { pool } from "../../taskdb/src/db.js";
import { formatStatuses, isProblem, repoPath, strayRepos, syncRepos } from "../../taskdb/src/repos.js";
import {
  busyAgents, claimFix, claimNext, claimTestWrite, claimPlan, claimStage, costForTask, costToday, enforceLimits, expireLeases,
  expireStageLeases, runsToday, shortenStageLease, transition, type Task,
} from "../../taskdb/src/tasks.js";
import { dailyAudit } from "./audit.js";
import { dailyDigest } from "./digest.js";
import { backupIfDue } from "./backup.js";
import { ACTOR, runBuilder, workRepo, type Deps } from "./build.js";
import { BrowserQa, browserQaSettings, browserTarget } from "./browser-qa.js";
import { runPlanner } from "./plan.js";
import { runTestWriter } from "./testwrite.js";
import { sweepAcceptance } from "./acceptance.js";
import { withSkills } from "./skills.js";
import { syncSkillFiles } from "./skill-sync.js";
import { DesktopWatch, desktopEnabled } from "./desktop.js";
import { imageForRepo, preflight, setRepoImages, type Preflight } from "./preflight.js";
import { STATUS_FILE, type WatcherStatus } from "./statusline.js";
import { runQa, runReview } from "./stages.js";
import { syncIssues, syncLocal, syncPrs } from "./sync.js";
import { LinearMcp, mcpSettings } from "./linear.js";
import { linearTriggers, syncLinear } from "./linear-sync.js";
import { syncFileChanges, syncSchedules } from "./triggers.js";
import { listWorktreeDirs, removeWorktree } from "./git.js";
import { AppTokens, findTokens, GhLogin, GitHub } from "./github.js";
import { makeCi } from "./local-ci.js";
import { makeCloud } from "./cloud.js";
import { DockerRunner, DryRunner, type Job, type Runner } from "./runner.js";

/** 新しい claim を止める理由。なければ null。 */
export async function claimBlocked(db: pg.Pool, cfg: AgentflowConfig): Promise<string | null> {
  if (!cfg.claim.enabled) return "claim.enabled が false";
  if (!cfg.limits.enabled) return null;
  if ((await runsToday(db)) >= cfg.limits.daily_max_runs) return "今日の実行回数が上限に達した";
  if (cfg.limits.daily_budget_usd != null && (await costToday(db)) >= cfg.limits.daily_budget_usd) {
    return "今日の金額の上限に達した";
  }
  return null;
}

/** DB で終わったタスクの worktree を片付ける。needs_human のものは人が見るために残す。 */
export async function janitor(d: Deps): Promise<string[]> {
  const ds = dockerSettings(d.cfg);
  const done: string[] = [];
  for (const repo of d.cfg.repositories) {
    for (const path of listWorktreeDirs(resolve(d.root, ds.worktreesDir), repo.name)) {
      const r = await d.db.query<{ status: string }>("select status from tasks where worktree = $1", [path]);
      const status = r.rows[0]?.status;
      if (status && !["merged", "released", "closed"].includes(status)) continue;
      try {
        await removeWorktree(await workRepo(d.root, d.cfg, repo), path);
        done.push(path);
      } catch (e) {
        d.log(`worktree を片付けられない: ${path}（${e instanceof Error ? e.message : e}）`);
      }
    }
  }
  return done;
}

/**
 * タスクのリポジトリが repositories/ にないときの理由。あれば null。
 * 複数のリポジトリのうち1つだけ置き忘れても、ほかのリポジトリのタスクは止めない。
 */
export function missingRepo(d: Deps, task: Task): string | null {
  if (d.cfg.execution.local.runner !== "docker") return null;  // dry-run は worktree を作らない
  const repo = d.cfg.repositories.find((r) => r.name === task.repo);
  if (!repo || existsSync(repoPath(d.root, repo.name))) return null;
  const how = isLocalRepo(repo) ? "git のリポジトリを置き" : "npm run af -- repos sync で clone し";
  return `repositories/${repo.name} がない。${how}、task move で戻す`;
}

async function overBudget(d: Deps, task: Task): Promise<boolean> {
  const max = d.cfg.limits.max_cost_usd_per_task;
  if (!d.cfg.limits.enabled || max == null) return false;
  if ((await costForTask(d.db, task.id)) < max) return false;
  await transition(d.db, task.id, task.version, "needs_human", ACTOR, `タスクの金額の上限 $${max} に達した`);
  return true;
}

async function step(d: Deps, what: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    d.log(`${what}: ${e instanceof Error ? e.message : e}`);
  }
}

/** 次に動かす仕事を1つ取る。直し、レビュー、QA を新しいタスクより先にする（PR を早く閉じるため）。 */
export async function claimWork(
  d: Deps, exclude: string[] = [],
): Promise<{ task: Task; run: (d: Deps, t: Task) => Promise<void> } | null> {
  const lease = d.cfg.claim.lease_minutes;
  const fix = await claimFix(d.db, lease, exclude);
  if (fix) return { task: fix, run: dispatch };
  if (d.github || d.cfg.repositories.some(isLocalRepo)) {
    const review = await claimStage(d.db, "in_review", "reviewer", lease, exclude);
    if (review) return { task: review, run: runReview };
    const qa = await claimStage(d.db, "qa", "qa", lease, exclude);
    if (qa) return { task: qa, run: runQa };
  }
  // [test] の条件があるタスクは、ビルダーより先にテストを書く役に渡す
  const tests = testWriterEnabled(d.cfg);
  if (tests) {
    const tw = await claimTestWrite(d.db, lease, exclude);
    if (tw) return { task: tw, run: runTestWriter };
  }
  const next = await claimNext(d.db, "builder", lease, undefined, { skipUnwrittenTests: tests });
  if (next) return { task: next, run: dispatch };
  // ほかの仕事がないときだけ、条件のないタスクをプランナーに分けてもらう
  if (d.cfg.planner?.enabled) {
    const plan = await claimPlan(d.db, lease, exclude);
    if (plan) return { task: plan, run: runPlanner };
  }
  return null;
}

/** レビューと QA が、エージェントを起こす前に失敗したとき（GitHub につながらないなど）に、試し直すまでの分。 */
export const STAGE_RETRY_MINUTES = 5;

/**
 * 取った仕事が例外で終わったときの後始末。レビューと QA で、まだエージェントを起こしていなければ、リースの期限を待たずに試し直す。
 * 起こした後はコンテナが残っているかもしれないので、縮めない。実装は、試し直すたびに試行の回数を使うので縮めない。
 */
export async function workFailed(d: Deps, task: Task, started: boolean, e: unknown): Promise<void> {
  d.log(`${task.id}: ${e instanceof Error ? e.message : e}`);
  if (started || !task.assignee || !["in_review", "qa"].includes(task.status)) return;
  await step(d, task.id, async () => {
    if (await shortenStageLease(d.db, task.id, task.assignee!, STAGE_RETRY_MINUTES)) d.log(`${task.id}: ${STAGE_RETRY_MINUTES} 分後に試し直す`);
  });
}

const warned = new Set<string>();

/** watcher の本体のファイルを作った時刻（npm run build で変わる）。 */
export function builtAt(entry: string | undefined): number {
  try { return entry ? statSync(entry).mtimeMs : 0; } catch { return 0; }
}

export function rebuilt(entry: string | undefined, since: number): boolean {
  const now = builtAt(entry);
  return since > 0 && now > since;
}

function writeWatcherStatus(root: string, cfg: AgentflowConfig, pre: Preflight | null): void {
  const dir = resolve(root, dockerSettings(cfg).worktreesDir);
  mkdirSync(dir, { recursive: true });
  const s: WatcherStatus = {
    at: new Date().toISOString(), blocking: pre?.blocking ?? [], warnings: pre?.warnings ?? [], poll_seconds: cfg.watcher.poll_seconds,
  };
  writeFileSync(resolve(dir, STATUS_FILE), JSON.stringify(s));
}

export async function tick(d: Deps): Promise<void> {
  const { db, cfg, log } = d;
  await step(d, "PR の同期", () => syncPrs(d));
  await step(d, "手元のマージの確認", () => syncLocal(d));
  await step(d, "Issue の同期", () => syncIssues(d));
  await step(d, "Linear の同期", () => syncLinear(d));
  await step(d, "schedule のトリガー", () => syncSchedules(d));
  await step(d, "file_change のトリガー", () => syncFileChanges(d));
  await step(d, "毎日の確認", () => dailyAudit(d));
  await step(d, "承認待ちのまとめ", () => dailyDigest(d));
  await step(d, "DB の控え", () => backupIfDue(d));

  const expired = await expireLeases(db, ACTOR);
  if (expired.length) log(`リース切れで担当を外した: ${expired.join(", ")}`);
  await expireStageLeases(db);
  if (cfg.limits.enabled) {
    const stuck = await enforceLimits(db, ACTOR, cfg.limits.max_attempts, cfg.limits.max_runs_per_task);
    if (stuck.length) log(`上限を超えたので needs_human にした: ${stuck.join(", ")}`);
  }
  if (cfg.execution.local.runner === "docker") {
    const cleaned = await janitor(d);
    if (cleaned.length) log(`使い終わった worktree を片付けた: ${cleaned.length} 件`);
  }
  await step(d, "リポジトリの外のテストの片付け", () => sweepAcceptance(d));
  await step(d, "スキルの同期", () => syncSkillFiles(d));

  // 動かす前の確かめ（image、Lean の版、マイグレーション、設定）。止める理由があれば新しい仕事を取らない
  const pre: { r: Preflight | null } = { r: null };
  await step(d, "動かす前の確かめ", async () => {
    pre.r = await preflight(d, d.imageLabel);
    setRepoImages(pre.r.byRepo);
    for (const w of pre.r.warnings) if (!warned.has(w)) { warned.add(w); log(w); }
  });
  // ステータスライン（statusline.ts）が読む。watcher が動いているかもここの時刻で見る
  await step(d, "状態のファイル", async () => writeWatcherStatus(d.root, cfg, pre.r));
  if (d.desktop) await step(d, "PC の通知", () => d.desktop!.check(db, pre.r?.blocking ?? []));
  if (pre.r?.blocking.length) return log(`新しい claim を止めている: ${pre.r.blocking.join(" / ")}`);

  const blocked = await claimBlocked(db, cfg);
  if (blocked) return log(`新しい claim を止めている: ${blocked}`);

  // 空きの数だけ動かす。取ったけれどエージェントを起こさずに終わったもの（CI 待ちなど）は空きを使わない。
  // そうしないと、待っている PR が空きを埋めて、新しいタスクがいつまでも取られない
  let free = cfg.claim.max_parallel_tasks - (await busyAgents(db));
  const running: Array<Promise<unknown>> = [];
  const tried: string[] = [];
  for (let guard = 0; free > 0 && guard < 50; guard++) {
    const work = await claimWork(d, tried);
    if (!work) break;
    const { task, run } = work;
    tried.push(task.id);
    const missing = missingRepo(d, task);
    if (missing) {
      await step(d, task.id, () => transition(db, task.id, task.version, "needs_human", ACTOR, missing));
      log(`${task.id}: ${missing}`);
      continue;
    }
    let started = () => {};
    let agentStarted = false;
    const startedP = new Promise<"started">((r) => { started = () => { agentStarted = true; r("started"); }; });
    // どの役の実行にも、人が承認したスキルを足す（skills.ts）
    // リポジトリの Lean の版に合う image も選ぶ（preflight.ts）
    const toolsImage = cfg.repositories.find((r) => r.name === task.repo)?.tools_image;
    const prepare = async (job: Job) => ({ ...(await withSkills(d, task, job)), image: job.image ?? imageForRepo(task.repo), toolsImage });
    const runner: Runner = { run: async (job, still) => { started(); return d.runner.run(await prepare(job), still); } };
    const cloud: Runner | null = d.cloud
      ? { run: async (job, still) => { started(); return d.cloud!.run(await withSkills(d, task, job), still); } }
      : null;
    const p = run({ ...d, runner, cloud }, task)
      .catch((e: unknown) => workFailed(d, task, agentStarted, e))
      .then(() => "done" as const);
    running.push(p);
    if ((await Promise.race([p, startedP])) === "started") free--;
  }
  await Promise.all(running);
}

export async function dispatch(d: Deps, task: Task): Promise<void> {
  if (await overBudget(d, task)) return;
  const mode = execModeFor(d.cfg, task.repo, task.exec_mode);
  if (mode === "cloud" && d.cfg.execution.local.runner !== "dry-run") {
    // 人が用意したサーバーの Docker で実装する。push と PR は今までどおり PC の watcher がする
    if (!d.cloud) {
      await transition(d.db, task.id, task.version, "needs_human", ACTOR,
        "cloud を選んだが、cloud のランナーを書いていない（execution.cloud.provider。README）");
      return;
    }
    await runBuilder({ ...d, runner: d.cloud }, task);
    return;
  }
  await runBuilder(d, task);
}

export function makeRunner(cfg: AgentflowConfig, root: string): Runner {
  if (cfg.execution.local.runner === "dry-run") return new DryRunner();
  const ds = dockerSettings(cfg);
  return new DockerRunner({
    image: ds.image, network: cfg.execution.local.network, internalNetwork: ds.internalNetwork,
    proxyUrl: ds.proxyUrl, agentflowDir: root, memory: ds.memory, cpus: ds.cpus,
    heartbeatMs: cfg.claim.heartbeat_minutes * 60_000,
  });
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const root = resolve(process.env.AGENTFLOW_ROOT ?? ".");
  // gh のログインは人の全リポジトリに効くので、GitHub のリポジトリを扱うときだけ使い、使うことを書き出す
  const onGitHub = cfg.execution.local.runner === "docker" && cfg.repositories.some((r) => !isLocalRepo(r));
  const tokens = onGitHub ? await findTokens() : AppTokens.fromEnv();
  if (tokens instanceof GhLogin) console.error("GitHub: .env に設定がないので、gh のログインを使う（全リポジトリに効く。絞るなら GitHub App）");
  if (!tokens && onGitHub) {
    console.error("GITHUB_APP_ID と GITHUB_APP_PRIVATE_KEY_PATH（試すときは gh auth login か GITHUB_TOKEN）がないと push できない");
  }
  // Linear は、PC の Claude Code に足した Linear の MCP で読み書きする（ログインは人が一度だけ。README）
  const linear = linearTriggers(cfg).length ? new LinearMcp(mcpSettings(cfg)) : null;
  // Web アプリの QA は、PC の Claude Code の Claude in Chrome で確かめる（qa.mode: browser。README）
  const browserQa = cfg.repositories.some((r) => browserTarget(r)) ? new BrowserQa(browserQaSettings(cfg)) : null;
  // cloud のサーバーに要るものがそろっているかを、始めに一度だけ確かめる（足りなくても止めない）
  // repositories/ が agentflow.yml の一覧とそろっているかを、始めに一度だけ確かめる（clone も fetch もしない）
  if (cfg.execution.local.runner === "docker") {
    const repos = await syncRepos(root, cfg, { network: false });
    const strays = strayRepos(root, cfg);
    if (repos.some(isProblem) || strays.length) console.error(`repositories:\n${formatStatuses(repos, strays)}`);
  }
  const cloud = makeCloud(cfg, root);
  cloud?.check().then((ps) => ps.forEach((p) => console.error(`cloud: ${p}`))).catch(() => undefined);
  const d: Deps = {
    db: pool("agent"), cfg, root, log: console.log, browserQa,
    runner: makeRunner(cfg, root), github: tokens ? new GitHub(tokens) : null, linear, ci: makeCi(cfg),
    cloud, desktop: desktopEnabled(cfg) ? new DesktopWatch() : null,
  };
  const once = process.argv.includes("--once");
  let stop = false;
  process.on("SIGINT", () => { stop = true; });
  process.on("SIGTERM", () => { stop = true; });
  const built = builtAt(process.argv[1]);
  let toldRebuilt = false;
  do {
    try {
      await tick(d);
    } catch (e) {
      console.error(e instanceof Error ? e.message : e);
    }
    if (once) break;
    // ビルドし直したら、新しいコードで動くよう起き直す。周回の間はエージェントが動いていない
    // launchd などが起こし直すとき（AGENTFLOW_SUPERVISED=1、scripts/service.sh）だけ自分で止まる
    if (rebuilt(process.argv[1], built)) {
      if (process.env.AGENTFLOW_SUPERVISED === "1") {
        d.log("watcher を作り直したので、新しいコードで起き直す");
        break;
      }
      if (!toldRebuilt) d.log("watcher を作り直した。起こし直すと新しいコードで動く");
      toldRebuilt = true;
    }
    await new Promise((r) => setTimeout(r, cfg.watcher.poll_seconds * 1000));
  } while (!stop);
  await d.db.end();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e: unknown) => {
    console.error(e);
    process.exitCode = 1;
  });
}
