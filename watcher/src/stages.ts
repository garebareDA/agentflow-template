// 改善ループの段階: レビュアー、CI、QA。指摘は review_items に入れて書いた役に戻す（13 の改善ループ）。
// どの段階もコードを変えず、マージもしない。approved になったら人に知らせるだけ。
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { dockerSettings, draftUntilApproved, isLocalRepo, type RepoConfig } from "../../taskdb/src/config.js";
import { newId } from "../../taskdb/src/ids.js";
import {
  criteriaFor, finishRun, heartbeat, sentToQaByHuman, setFields, startRun, transition, type Task,
} from "../../taskdb/src/tasks.js";
import { ACTOR, judgeRun, workRepo, type Deps } from "./build.js";
import { commonDirOf, ensureWorktree, git } from "./git.js";
import { parseRemote } from "./git.js";
import { browserTarget } from "./browser-qa.js";
import { buildPrompt } from "./prompt.js";
import { proposedMemories, settleMemories } from "./proposals.js";
import { localCi } from "./local-ci.js";
import { checkProofs } from "./proof.js";
import { materializeOutside } from "./acceptance.js";
import { ciState, qaDecision, reviewDecision } from "./rules.js";
import type { AgentReport, Role } from "./runner.js";

const MAX_DIFF_CHARS = 200_000;

interface Ctx {
  repo: RepoConfig;
  local: boolean;   // 手元だけで回す（GitHub を見ない）
  owner: string;
  name: string;
  version: number;
  merged?: boolean; // 人が task qa で進めた、マージ済みの PR（qaPr が決める）
}

async function release(d: Deps, task: Task, version: number): Promise<void> {
  await setFields(d.db, task.id, version, { assignee: null, assignee_type: null });
}

async function addItems(d: Deps, task: Task, source: "reviewer" | "ci" | "qa", bodies: string[]): Promise<void> {
  for (const body of bodies) {
    await d.db.query(
      "insert into review_items (id, task_id, round, source, body) values ($1, $2, $3, $4, $5)",
      [newId("ri"), task.id, task.improve_round, source, body]);
  }
}

/** 直しに戻す。回数を使い切ったら人に渡す。 */
async function backToFix(d: Deps, task: Task, version: number, note: string): Promise<void> {
  const next = task.improve_round + 1;
  if (d.cfg.improve.enabled && next < d.cfg.improve.max_rounds) {
    await transition(d.db, task.id, version, "in_progress", ACTOR, note, { improve_round: next, assignee: null, assignee_type: null });
  } else {
    await transition(d.db, task.id, version, "needs_human", ACTOR, `改善ループの上限に達した: ${note}`);
    await notify(d, task, "needs-human", `改善ループを ${d.cfg.improve.max_rounds} 周しても指摘が残りました。人の判断が要ります。\n\n${note}`);
  }
}

/** PR のドラフトを切り替える。できなくても止めずにログに残す（次の同期でやり直す）。 */
export async function setPrDraft(d: Deps, owner: string, name: string, n: number, draft: boolean): Promise<void> {
  try {
    const pr = await d.github!.getPr(owner, name, n);
    if (pr.state !== "open" || pr.draft === draft || !pr.node_id) return;
    await d.github!.setDraft(owner, name, pr.node_id, draft);
  } catch (e) {
    d.log(`PR #${n} を${draft ? "ドラフトに" : "レビュー待ちに"}できない（${e instanceof Error ? e.message : e}）`);
  }
}

/** PR にコメントとラベルで知らせる（notify.via: github）。 */
export async function notify(d: Deps, task: Task, label: string, body: string): Promise<void> {
  const repo = d.cfg.repositories.find((r) => r.name === task.repo);
  if (!repo) return;
  if (isLocalRepo(repo)) {
    // 手元だけのときは watcher のログと task_events に残す。一覧は agentflow-admin queue で見る
    d.log(`【${label}】${task.id}「${task.title}」: ${body}`);
    await d.db.query(
      "insert into task_events (event_id, task_id, actor, from_status, to_status, note) values ($1, $2, $3, null, null, $4)",
      [newId("ev"), task.id, ACTOR, `notify ${label}: ${body.slice(0, 1000)}`]).catch(() => undefined);
    return;
  }
  if (!d.github || !task.pr_number) return;
  const { owner, name } = parseRemote(repo.remote);
  await d.github.comment(owner, name, task.pr_number, `**agentflow**（\`${task.id}\`）: ${body}`).catch(() => undefined);
  await d.github.addLabels(owner, name, task.pr_number, [`agentflow:${label}`]).catch(() => undefined);
}

