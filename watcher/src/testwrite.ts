// テストを書く役（19、31）: [test] か [proof] の受け入れ条件があるタスクで、ビルダーより先に動く。
//   - [proof] には、テストの代わりに Lean の仕様（定理 acceptance_<番号> の文）を書く（proof.ts）
//   - 置き場所はリポジトリのルール（main の版）で決める（acceptance.ts）
//     - 書く場所が決まっていれば、既定のブランチから agentflow/tests/<タスク> を作り、そこに書いてコミットする。
//       根拠のルールのファイルを結果の rule に書く。ブランチを人のリポジトリ（GitHub なら origin）に置く
//     - 決まっていなければ .agentflow/acceptance/ に書き、コミットしない。watcher が .acceptance/<タスク>/ に移す
//   - 書いたテストが今の main で失敗したか、何を確かめるかを結果に書いてもらい、DB の条件に記録する
//   - 一覧を承認待ち（acceptance_tests）に載せる。人が `agentflow-admin tests approve` でハッシュを固定すると ready に戻る
//     リポジトリの中に書いたときは、ビルダーはテストのブランチから始める
// テストを書く役は1つのタスクで1回だけ。書けなければ人に渡す。
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { dockerSettings, isLocalRepo, type RepoConfig } from "../../taskdb/src/config.js";
import { criteriaFor, finishRun, heartbeat, logEvent, startRun, transition, type Task } from "../../taskdb/src/tasks.js";
import { collectOutside, isOutsidePath, materializeOutside, OUTSIDE_DIR, outsideFiles } from "./acceptance.js";
import { ACTOR, issueMaterial, judgeRun, repoDir, workRepo, type Deps } from "./build.js";
import { commitsAhead, commonDirOf, diffStat, ensureWorktree, isDirty, parseRemote, pushBranch, pushLocal } from "./git.js";
import { matches } from "./guard.js";
import { checkProofSpec, okProofPath } from "./proof.js";
import { buildPrompt } from "./prompt.js";
import type { AgentReport } from "./runner.js";

export const testsBranch = (taskId: string) => `agentflow/tests/${taskId}`;
/** agentflow の既定の置き場所。守るパスに入れてある */
export const TESTS_DIR = "tests/acceptance/";

/** テストのパスとして受け付けるか: リポジトリからの相対パスで、.. や \ を含まず、シェルに渡しても困らない文字だけ。 */
export function okTestPath(p: string): boolean {
  return p.length > 0 && !p.startsWith("/") && !p.endsWith("/") && !p.split("/").includes("..") &&
    /^[A-Za-z0-9_./@+-]+$/.test(p) && p !== OUTSIDE_DIR.slice(0, -1);
}

/**
 * 結果に書かれたテストを、条件と、コミットで変わったファイル、.agentflow/acceptance/ に置いたファイルに照らして確かめる。
 * 返すのは記録してよいものと、人に見せる問題。
 */
