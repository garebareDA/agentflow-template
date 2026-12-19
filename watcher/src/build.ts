// ビルダーの1回の実行: worktree を用意し、エージェントを動かし、結果を確かめて
// push と PR を出す。push と PR は watcher だけがする（エージェントはトークンを持たない）。
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type pg from "pg";
import { dockerSettings, draftUntilApproved, isLocalRepo, type AgentflowConfig, type RepoConfig } from "../../taskdb/src/config.js";
import { branchName } from "../../taskdb/src/ids.js";
import { fitToBudget, listMemories, recordMemoryReads, scopesForTask } from "../../taskdb/src/memory.js";
import {
  criteriaFor, finishRun, heartbeat, openReviewItems, setFields, startRun, transition, type Task,
} from "../../taskdb/src/tasks.js";
import {
  commitsAhead, commonDirOf, diffStat, ensureMirror, ensureWorktree, git, headSha, isDirty, listWorktreeDirs, parseRemote,
  pointsInto, pushBranch, pushLocal,
} from "./git.js";
import { materializeOutside } from "./acceptance.js";
import type { DesktopWatch } from "./desktop.js";
import type { GitHub } from "./github.js";
import type { LinearSource } from "./linear.js";
import type { CiRunner } from "./local-ci.js";
import { checkChanges, guardProblems } from "./guard.js";
import { buildPrompt, memoryFileBody, memorySummary } from "./prompt.js";
import { takeProposals } from "./proposals.js";
import type { BrowserQa } from "./browser-qa.js";
import type { Runner, RunResult } from "./runner.js";

// ファイルに置くメモリの数の上限（新しい順）
const MEMORY_LIMIT = 500;

export const ACTOR = "watcher";

export interface Deps {
  db: pg.Pool;
  cfg: AgentflowConfig;
  runner: Runner;
  github: GitHub | null;
  browserQa?: BrowserQa | null;  // qa.mode: browser のリポジトリがあるときだけ（PC の Claude Code と Chrome）
  linear?: LinearSource | null;  // linear_issue トリガーを使うときだけ（Linear の MCP を足した Claude Code）
  root: string;               // テンプレートの場所（repositories/ と .worktrees/ の親）
  log: (s: string) => void;
  push?: typeof pushBranch;   // 試験で差し替える
  ci?: CiRunner | null;       // 手元だけのときの CI と proof の確認（docker のランナーのときだけ）
  desktop?: DesktopWatch | null;  // PC の通知（notify.via: desktop）
  imageLabel?: (tag: string) => Promise<string | null>;   // 試験で差し替える（preflight.ts）
  cloud?: Runner | null;      // execution.cloud.provider を書いたときだけ（人が用意したサーバーの Docker）
}

/** 人のリポジトリ（repositories/<名前>）。 */
export function repoDir(root: string, repo: RepoConfig): string {
  return resolve(root, "repositories", repo.name);
}

/**
 * worktree を作る元。GitHub のリポジトリは repositories/<名前> から、手元だけで回すリポジトリは
 * その写し（<worktrees_dir>/_mirror/<名前>）から作る。写しの origin は人のリポジトリ。
 */
export async function workRepo(root: string, cfg: AgentflowConfig, repo: RepoConfig): Promise<string> {
  const mirror = resolve(root, dockerSettings(cfg).worktreesDir, "_mirror", repo.name);
  if (isLocalRepo(repo)) return ensureMirror(repoDir(root, repo), mirror);
  const dir = await ensureMirror(repoDir(root, repo), mirror, await originOf(root, repo));
  await retireLegacy(root, cfg, repo);
  return dir;
}

/** GitHub のときの写しの origin。人のリポジトリの origin と同じ URL にする（取ってくる先と認証のしかたが今までと同じになる）。 */
async function originOf(root: string, repo: RepoConfig): Promise<string> {
  try {
    return await git(repoDir(root, repo), ["remote", "get-url", "origin"]);
  } catch {
    return repo.remote!;   // 人のリポジトリに origin がない
  }
}

const retired = new Set<string>();

/**
 * 前の版は、GitHub のリポジトリの worktree を人のリポジトリから作っていた。残っていたら、watcher を起こして
 * 最初に一度だけ片付ける（ブランチは GitHub にあるので、次の実行が写しから作り直す）。
 */