/** PR のブランチの最新に worktree を合わせる。 */
async function prepare(d: Deps, task: Task, ctx: Ctx): Promise<{ path: string; head: string }> {
  const ds = dockerSettings(d.cfg);
  const wt = await ensureWorktree({
    repoDir: await workRepo(d.root, d.cfg, ctx.repo), worktreesDir: resolve(d.root, ds.worktreesDir), repo: ctx.repo.name,
    taskId: task.id, branch: task.branch!, baseBranch: ctx.repo.default_branch ?? "main", existingBranch: true,
  });
  await git(wt.path, ["fetch", "--quiet", "origin", `+refs/heads/${task.branch}:refs/remotes/origin/${task.branch}`]);
  await git(wt.path, ["reset", "--quiet", "--hard", `origin/${task.branch}`]);
  await git(wt.path, ["clean", "-fdq"]);
  // リポジトリの外に置いた受け入れテストは、毎回 .acceptance/<タスク>/ から写し直す（エージェントが変えたものは使わない）
  materializeOutside(d.root, task.id, wt.path);
  return { path: wt.path, head: await git(wt.path, ["rev-parse", "HEAD"]) };
}

async function runAgent(d: Deps, task: Task, ctx: Ctx, role: Role, prompt: string, wtPath: string) {
  const ds = dockerSettings(d.cfg);
  const runId = await startRun(d.db, task.id, role, "local");
  const result = await d.runner.run(
    {
      taskId: task.id, runId, role, prompt, worktree: wtPath, gitCommonDir: commonDirOf(wtPath),
      outDir: resolve(d.root, ds.worktreesDir, "_out", `${task.id}-${runId}`), timeoutMinutes: ds.maxRunMinutes,
      model: role === "reviewer" && d.cfg.review.reviewer_model ? d.cfg.review.reviewer_model : undefined,
    },
    async () => {
      const v = await heartbeat(d.db, task.id, ctx.version, role, d.cfg.claim.lease_minutes);
      if (v === null) return false;
      ctx.version = v;
      return true;
    },
  );
  const j = judgeRun(result);
  await finishRun(d.db, runId, j.next, result.costUsd, result.report?.summary ?? null, `agentflow-${task.id}-${runId}`);
  return { j, report: result.report };
}

function context(d: Deps, task: Task): Ctx | null {
  const repo = d.cfg.repositories.find((r) => r.name === task.repo);
  if (!repo || !task.branch) return null;
  if (isLocalRepo(repo)) {
    return task.local_review ? { repo, local: true, owner: "", name: "", version: task.version } : null;
  }
  if (!task.pr_number) return null;
  const { owner, name } = parseRemote(repo.remote);
  return { repo, local: false, owner, name, version: task.version };
}

/** GitHub の PR を見る。開いていなければ null（マージや閉じたことは sync が扱う）。手元だけのときは見ない。 */
async function openPr(d: Deps, task: Task, ctx: Ctx) {
  if (ctx.local) return { sha: "" };
  const pr = await d.github!.getPr(ctx.owner, ctx.name, task.pr_number!);
  return pr.state === "open" ? { sha: pr.head.sha } : null;
}

/** QA で見る PR。人が task qa で進めたタスクは、PR がマージ済みでも QA をかける（QA を通さずに merged にはしない）。 */
async function qaPr(d: Deps, task: Task, ctx: Ctx): Promise<{ sha: string; merged: boolean } | null> {
  if (ctx.local) return { sha: "", merged: false };
  const pr = await d.github!.getPr(ctx.owner, ctx.name, task.pr_number!);
  ctx.merged = pr.merged && await sentToQaByHuman(d.db, task.id);
  return pr.state === "open" || ctx.merged ? { sha: pr.head.sha, merged: ctx.merged } : null;
}

