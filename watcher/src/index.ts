#!/usr/bin/env node
// agentflow-watch: 定期的に GitHub と DB を見て、片付けと割り当てをする。
//   - GitHub と同期する: 人のマージ、閉じた PR、人のレビュー、Issue、担当者（sync.ts）
//   - 1日1回、許可した人以外のマージや直接の push がないか確かめる（audit.ts）
//   - 期限切れのリースを外す、回数と金額の上限を超えたタスクを needs_human にする
//   - 使い終わった worktree を片付ける（15）
//   - 空きの数だけ、直し → レビュー → QA → 新しいタスクの順に取って動かす
// watcher はマージの処理を持たない（32）。
import { resolve } from "node:path";
import type pg from "pg";
import { dockerSettings, execModeFor, loadConfig, type AgentflowConfig } from "../../taskdb/src/config.js";
import { pool } from "../../taskdb/src/db.js";
import {
  busyAgents, claimFix, claimNext, claimStage, costForTask, costToday, enforceLimits, expireLeases,
  expireStageLeases, runsToday, transition, type Task,
} from "../../taskdb/src/tasks.js";
import { dailyAudit } from "./audit.js";
import { ACTOR, runBuilder, type Deps } from "./build.js";
import { runQa, runReview } from "./stages.js";
import { syncIssues, syncPrs } from "./sync.js";
import { listWorktreeDirs, removeWorktree } from "./git.js";
import { AppTokens, GitHub } from "./github.js";
import { DockerRunner, DryRunner, type Runner } from "./runner.js";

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
      if (status && !["merged", "released"].includes(status)) continue;
      try {
        await removeWorktree(resolve(d.root, "repositories", repo.name), path);
        done.push(path);
      } catch (e) {
        d.log(`worktree を片付けられない: ${path}（${e instanceof Error ? e.message : e}）`);
      }
    }
  }
  return done;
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
export async function claimWork(d: Deps): Promise<{ task: Task; run: (d: Deps, t: Task) => Promise<void> } | null> {
  const lease = d.cfg.claim.lease_minutes;
  const fix = await claimFix(d.db, lease);
  if (fix) return { task: fix, run: dispatch };
  if (d.github) {
    const review = await claimStage(d.db, "in_review", "reviewer", lease);
    if (review) return { task: review, run: runReview };
    const qa = await claimStage(d.db, "qa", "qa", lease);
    if (qa) return { task: qa, run: runQa };
  }
  const next = await claimNext(d.db, "builder", lease);
  return next ? { task: next, run: dispatch } : null;
}

export async function tick(d: Deps): Promise<void> {
  const { db, cfg, log } = d;
  await step(d, "PR の同期", () => syncPrs(d));
  await step(d, "Issue の同期", () => syncIssues(d));
  await step(d, "毎日の確認", () => dailyAudit(d));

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

  const blocked = await claimBlocked(db, cfg);
  if (blocked) return log(`新しい claim を止めている: ${blocked}`);

  let free = cfg.claim.max_parallel_tasks - (await busyAgents(db));
  const running: Array<Promise<void>> = [];
  while (free-- > 0) {
    const work = await claimWork(d);
    if (!work) break;
    const { task, run } = work;
    running.push(run(d, task).catch((e: unknown) => log(`${task.id}: ${e instanceof Error ? e.message : e}`)));
  }
  await Promise.all(running);
}

async function dispatch(d: Deps, task: Task): Promise<void> {
  if (await overBudget(d, task)) return;
  const mode = execModeFor(d.cfg, task.repo, task.exec_mode);
  if (mode === "cloud") {
    // GitHub Free の非公開リポジトリでは main を守れないので cloud は使わない（3）
    await transition(d.db, task.id, task.version, "needs_human", ACTOR, "cloud のランナーはまだない（ブランチ保護の確認が要る）");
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
  const tokens = AppTokens.fromEnv();
  if (!tokens && cfg.execution.local.runner === "docker") {
    console.error("GITHUB_APP_ID と GITHUB_APP_PRIVATE_KEY_PATH（試すときは GITHUB_TOKEN）がないと push できない");
  }
  const d: Deps = {
    db: pool("agent"), cfg, root, log: console.log,
    runner: makeRunner(cfg, root), github: tokens ? new GitHub(tokens) : null,
  };
  const once = process.argv.includes("--once");
  let stop = false;
  process.on("SIGINT", () => { stop = true; });
  process.on("SIGTERM", () => { stop = true; });
  do {
    try {
      await tick(d);
    } catch (e) {
      console.error(e instanceof Error ? e.message : e);
    }
    if (once) break;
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