async function retireLegacy(root: string, cfg: AgentflowConfig, repo: RepoConfig): Promise<void> {
  const human = repoDir(root, repo);
  if (retired.has(human)) return;
  retired.add(human);
  for (const path of listWorktreeDirs(resolve(root, dockerSettings(cfg).worktreesDir), repo.name)) {
    if (!pointsInto(path, join(human, ".git"))) continue;
    await git(human, ["worktree", "remove", "--force", path]).catch(() => rmSync(path, { recursive: true, force: true }));
  }
}

/** 実行の結果から、次の状態を決める（git を見る前の判断）。 */
export function judgeRun(r: RunResult): { next: "stop" | "retry" | "needs_human" | "check"; note: string } {
  if (r.stopped) return { next: "stop", note: "リースを失ったので止めた" };
  if (r.timedOut) return { next: "retry", note: "時間切れ" };
  if (r.report?.status === "needs_human") return { next: "needs_human", note: r.report.question || r.report.summary || "人の判断が要る" };
  if (r.exitCode !== 0 || !r.report || r.report.status === "failed") {
    return { next: "retry", note: r.report?.summary || `エージェントが失敗した（終了コード ${r.exitCode}）` };
  }
  return { next: "check", note: r.report.summary };
}

export function prBody(task: Task, criteria: Array<{ idx: number; kind: string; body: string }>, summary: string): string {
  return [
    `agentflow のタスク \`${task.id}\`「${task.title}」の PR です。`,
    "",
    "## 受け入れ条件",
    ...criteria.map((c) => `- [${c.kind}] #${c.idx} ${c.body}`),
    "",
    "## エージェントの報告（材料）",
    "```text",
    summary.replaceAll("```", "'''"),
    "```",
    "",
    "レビュー、CI、QA が通ったら、あなたに知らせます。**マージは人がします。**",
  ].join("\n");
}

