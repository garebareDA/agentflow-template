// プランナー: 受け入れ条件のないタスク（条件のない Issue、`agentflow task create` で条件を書かなかったもの）を、
// 条件つきの小さなタスクに分ける。planner.enabled が true のときだけ動く。
//   - コードは変えない。リポジトリは読むだけ（コミットしても捨てる）
//   - 分けたタスクは子タスクとして proposed で作り、人の承認待ち（agent_task）に載せる。承認されるまで取られない
//   - 親は needs_human にして、承認待ちを見るよう知らせる。分けられなければ、プランナーの問いを付けて needs_human にする
import { resolve } from "node:path";
import { dockerSettings } from "../../taskdb/src/config.js";
import { finishRun, heartbeat, startRun, transition, type Task } from "../../taskdb/src/tasks.js";
import { ACTOR, issueMaterial, judgeRun, workRepo, type Deps } from "./build.js";
import { commonDirOf, ensureWorktree, git } from "./git.js";
import { buildPrompt } from "./prompt.js";
import { takeProposals } from "./proposals.js";

export const planBranch = (taskId: string) => `agentflow/plan/${taskId}`;

export async function runPlanner(d: Deps, task: Task): Promise<void> {
  const { db, cfg, log } = d;
  let version = task.version;
  const repo = cfg.repositories.find((r) => r.name === task.repo);
  if (!repo) {
    await transition(db, task.id, version, "needs_human", ACTOR, `agentflow.yml にリポジトリ ${task.repo} がない`);
    return;
  }
  const ds = dockerSettings(cfg);
  const dryRun = cfg.execution.local.runner === "dry-run";
  const branch = planBranch(task.id);
  let wtPath = "";
  let head = "";
  if (!dryRun) {
    const wt = await ensureWorktree({
      repoDir: await workRepo(d.root, cfg, repo), worktreesDir: resolve(d.root, ds.worktreesDir),
      repo: repo.name, taskId: task.id, branch, baseBranch: repo.default_branch ?? "main",
    });
    wtPath = wt.path;
    head = await git(wtPath, ["rev-parse", "HEAD"]);
  }

  const material = await issueMaterial(d, task, repo);
  const prompt = buildPrompt({ role: "planner", task, criteria: [], memories: [], branch, material });
  const runId = await startRun(db, task.id, "planner", "local");
  const result = await d.runner.run(
    {
      taskId: task.id, runId, role: "planner", prompt,
      worktree: wtPath, gitCommonDir: dryRun ? "" : commonDirOf(wtPath),
      outDir: resolve(d.root, ds.worktreesDir, "_out", `${task.id}-${runId}`),
      timeoutMinutes: ds.maxRunMinutes,
    },
    async () => {
      const v = await heartbeat(db, task.id, version, "planner", cfg.claim.lease_minutes);
      if (v === null) return false;
      version = v;
      return true;
    },
  );
  // プランナーはコードを変えない。コミットしていたら捨てる
  if (!dryRun && (await git(wtPath, ["rev-parse", "HEAD"])) !== head) await git(wtPath, ["reset", "--quiet", "--hard", head]);

  if (dryRun) {
    await finishRun(db, runId, "dry-run", 0, null);
    await transition(db, task.id, version, "needs_human", ACTOR, "dry-run なのでプランナーを動かしていない。受け入れ条件を書いてください");
    return;
  }
  const j = judgeRun(result);
  await finishRun(db, runId, j.next, result.costUsd, result.report?.summary ?? null, `agentflow-${task.id}-${runId}`);
  if (j.next === "stop") return log(`${task.id}: ${j.note}`);

  const taken = await takeProposals(d, task, "planner", result.report);
  if (taken.tasks.length > 0) {
    await transition(db, task.id, version, "needs_human", ACTOR,
      `プランナーが ${taken.tasks.length} 件のタスクに分けた。承認待ち（agent_task）を見て、よければ承認する: ${taken.tasks.join(", ")}`);
    log(`${task.id}: プランナーが ${taken.tasks.length} 件に分けた（承認待ち）`);
    return;
  }
  // 1回で分けられなければ人に渡す（同じタスクでプランナーは1回だけ動く）
  const why = result.report?.question || result.report?.summary || j.note || "プランナーがタスクを分けなかった";
  await transition(db, task.id, version, "needs_human", ACTOR, `プランナー: ${why}`.slice(0, 1000));
  log(`${task.id}: プランナーが分けられなかった（${why.slice(0, 100)}）`);
}
