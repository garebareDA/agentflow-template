// テストを書く役（19、31）: [test] の受け入れ条件があるタスクで、ビルダーより先に動く。
//   - 既定のブランチから agentflow/tests/<タスク> を作り、tests/acceptance/ にだけテストを書かせる
//   - 書いたテストが今の main で失敗したか、何を確かめるかを結果に書いてもらい、DB の条件に記録する
//   - ブランチを人のリポジトリ（GitHub なら origin）に置き、一覧を承認待ち（acceptance_tests）に載せる
//   - 人が `agentflow-admin tests approve` でハッシュを固定すると ready に戻り、ビルダーはこのブランチから始める
// テストを書く役は1つのタスクで1回だけ。書けなければ人に渡す。
import { resolve } from "node:path";
import { dockerSettings, isLocalRepo, type RepoConfig } from "../../taskdb/src/config.js";
import { criteriaFor, finishRun, heartbeat, logEvent, startRun, transition, type Task } from "../../taskdb/src/tasks.js";
import { ACTOR, issueMaterial, judgeRun, repoDir, workRepo, type Deps } from "./build.js";
import { commitsAhead, commonDirOf, diffStat, ensureWorktree, isDirty, parseRemote, pushBranch, pushLocal } from "./git.js";
import { buildPrompt } from "./prompt.js";
import type { AgentReport } from "./runner.js";

export const testsBranch = (taskId: string) => `agentflow/tests/${taskId}`;
export const TESTS_DIR = "tests/acceptance/";

/** テストのパスとして受け付けるか: tests/acceptance/ の下で、.. や絶対パスを含まない。 */
export function okTestPath(p: string): boolean {
  return p.startsWith(TESTS_DIR) && !p.split("/").includes("..") && !p.includes("\\") && p.length > TESTS_DIR.length;
}

/**
 * 結果に書かれたテストを、条件と変わったファイルに照らして確かめる。
 * 返すのは記録してよいものと、人に見せる問題。
 */