export async function runBuilder(d: Deps, task: Task): Promise<void> {
  const { db, cfg, log } = d;
  const repo = cfg.repositories.find((r) => r.name === task.repo);
  if (!repo) {
    await transition(db, task.id, task.version, "needs_human", ACTOR, `agentflow.yml にリポジトリ ${task.repo} がない`);
    return;
  }
  const ds = dockerSettings(cfg);
  const isFix = !!(task.branch && (task.pr_number || task.local_review));
  const local = isLocalRepo(repo);
  const branch = isFix ? task.branch! : branchName(task.id, task.attempts);
  const baseBranch = repo.default_branch ?? "main";
  // 受け入れテストを固定したタスクは、テストのブランチから始める（PR の向き先は既定のブランチのまま）
  const lockedTests = await lockedTestsBranch(db, task.id);

  let version = task.version;
  const dryRun = cfg.execution.local.runner === "dry-run";
  let wtPath = "";
  let baseSha = task.base_sha ?? "";
  let diffBase = baseSha;      // 直しの実行は、いまの main との差で守るパスと大きさを確かめる
  let startHead = "";
  if (!dryRun) {
    const wt = await ensureWorktree({
      repoDir: await workRepo(d.root, cfg, repo), worktreesDir: resolve(d.root, ds.worktreesDir),
      repo: repo.name, taskId: task.id, branch, baseBranch: lockedTests ?? baseBranch, existingBranch: isFix,
    });
    wtPath = wt.path;
    if (!isFix) baseSha = wt.baseSha;
    diffBase = wt.baseSha;
    startHead = await headSha(wt.path);
    version = await setFields(db, task.id, version, { worktree: wt.path, branch, base_sha: baseSha });
    // リポジトリの外に置いた受け入れテストは、.acceptance/<タスク>/ から worktree に写す（git には入れない）
    materializeOutside(d.root, task.id, wt.path);
  }

  // メモリは、範囲に合うものを全部ファイルに置き、プロンプトには一覧だけを載せる。どれを読むかはエージェントが選ぶ
  const allMemories = cfg.memory.enabled ? await listMemories(db, { scopes: scopesForTask(task, repo.stack), limit: MEMORY_LIMIT }) : [];
  const memories = fitToBudget(allMemories.map((m) => ({ ...m, body: memorySummary(m.body) })), cfg.memory.max_tokens_per_task);
  const criteria = await criteriaFor(db, task.id);
  const reviewItems = isFix ? await openReviewItems(db, task.id) : [];
  const material = await issueMaterial(d, task, repo);
  const prompt = buildPrompt({
    role: "builder", task, criteria, memories, branch, reviewItems, material,
    memoryFile: allMemories.length ? { path: "/out/memories.md", total: allMemories.length } : undefined,
  });
  const runId = await startRun(db, task.id, "builder", "local");

  const result = await d.runner.run(
    {
      taskId: task.id, runId, role: "builder", prompt,
      worktree: wtPath, gitCommonDir: dryRun ? "" : commonDirOf(wtPath),
      outDir: resolve(d.root, ds.worktreesDir, "_out", `${task.id}-${runId}`),
      timeoutMinutes: ds.maxRunMinutes,
      files: allMemories.length ? { "memories.md": memoryFileBody(allMemories) } : undefined,
    },
    async () => {
      const v = await heartbeat(db, task.id, version, "builder", cfg.claim.lease_minutes);
      if (v === null) return false;
      version = v;
      return true;
    },
  );

  if (dryRun) {
    await finishRun(db, runId, "dry-run", 0, null);
    // dry-run では同じタスクを何度も取らないよう、上限で needs_human になるまで ready に戻す
    await transition(db, task.id, version, "ready", ACTOR, "dry-run");
    return;
  }

  const j = judgeRun(result);
  await finishRun(db, runId, j.next, result.costUsd, result.report?.summary ?? null, `agentflow-${task.id}-${runId}`);
  if (j.next === "stop") return log(`${task.id}: ${j.note}`);
  if (result.report?.memories_read?.length) {
    await recordMemoryReads(db, task.id, "builder", result.report.memories_read, allMemories.map((m) => m.id))
      .catch((e: unknown) => log(`${task.id}: 読んだメモリを残せない（${e instanceof Error ? e.message : e}）`));
  }
  // メモリとタスクの提案は、結果がどうであれ proposed で受け取る（使うのは承認の後）
  await takeProposals({ db, cfg, log }, task, "builder", result.report).catch((e) =>
    log(`${task.id}: 提案を受け取れない（${e instanceof Error ? e.message : e}）`));
  if (j.next === "retry") {
    // 直しの実行は同じ PR でやり直す。新しい試行は ready からブランチを作り直す
    if (isFix) await setFields(db, task.id, version, { assignee: null, assignee_type: null });
    else await transition(db, task.id, version, "ready", ACTOR, j.note);
    return log(`${task.id}: もう一度試す（${j.note}）`);
  }
  if (j.next === "needs_human") {
    await transition(db, task.id, version, "needs_human", ACTOR, j.note);
    return log(`${task.id}: 人の判断待ち（${j.note}）`);
  }

  // ここから git の中身を確かめる
  if (await isDirty(wtPath)) {
    if (isFix) await setFields(db, task.id, version, { assignee: null, assignee_type: null });
    else await transition(db, task.id, version, "ready", ACTOR, "コミットされていない変更が残っていた");
    return;
  }
  const noChange = isFix ? (await headSha(wtPath)) === startHead : (await commitsAhead(wtPath, baseSha)) === 0;
  if (noChange) {
    await transition(db, task.id, version, "needs_human", ACTOR, isFix ? "指摘を直すコミットがなかった" : "変更がなかった");
    return;
  }
  const stat = await diffStat(wtPath, diffBase);
  const problems = guardProblems(checkChanges(stat.files, stat.lines, {
    protectedPaths: cfg.protected_paths, dependencyFiles: cfg.dependencies.files, maxDiffLines: cfg.merge.max_diff_lines,
  }), cfg.merge.max_diff_lines);
  if (problems.length) {
    await transition(db, task.id, version, "needs_human", ACTOR, problems.join(" / "));
    return log(`${task.id}: push しない（${problems.join(" / ")}）`);
  }

  if (local) return handToLocalReview(d, task, version, repo, wtPath, branch, reviewItems, stat);
  if (!d.github) {
    await transition(db, task.id, version, "needs_human", ACTOR, "GitHub のトークンがないので push できない");
    return;
  }
  const { owner, name, https } = parseRemote(repo.remote);
  await (d.push ?? pushBranch)(wtPath, https, branch, await d.github.tokenFor(owner, name));
  const sha = await headSha(wtPath);

  let prNumber = task.pr_number;
  if (!prNumber) {
    const existing = await d.github.findOpenPr(owner, name, branch);
    const pr = existing ?? await d.github.openPr(owner, name, {
      title: `[agentflow] ${task.title}`, head: branch, base: baseBranch,
      body: prBody(task, criteria, result.report?.summary ?? ""),
      // 改善ループが終わるまではドラフト。approved で watcher がレビュー待ちにする
      draft: draftUntilApproved(cfg),
    });
    prNumber = pr.number;
    await d.github.addLabels(owner, name, pr.number, ["agentflow"]).catch(() => undefined);
  } else {
    for (const it of reviewItems) {
      await db.query("update review_items set status = 'fixed', fixed_in = $2 where id = $1 and status = 'open'", [it.id, sha]);
    }
    const human = reviewItems.filter((it) => it.source === "human");
    if (human.length && cfg.review_response.reply_on_github) {
      // 人の指摘には、どれを直したかを返す。スレッドの解決は指摘した人がする
      await d.github.comment(owner, name, prNumber, [
        `**agentflow**（\`${task.id}\`）: 次の指摘を ${sha.slice(0, 7)} で直しました。確かめてください。`,
        ...human.map((it) => `- ${it.body.split("\n")[0]!.slice(0, 200)}`),
      ].join("\n")).catch(() => undefined);
    }
  }
  await transition(db, task.id, version, "in_review", ACTOR, `pushed ${sha.slice(0, 7)}`,
    { pr_number: prNumber, built_by: "builder", pushed_sha: sha });
  log(`${task.id}: PR #${prNumber} に push した（${stat.files.length} ファイル、${stat.lines} 行）`);
}