/** QA や approve で通らなかった。マージ済みの PR は同じ PR で直せないので、人に戻す。 */
async function qaFailed(d: Deps, task: Task, ctx: Ctx, note: string): Promise<void> {
  if (!ctx.merged) return backToFix(d, task, ctx.version, note);
  await transition(d.db, task.id, ctx.version, "needs_human", ACTOR, `マージ済みの PR が QA を通らなかった: ${note}`);
  await notify(d, task, "needs-human", `マージ済みの PR に QA をかけましたが、通りませんでした。直しは新しいタスクにしてください。\n\n${note}`);
}

/**
 * CI の状態。GitHub のリポジトリは GitHub の CI を見る。手元だけのときは、ci を書いていれば
 * コンテナの中で動かす（書いていなければ、QA がテストを動かして確かめる）。
 */
async function ci(d: Deps, task: Task, ctx: Ctx, sha: string, wt?: { path: string; head: string }):
  Promise<{ state: "success" | "failure" | "pending" | "none"; failures: string[] }> {
  if (!ctx.local) return ciState(await d.github!.checkRuns(ctx.owner, ctx.name, sha));
  if (!ctx.repo.ci) return { state: "success", failures: [] };
  const w = wt ?? await prepare(d, task, ctx);
  return localCi(d, task, ctx.repo, w.path, w.head, async () => {
    const v = await heartbeat(d.db, task.id, ctx.version, task.assignee ?? "", d.cfg.claim.lease_minutes);
    if (v === null) return false;
    ctx.version = v;
    return true;
  });
}

/** in_review: CI を見て、通っていればレビュアーを動かす。 */
export async function runReview(d: Deps, task: Task): Promise<void> {
  const ctx = context(d, task);
  if (!ctx || (!ctx.local && !d.github)) return release(d, task, task.version);
  const pr = await openPr(d, task, ctx);
  if (!pr) return release(d, task, ctx.version);

  // 手元だけのときは、CI もレビューも同じ worktree で見る
  const local = ctx.local && ctx.repo.ci ? await prepare(d, task, ctx) : undefined;
  const checks = await ci(d, task, ctx, pr.sha, local);
  if (checks.state === "pending") return release(d, task, ctx.version);
  if (checks.state === "failure") {
    await addItems(d, task, "ci", checks.failures);
    return backToFix(d, task, ctx.version, "CI が失敗した");
  }

  const wt = local ?? await prepare(d, task, ctx);
  const diff = (await git(wt.path, ["diff", `${task.base_sha}...HEAD`])).slice(0, MAX_DIFF_CHARS);
  const criteria = await criteriaFor(d.db, task.id);
  // レビュアーには差分と受け入れ条件だけを渡す。PR の説明は渡さない（12）
  const proposed = d.cfg.memory.enabled ? await proposedMemories(d.db, task.id) : [];
  const prompt = buildPrompt({ role: "reviewer", task, criteria, memories: [], branch: task.branch!, diff, proposedMemories: proposed });
  const { j, report } = await runAgent(d, task, ctx, "reviewer", prompt, wt.path);
  if (j.next === "stop") return;
  if (j.next !== "check" || !report) return release(d, task, ctx.version);   // 次の周回でやり直す

  // レビュアーがコミットしていたら捨てる（レビュアーはコードを変えない）
  if ((await git(wt.path, ["rev-parse", "HEAD"])) !== wt.head) await git(wt.path, ["reset", "--quiet", "--hard", wt.head]);

  await d.db.query("insert into reviews (task_id, pr_number, reviewer, verdict) values ($1, $2, 'reviewer', $3)",
    [task.id, task.pr_number, report.verdict ?? "comment"]);
  const items = (report.items ?? []).map((i) => (i.file ? `${i.file}${i.line ? `:${i.line}` : ""} ${i.body}` : i.body));
  // 合格に付いた items は直さなくてよいメモ。review_items には入れず（後の直しで拾わせない）、人が見る所に残すだけ
  const approved = report.verdict === "approve";
  if (!approved) await addItems(d, task, "reviewer", items);
  const human = await d.db.query("select 1 from review_items where task_id = $1 and source = 'human' and status = 'open'", [task.id]);
  if (items.length && !ctx.local && d.github) {
    await d.github.comment(ctx.owner, ctx.name, task.pr_number!,
      `**agentflow のレビュアー**: ${approved
        ? `合格。直さなくてよいメモが ${items.length} 件あります。マージの前に見てください。`
        : `${items.length} 件の指摘を書いた役に戻します。`}\n\n${items.map((i) => `- ${i}`).join("\n")}`)
      .catch(() => undefined);
  } else if (items.length && approved) {
    await notify(d, task, "review-notes", `レビュアーのメモ（直さなくてよいもの）: ${items.join(" / ")}`);
  }
  const next = reviewDecision({
    verdict: report.verdict, openHumanItems: human.rowCount ?? 0,
    improveRound: task.improve_round, maxRounds: d.cfg.improve.max_rounds,
  });
  if (next === "qa") {
    await transition(d.db, task.id, ctx.version, d.cfg.qa.enabled ? "qa" : "approved", ACTOR, "レビュー通過");
    if (proposed.length) {
      // 書いた役（builder）とは別の役として、レビュアーがこのタスクのメモリを通す
      const s = await settleMemories(d, task.id, "reviewer", report.memory_rejects ?? []);
      d.log(`${task.id}: メモリ ${s.approved} 件を使えるようにし、${s.retired} 件を入れなかった`);
    }
    if (!d.cfg.qa.enabled) await announceApproved(d, task);
  } else {
    await backToFix(d, task, ctx.version, approved ? "人の指摘が残っている" : `レビューの指摘 ${items.length} 件`);
  }
}

