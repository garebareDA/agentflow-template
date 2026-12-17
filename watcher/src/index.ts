#!/usr/bin/env node
// agentflow-watch: 定期的に DB を見て、片付けと割り当てをする。
// いまできること（導入の順番の 3 の途中）:
//   - 期限切れのリースを ready に戻す、回数の上限を超えたタスクを needs_human にする（janitor）
//   - 1日の実行回数の上限を見て、ready のタスクを claim する
//   - プロンプトを組み立て、dry-run では記録するだけ（エージェントの実行はまだ）
// watcher はマージの処理を持たない（32）。
import { loadConfig, execModeFor, type AgentflowConfig } from "../../taskdb/src/config.js";
import { pool } from "../../taskdb/src/db.js";
import { branchName } from "../../taskdb/src/ids.js";
import { fitToBudget, scopesForTask, searchMemories } from "../../taskdb/src/memory.js";
import { claimNext, criteriaFor, enforceLimits, expireLeases, runsToday, transition, type Task } from "../../taskdb/src/tasks.js";
import { buildPrompt } from "./prompt.js";
import type pg from "pg";

const ACTOR = "watcher";

export async function tick(db: pg.Pool, cfg: AgentflowConfig, log = console.log): Promise<void> {
  // 片付け
  const expired = await expireLeases(db, ACTOR);
  if (expired.length) log(`リース切れで ready に戻した: ${expired.join(", ")}`);
  if (cfg.limits.enabled) {
    const stuck = await enforceLimits(db, ACTOR, cfg.limits.max_attempts, cfg.limits.max_runs_per_task);
    if (stuck.length) log(`上限を超えたので needs_human にした: ${stuck.join(", ")}`);
  }
  if (!cfg.claim.enabled) return;

  // 1日の上限に近ければ新しい claim を止める（21）
  if (cfg.limits.enabled && (await runsToday(db)) >= cfg.limits.daily_max_runs) {
    log("今日の実行回数が上限に達したので、新しい claim を止める");
    return;
  }

  const busy = await db.query<{ n: string }>(
    "select count(*) as n from tasks where status = 'in_progress' and assignee_type = 'agent'");
  let free = cfg.claim.max_parallel_tasks - Number(busy.rows[0]?.n ?? 0);
  while (free-- > 0) {
    const task = await claimNext(db, "builder", cfg.claim.lease_minutes);
    if (!task) break;
    await dispatch(db, cfg, task, log);
  }
}

async function dispatch(db: pg.Pool, cfg: AgentflowConfig, task: Task, log: typeof console.log): Promise<void> {
  const mode = execModeFor(cfg, task.repo, task.exec_mode);
  const repo = cfg.repositories.find((r) => r.name === task.repo);
  if (!repo) {
    await transition(db, task.id, task.version, "needs_human", ACTOR, `agentflow.yml にリポジトリ ${task.repo} がない`);
    return;
  }
  if (mode === "cloud" && cfg.execution.cloud.require_branch_protection) {
    // GitHub Free の非公開リポジトリでは main を守れないので cloud は選べない（3）。確かめる処理はまだない
    await transition(db, task.id, task.version, "needs_human", ACTOR, "cloud はブランチ保護の確認ができるまで使えない");
    return;
  }
  const memories = cfg.memory.enabled
    ? fitToBudget(
        await searchMemories(db, { scopes: scopesForTask(task, repo.stack), limit: 50, taskId: task.id, agent: "builder" }),
        cfg.memory.max_tokens_per_task)
    : [];
  const prompt = buildPrompt({
    role: "builder",
    task,
    criteria: await criteriaFor(db, task.id),
    memories,
    branch: branchName(task.id, task.attempts),
  });
  const run = await db.query<{ id: number }>(
    "insert into runs (task_id, role, exec_mode) values ($1, 'builder', $2) returning id", [task.id, mode]);

  if (cfg.execution.local.runner === "dry-run") {
    log(`[dry-run] ${task.id} を ${mode} で動かすときのプロンプト:\n${prompt}\n`);
    await db.query("update runs set ended_at = now(), outcome = 'dry-run' where id = $1", [run.rows[0]!.id]);
    // dry-run ではタスクを ready に戻し、同じタスクを繰り返し取らないよう上限で止める
    await transition(db, task.id, task.version, "ready", ACTOR, "dry-run");
    return;
  }
  throw new Error("execution.local.runner: docker はまだ作っていない（README の「まだないもの」）");
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const db = pool("agent");
  const once = process.argv.includes("--once");
  let stop = false;
  process.on("SIGINT", () => { stop = true; });
  process.on("SIGTERM", () => { stop = true; });
  do {
    try {
      await tick(db, cfg);
    } catch (e) {
      console.error(e instanceof Error ? e.message : e);
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, cfg.watcher.poll_seconds * 1000));
  } while (!stop);
  await db.end();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e: unknown) => {
    console.error(e);
    process.exitCode = 1;
  });
}