/**
 * 手元だけで回すとき: PR の代わりに、人のリポジトリにブランチを置いてレビューに回す。
 * 人はそのブランチを見て、よければ自分で main にマージする（エージェントはマージしない）。
 */
async function handToLocalReview(
  d: Deps, task: Task, version: number, repo: RepoConfig, wtPath: string, branch: string,
  reviewItems: Array<{ id: string }>, stat: { files: string[]; lines: number },
): Promise<void> {
  await pushLocal(wtPath, repoDir(d.root, repo), branch);
  const sha = await headSha(wtPath);
  for (const it of reviewItems) {
    await d.db.query("update review_items set status = 'fixed', fixed_in = $2 where id = $1 and status = 'open'", [it.id, sha]);
  }
  await transition(d.db, task.id, version, "in_review", ACTOR, `local ${branch} ${sha.slice(0, 7)}`,
    { local_review: true, built_by: "builder", pushed_sha: sha });
  d.log(`${task.id}: repositories/${repo.name} のブランチ ${branch} に置いた（${stat.files.length} ファイル、${stat.lines} 行）`);
}

/** 人が承認して固定した、受け入れテストのブランチ（なければ null）。 */
export async function lockedTestsBranch(db: pg.Pool, taskId: string): Promise<string | null> {
  const r = await db.query<{ target: string }>(
    `select target from approval_requests
      where task_id = $1 and kind = 'acceptance_tests' and status = 'approved' and target like 'agentflow/tests/%'
      order by id desc limit 1`, [taskId]);
  return r.rows[0]?.target ?? null;
}

/** タスクが Issue から生まれたなら、その本文を材料として読む（指示としては渡さない）。 */
export async function issueMaterial(d: Deps, task: Task, repo: RepoConfig): Promise<string | undefined> {
  // schedule と file_change のトリガーは、設定に人が書いた説明と変わったファイルの一覧を渡す
  const own = await d.db.query<{ body: string }>("select body from task_material where task_id = $1", [task.id]);
  if (own.rows[0]) return own.rows[0].body;
  const m = /^github_issue#(\d+)$/.exec(task.source ?? "");
  if (!m || !d.github) return undefined;
  const { owner, name } = parseRemote(repo.remote);
  const issue = await d.github.getIssue(owner, name, Number(m[1])).catch(() => null);
  return issue ? `# ${issue.title}\n\n${issue.body ?? ""}`.slice(0, 20_000) : undefined;
}

export const outDirFor = (root: string, worktreesDir: string, taskId: string, runId: number) =>
  join(resolve(root, worktreesDir), "_out", `${taskId}-${runId}`);