export function checkTests(
  tests: AgentReport["tests"], testIdx: number[], changed: string[], proofIdx: number[] = [],
  opts: { outside?: string[]; protectedPaths?: string[] } = {},
): { ok: NonNullable<AgentReport["tests"]>; problems: string[] } {
  const problems: string[] = [];
  const outside = opts.outside ?? [];
  // tests/acceptance/ は agentflow がテストのために守っている場所なので、そこに書くのはよい
  const guarded = (opts.protectedPaths ?? []).filter((p) => p !== TESTS_DIR);
  const inRepo = (tests ?? []).filter((t) => !isOutsidePath(t.path)).map((t) => t.path);
  // 変えてよいのは、リポジトリの中に書いたテストと、同じフォルダ（とその下）のファイルだけ
  const allowed = (f: string) => inRepo.some((p) => f === p || f.startsWith(`${dirname(p)}/`));
  const stray = changed.filter((f) => !allowed(f));
  if (stray.length) problems.push(`テストの外を変えた: ${stray.slice(0, 5).join(", ")}`);
  const ok: NonNullable<AgentReport["tests"]> = [];
  for (const t of tests ?? []) {
    if (!testIdx.includes(t.idx)) { problems.push(`#${t.idx} は [test] か [proof] の条件ではない`); continue; }
    if (!okTestPath(t.path)) { problems.push(`#${t.idx} のパス ${t.path} は使えない（リポジトリからの相対パスで、英数字と _ . / @ + - だけ）`); continue; }
    if (proofIdx.includes(t.idx) && !okProofPath(t.path)) {
      problems.push(`#${t.idx} は [proof] なので、仕様は .lean のファイルに書く: ${t.path}`);
      continue;
    }
    if (isOutsidePath(t.path)) {
      if (!outside.includes(t.path)) { problems.push(`#${t.idx} のテスト ${t.path} が ${OUTSIDE_DIR} に置かれていない`); continue; }
    } else {
      if (!t.rule?.trim()) {
        problems.push(`#${t.idx} はリポジトリの中（${t.path}）に書いたが、根拠のルールが rule に書かれていない。決まりがなければ ${OUTSIDE_DIR} に書く`);
        continue;
      }
      if (matches(t.path, guarded)) { problems.push(`#${t.idx} のテスト ${t.path} が守るパスにある`); continue; }
      if (!changed.includes(t.path)) { problems.push(`#${t.idx} のテスト ${t.path} がコミットされていない`); continue; }
    }
    if (ok.some((o) => o.idx === t.idx)) { problems.push(`#${t.idx} のテストが2つある`); continue; }
    ok.push(t);
  }
  const missing = testIdx.filter((i) => !ok.some((t) => t.idx === i));
  if (missing.length) problems.push(`テストのない [test] か [proof] の条件: ${missing.map((i) => `#${i}`).join(", ")}`);
  return { ok, problems };
}

/** 承認待ちに載せる一覧。人はこれを見て、テストが条件と合っているかと、置き場所を確かめる。 */
export function testsSummary(
  branch: string | null, tests: NonNullable<AgentReport["tests"]>, criteria: Array<{ idx: number; body: string }>, taskId = "",
): string {
  const where = [branch ? `ブランチ ${branch}` : "", tests.some((t) => isOutsidePath(t.path)) ? `リポジトリの外（.acceptance/${taskId}/）` : ""]
    .filter(Boolean).join(" と ");
  const lines = [`${where} の受け入れテスト（承認すると、このハッシュで固定する）:`];
  for (const t of tests) {
    const c = criteria.find((x) => x.idx === t.idx);
    lines.push(`- #${t.idx}「${c?.body ?? ""}」→ ${t.path}`);
    lines.push(isOutsidePath(t.path)
      ? `  置き場所: リポジトリの外 .acceptance/${taskId}/${t.path.slice(OUTSIDE_DIR.length)}（released になったら消す。手元だけのリポジトリは merged で消す）`
      : `  置き場所: リポジトリの中（根拠: ${t.rule ?? ""}）`);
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
    materializeOutside(d.root, task.id, wtPath);   // .agentflow/ を git に入れないようにし、前の残りを消す
  }

  const criteria = await criteriaFor(db, task.id);
  const required = criteria.filter((c) => c.origin === "written" || c.approval === "approved");
  const testIdx = required.filter((c) => c.kind === "test" || c.kind === "proof").map((c) => c.idx);
  const proofIdx = required.filter((c) => c.kind === "proof").map((c) => c.idx);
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
      "dry-run なのでテストを書く役を動かしていない。テストを書いて tests lock で固定するか、そのまま ready に戻す");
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

  const tests = result.report?.tests ?? [];
  const hasRepo = tests.some((t) => !isOutsidePath(t.path));
  const ahead = await commitsAhead(wtPath, baseSha);
  if (hasRepo && ahead === 0) return toHuman("リポジトリの中に書いたテストのコミットがなかった");
  if (!hasRepo && ahead > 0) return toHuman(`テストはすべて ${OUTSIDE_DIR} に置いたのに、コミットがあった`);
  const changed = ahead > 0 ? (await diffStat(wtPath, baseSha)).files : [];
  const { ok, problems } = checkTests(tests, testIdx, changed, proofIdx,
    { outside: outsideFiles(wtPath), protectedPaths: cfg.protected_paths });
  for (const t of ok.filter((x) => proofIdx.includes(x.idx))) {
    problems.push(...checkProofSpec(readFileSync(join(wtPath, t.path), "utf8"), t.idx));
  }
  for (const t of ok) {
    await db.query("update acceptance_criteria set test_path = $3, failed_on_main = $4 where task_id = $1 and idx = $2",
      [task.id, t.idx, t.path, t.failed_on_main]);
  }
  if (problems.length) return toHuman(problems.join(" / "));

  // リポジトリの外に置いたものは、テンプレートの .acceptance/<タスク>/ に移す（人はそこを見て承認する）
  const moved = collectOutside(d.root, task.id, wtPath);
  if (hasRepo) {
    try {
      await placeBranch(d, repo, wtPath, branch);
    } catch (e) {
      return toHuman(`テストのブランチを置けなかった（${e instanceof Error ? e.message : e}）`);
    }
  }
  const target = hasRepo ? branch : `outside:${task.id}`;
  const summary = testsSummary(hasRepo ? branch : null, ok, criteria, task.id);
  await db.query(
    "insert into approval_requests (task_id, kind, target, summary, requested_by) values ($1, 'acceptance_tests', $2, $3, 'test-writer')",
    [task.id, target, summary]);
  const where = [hasRepo ? branch : "", moved.length ? `.acceptance/${task.id}/` : ""].filter(Boolean).join(" と ");
  await logEvent(db, task.id, "test-writer", null, null, `受け入れテストを ${where} に置いた（${ok.length} 件）`);
  await transition(db, task.id, version, "needs_human", ACTOR,
    `受け入れテストを ${where} に書いた。一覧（承認待ち）とテストを見て、よければ agentflow-admin tests approve --task ${task.id} --by <自分> で固定する`);
  log(`${task.id}: 受け入れテストを ${ok.length} 件書いた（${where}、人の承認待ち）`);
}

/** テストのブランチを人から見える場所に置く。手元だけなら repositories/<名前>、GitHub なら origin。 */
async function placeBranch(d: Deps, repo: RepoConfig, wtPath: string, branch: string): Promise<void> {
  if (isLocalRepo(repo)) return pushLocal(wtPath, repoDir(d.root, repo), branch);
  if (!d.github) throw new Error("GitHub のトークンがないので、テストのブランチを push できない");
  const { owner, name, https } = parseRemote(repo.remote);
  await (d.push ?? pushBranch)(wtPath, https, branch, await d.github.tokenFor(owner, name));
}