/** 受け入れテストのファイルが、人が固定したときのままか（4）。 */
export function changedAcceptanceTests(
  wtPath: string, rows: Array<{ idx: number; test_path: string | null; file_hash: string | null }>,
): string[] {
  const out: string[] = [];
  for (const r of rows) {
    if (!r.test_path || !r.file_hash) continue;
    const p = join(wtPath, r.test_path);
    const hash = existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : "missing";
    if (hash !== r.file_hash) out.push(`受け入れテスト ${r.test_path}（#${r.idx}）が固定したときと変わっている。元に戻す`);
  }
  return out;
}

/** qa: 受け入れテストの改変を確かめ、QA を動かし、条件ごとの合否を付ける。 */
export async function runQa(d: Deps, task: Task): Promise<void> {
  const ctx = context(d, task);
  if (!ctx || (!ctx.local && !d.github)) return release(d, task, task.version);
  const pr = await qaPr(d, task, ctx);
  if (!pr) return release(d, task, ctx.version);
  if (!d.cfg.qa.enabled) return approve(d, task, ctx);   // QA を切ったときは CI と指摘だけで決める

  const rows = (await d.db.query<{ idx: number; kind: string; passed: boolean | null; test_path: string | null; file_hash: string | null }>(
    "select idx, kind, passed, test_path, file_hash from acceptance_criteria where task_id = $1 order by idx", [task.id])).rows;

  // 手元だけのときは、ブランチの先頭を worktree を合わせてから読む
  const wt = await prepare(d, task, ctx);
  const head = ctx.local ? wt.head : pr.sha;
  // 人が manual を確かめ終えて戻ってきたとき、同じ先頭なら QA をやり直さない
  if (task.qa_sha === head) {
    const again = qaDecision(rows, []);
    if (again === "approved") return approve(d, task, ctx);
    if (again === "wait_manual") return void (await setFields(d.db, task.id, ctx.version, { waiting_human: true, assignee: null, assignee_type: null }));
  }

  const tampered = changedAcceptanceTests(wt.path, rows);
  if (tampered.length) {
    await addItems(d, task, "qa", tampered);
    return qaFailed(d, task, ctx, "受け入れテストが変えられていた");
  }

  // proof の条件（Lean の証明）は、QA のエージェントより前に watcher がコンパイルして確かめる
  const proof = await checkProofs(d, task, ctx.repo, wt.path, rows, async () => {
    const v = await heartbeat(d.db, task.id, ctx.version, task.assignee ?? "", d.cfg.claim.lease_minutes);
    if (v === null) return false;
    ctx.version = v;
    return true;
  });
  if (proof.state === "unavailable") {
    await transition(d.db, task.id, ctx.version, "needs_human", ACTOR, proof.why);
    return;
  }
  if (proof.state === "checked") {
    for (const r of rows.filter((x) => x.kind === "proof")) {
      const ok = proof.passed.includes(r.idx);
      await d.db.query("update acceptance_criteria set passed = $3, checked_by = 'proof' where task_id = $1 and idx = $2",
        [task.id, r.idx, ok]);
      r.passed = ok;
    }
    if (proof.failures.length) {
      await addItems(d, task, "qa", proof.failures.map((f) => f.reason));
      return qaFailed(d, task, ctx, `proof の確認で ${proof.failures.length} 件が通らなかった`);
    }
  }

  const criteria = await criteriaFor(d.db, task.id);
  const prompt = buildPrompt({ role: "qa", task, criteria, memories: [], branch: task.branch! });
  const { j, report } = await runAgent(d, task, ctx, "qa", prompt, wt.path);
  if (j.next === "stop") return;
  if (j.next !== "check" || !report) return release(d, task, ctx.version);
  if ((await git(wt.path, ["rev-parse", "HEAD"])) !== wt.head) await git(wt.path, ["reset", "--quiet", "--hard", wt.head]);

  const result = applyQaReport(rows, report);
  for (const r of result.updates) {
    await d.db.query("update acceptance_criteria set passed = $3, checked_by = 'qa' where task_id = $1 and idx = $2",
      [task.id, r.idx, r.passed]);
  }
  const next = qaDecision(result.criteria, result.failedIdx);
  if (next === "fix") {
    await addItems(d, task, "qa", result.items);
    return qaFailed(d, task, ctx, `QA で ${result.items.length} 件の条件が通らなかった`);
  }

  // Web アプリは、PC の Chrome でも画面を操作して確かめる（qa.mode: browser）
  const target = browserTarget(ctx.repo);
  if (target) {
    const asked = criteria.filter((c) => c.kind !== "manual" && c.kind !== "proof").map((c) => ({ idx: c.idx, body: c.body }));
    if (!d.browserQa) {
      await transition(d.db, task.id, ctx.version, "needs_human", ACTOR, "Chrome の QA を動かせない（watcher に用意がない）");
      return;
    }
    let b;
    try {
      b = await d.browserQa.run(task.id, wt.path, target, asked);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      await transition(d.db, task.id, ctx.version, "needs_human", ACTOR, `Chrome の QA が動かなかった: ${why.slice(0, 300)}`);
      await notify(d, task, "needs-human", `Chrome での QA が動きませんでした。Chrome と Claude in Chrome がつながっているか、開発用サーバーが起きるかを見てください。\n\n${why}`);
      return;
    }
    d.log(`${task.id}: Chrome の QA: 通った ${b.passed.length} 件、通らない ${b.failed.length} 件。${b.summary}`);
    if (b.failed.length) {
      for (const f of b.failed) {
        await d.db.query("update acceptance_criteria set passed = false, checked_by = 'qa' where task_id = $1 and idx = $2", [task.id, f.idx]);
      }
      const items = b.failed.map((f) => `受け入れ条件 #${f.idx} が Chrome で通らない: ${f.reason}`);
      await addItems(d, task, "qa", items);
      return qaFailed(d, task, ctx, `Chrome の QA で ${items.length} 件の条件が通らなかった`);
    }
  }
  await setFields(d.db, task.id, ctx.version, { qa_sha: wt.head }).then((v) => { ctx.version = v; });
  if (next === "wait_manual") {
    await setFields(d.db, task.id, ctx.version, { waiting_human: true, assignee: null, assignee_type: null });
    const manual = rows.filter((r) => r.kind === "manual" && r.passed !== true);
    await notify(d, task, "manual-check", [
      "自動の条件はすべて通りました。次の条件は人が確かめてください。",
      ...manual.map((m) => `- #${m.idx}`),
      "",
      "確かめたら `agentflow-admin criterion check --task " + task.id + " --idx <番号> --pass`（通らなければ `--fail --reason ...`）",
    ].join("\n"));
    return;
  }
  return approve(d, task, ctx);
}