export function checkTests(
  tests: AgentReport["tests"], testIdx: number[], changed: string[],
): { ok: NonNullable<AgentReport["tests"]>; problems: string[] } {
  const problems: string[] = [];
  const outside = changed.filter((f) => !f.startsWith(TESTS_DIR));
  if (outside.length) problems.push(`tests/acceptance/ の外を変えた: ${outside.slice(0, 5).join(", ")}`);
  const ok: NonNullable<AgentReport["tests"]> = [];
  for (const t of tests ?? []) {
    if (!testIdx.includes(t.idx)) { problems.push(`#${t.idx} は [test] の条件ではない`); continue; }
    if (!okTestPath(t.path)) { problems.push(`#${t.idx} のパス ${t.path} が tests/acceptance/ の下にない`); continue; }
    if (!changed.includes(t.path)) { problems.push(`#${t.idx} のテスト ${t.path} がコミットされていない`); continue; }
    if (ok.some((o) => o.idx === t.idx)) { problems.push(`#${t.idx} のテストが2つある`); continue; }
    ok.push(t);
  }
  const missing = testIdx.filter((i) => !ok.some((t) => t.idx === i));
  if (missing.length) problems.push(`テストのない [test] の条件: ${missing.map((i) => `#${i}`).join(", ")}`);
  return { ok, problems };
}

/** 承認待ちに載せる一覧。人はこれを見て、テストが条件と合っているかを確かめる。 */
export function testsSummary(
  branch: string, tests: NonNullable<AgentReport["tests"]>, criteria: Array<{ idx: number; body: string }>,
): string {
  const lines = [`ブランチ ${branch} の受け入れテスト（承認すると、このハッシュで固定する）:`];
  for (const t of tests) {
    const c = criteria.find((x) => x.idx === t.idx);
    lines.push(`- #${t.idx}「${c?.body ?? ""}」→ ${t.path}`);
    lines.push(`  確かめること: ${t.checks || "（書かれていない）"}`);
    lines.push(`  今の main で: ${t.failed_on_main ? "失敗した" : "失敗を確かめていない"}`);
  }
  return lines.join("\n").slice(0, 8000);
}

export async function runTestWriter(d: Deps, task: Task): Promise<void> {
  const { db, cfg, log } = d;
  let version = task.version;
  const repo = cfg.repositories.find((r) => r.name === task.repo);
  if (!repo) {
    await transition(db, task.id, version, "needs_human", ACTOR, `agentflow.yml にリポジトリ ${task.repo} がない`);
    return;
  }
  const ds = dockerSettings(cfg);
  const dryRun = cfg.execution.local.runner === "dry-run";
  const branch = testsBranch(task.id);
  let wtPath = "";
  let baseSha = "";
  if (!dryRun) {
    const wt = await ensureWorktree({
      repoDir: await workRepo(d.root, cfg, repo), worktreesDir: resolve(d.root, ds.worktreesDir),
      repo: repo.name, taskId: task.id, branch, baseBranch: repo.default_branch ?? "main",
    });
    wtPath = wt.path;
    baseSha = wt.baseSha;
  }

  const criteria = await criteriaFor(db, task.id);
  const required = criteria.filter((c) => c.origin === "written" || c.approval === "approved");
  const testIdx = required.filter((c) => c.kind === "test").map((c) => c.idx);
  const material = await issueMaterial(d, task, repo);
  const prompt = buildPrompt({ role: "test-writer", task, criteria, memories: [], branch, material });
  const runId = await startRun(db, task.id, "test-writer", "local");
  const result = await d.runner.run(
    {
      taskId: task.id, runId, role: "test-writer", prompt,
      worktree: wtPath, gitCommonDir: dryRun ? "" : commonDirOf(wtPath),
      outDir: resolve(d.root, ds.worktreesDir, "_out", `${task.id}-${runId}`),
      timeoutMinutes: ds.maxRunMinutes,
    },
    async () => {
      const v = await heartbeat(db, task.id, version, "test-writer", cfg.claim.lease_minutes);
      if (v === null) return false;
      version = v;
      return true;
    },
  );

  if (dryRun) {
    await finishRun(db, runId, "dry-run", 0, null);
    await transition(db, task.id, version, "needs_human", ACTOR,
      "dry-run なのでテストを書く役を動かしていない。テストを tests/acceptance/ に書いて tests lock で固定するか、そのまま ready に戻す");
    return;
  }
  const j = judgeRun(result);
  await finishRun(db, runId, j.next, result.costUsd, result.report?.summary ?? null, `agentflow-${task.id}-${runId}`);
  if (j.next === "stop") return log(`${task.id}: ${j.note}`);
  const toHuman = async (why: string) => {
    await transition(db, task.id, version, "needs_human", ACTOR, `テストを書く役: ${why}`.slice(0, 1000));
    log(`${task.id}: テストを書く役から人へ（${why.slice(0, 120)}）`);
  };
  if (j.next !== "check") return toHuman(result.report?.question || j.note);
  if (await isDirty(wtPath)) return toHuman("コミットされていない変更が残っていた");
  if ((await commitsAhead(wtPath, baseSha)) === 0) return toHuman("テストのコミットがなかった");

  const stat = await diffStat(wtPath, baseSha);
  const { ok, problems } = checkTests(result.report?.tests, testIdx, stat.files);
  for (const t of ok) {
    await db.query("update acceptance_criteria set test_path = $3, failed_on_main = $4 where task_id = $1 and idx = $2",
      [task.id, t.idx, t.path, t.failed_on_main]);
  }
  if (problems.length) return toHuman(problems.join(" / "));

  try {
    await placeBranch(d, repo, wtPath, branch);
  } catch (e) {
    return toHuman(`テストのブランチを置けなかった（${e instanceof Error ? e.message : e}）`);
  }
  const summary = testsSummary(branch, ok, criteria);
  await db.query(
    "insert into approval_requests (task_id, kind, target, summary, requested_by) values ($1, 'acceptance_tests', $2, $3, 'test-writer')",
    [task.id, branch, summary]);
  await logEvent(db, task.id, "test-writer", null, null, `受け入れテストを ${branch} に置いた（${ok.length} 件）`);
  await transition(db, task.id, version, "needs_human", ACTOR,
    `受け入れテストを ${branch} に書いた。一覧（承認待ち）とテストを見て、よければ agentflow-admin tests approve --task ${task.id} --by <自分> で固定する`);
  log(`${task.id}: 受け入れテストを ${ok.length} 件書いた（人の承認待ち）`);
}

/** テストのブランチを人から見える場所に置く。手元だけなら repositories/<名前>、GitHub なら origin。 */
async function placeBranch(d: Deps, repo: RepoConfig, wtPath: string, branch: string): Promise<void> {
  if (isLocalRepo(repo)) return pushLocal(wtPath, repoDir(d.root, repo), branch);
  if (!d.github) throw new Error("GitHub のトークンがないので、テストのブランチを push できない");
  const { owner, name, https } = parseRemote(repo.remote);
  await (d.push ?? pushBranch)(wtPath, https, branch, await d.github.tokenFor(owner, name));
}