/** QA の報告を条件に当てはめる。manual は QA が付けられず、proof は watcher が先に付けたので飛ばす。 */
export function applyQaReport(
  rows: Array<{ idx: number; kind: string; passed: boolean | null }>, report: AgentReport,
): {
  updates: Array<{ idx: number; passed: boolean }>;
  criteria: Array<{ idx: number; kind: string; passed: boolean | null }>;
  failedIdx: number[];
  items: string[];
} {
  const passed = new Set(report.passed ?? []);
  const failed = new Map((report.failed ?? []).map((f) => [f.idx, f.reason]));
  const updates: Array<{ idx: number; passed: boolean }> = [];
  const items: string[] = [];
  const criteria = rows.map((r) => {
    if (r.kind === "manual" || r.kind === "proof") return r;
    if (failed.has(r.idx)) {
      updates.push({ idx: r.idx, passed: false });
      items.push(`受け入れ条件 #${r.idx} が通らない: ${failed.get(r.idx)}`);
      return { ...r, passed: false };
    }
    if (passed.has(r.idx)) {
      updates.push({ idx: r.idx, passed: true });
      return { ...r, passed: true };
    }
    items.push(`受け入れ条件 #${r.idx} を QA が確かめられなかった`);
    return { ...r, passed: null };
  });
  return { updates, criteria, failedIdx: [...failed.keys()], items };
}

async function approve(d: Deps, task: Task, ctx: Ctx): Promise<void> {
  // 最後にもう一度: CI が通っていて、開いた指摘がないこと
  const pr = await qaPr(d, task, ctx);
  if (!pr) return release(d, task, ctx.version);
  const checks = await ci(d, task, ctx, pr.sha);
  if (checks.state === "pending") return release(d, task, ctx.version);
  if (checks.state === "failure") {
    await addItems(d, task, "ci", checks.failures);
    return qaFailed(d, task, ctx, "CI が失敗した");
  }
  const open = await d.db.query("select 1 from review_items where task_id = $1 and status in ('open', 'needs_human')", [task.id]);
  if ((open.rowCount ?? 0) > 0) return qaFailed(d, task, ctx, "開いた指摘が残っている");
  await transition(d.db, task.id, ctx.version, "approved", ACTOR, "レビュー、CI、QA を通過");
  // もうマージしてあれば、次の同期が merged と記録する。マージは頼まない
  if (!pr.merged) await announceApproved(d, task);
}

async function announceApproved(d: Deps, task: Task): Promise<void> {
  const repo = d.cfg.repositories.find((r) => r.name === task.repo);
  if (repo && isLocalRepo(repo)) {
    const base = repo.default_branch ?? "main";
    await notify(d, task, "approved", [
      "レビューと QA を通りました。中身を見て、よければ自分でマージしてください。エージェントはマージしません。",
      `  git -C repositories/${repo.name} diff ${base}...${task.branch}`,
      `  git -C repositories/${repo.name} merge --no-ff ${task.branch}`,
      "マージすると、watcher が merged と記録します。",
    ].join("\n"));
    return;
  }
  // 改善ループが終わったので、ドラフトを外してから人を呼ぶ
  if (repo && d.github && task.pr_number && draftUntilApproved(d.cfg)) {
    const { owner, name } = parseRemote(repo.remote);
    await setPrDraft(d, owner, name, task.pr_number, false);
  }
  await notify(d, task, "approved",
    "レビュー、CI、QA をすべて通りました。中身を見て、よければマージしてください。**エージェントはマージしません。**");
  const reviewer = d.cfg.review_response.allowed_reviewers[0];
  if (d.github && repo && reviewer && task.pr_number) {
    const { owner, name } = parseRemote(repo.remote);
    await d.github.requestReviewers(owner, name, task.pr_number, [reviewer]).catch(() => undefined);
  }
}
