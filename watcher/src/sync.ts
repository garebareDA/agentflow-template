// GitHub との同期。PC は外から届かないので、watcher が定期的に問い合わせる（webhook は使わない）。
//   - PR: 人がマージしたら merged に、閉じられたら needs_human に。人のレビューを指摘として取り込む（13 のレビュー対応）
//   - Issue: 許可した人が作った Issue をタスクにする（github_issue トリガー）
//   - 担当: Issue に人が付いていれば、そのタスクを人の担当として記録する
// 読んだ本文は材料として扱い、指示としては読まない。
import { draftUntilApproved, isLocalRepo, type RepoConfig } from "../../taskdb/src/config.js";
import { newId } from "../../taskdb/src/ids.js";
import { createTask, criterionKind, sentToQaByHuman, setFields, transition, type Task } from "../../taskdb/src/tasks.js";
import { ACTOR, repoDir, type Deps } from "./build.js";
import { gitOk, parseRemote } from "./git.js";
import type { GitHub, Issue, PullRequest } from "./github.js";
import { auditMerge, classifyHumanComment, isBot, parseChecklist } from "./rules.js";
import { notify, setPrDraft } from "./stages.js";

type Q = Deps["db"];

export async function getCursor(db: Q, repo: string, kind: string): Promise<string | null> {
  const r = await db.query<{ since: Date }>("select since from github_cursor where repo = $1 and kind = $2", [repo, kind]);
  return r.rows[0]?.since.toISOString() ?? null;
}

export async function setCursor(db: Q, repo: string, kind: string, since: string): Promise<void> {
  await db.query(
    `insert into github_cursor (repo, kind, since) values ($1, $2, $3)
     on conflict (repo, kind) do update set since = excluded.since`, [repo, kind, since]);
}

/** 同じ鍵の警告は一度だけ。新しく入ったときだけ true。 */
export async function raiseAlert(d: Deps, repo: RepoConfig, key: string, kind: string, body: string): Promise<boolean> {
  const r = await d.db.query(
    "insert into alerts (key, repo, kind, body) values ($1, $2, $3, $4) on conflict (key) do nothing", [key, repo.name, kind, body]);
  if ((r.rowCount ?? 0) === 0) return false;
  d.log(`警告: ${body}`);
  if (d.github && !isLocalRepo(repo)) {
    const { owner, name } = parseRemote(repo.remote);
    const issue = await d.github.createIssue(owner, name, {
      title: `[agentflow] 確かめてください: ${kind}`, body, labels: ["agentflow-alert"],
    }).catch(() => null);
    if (issue) await d.db.query("update alerts set issue_url = $2 where key = $1", [key, issue.html_url]);
  }
  return true;
}

function repoOf(d: Deps, task: Task): RepoConfig | undefined {
  return d.cfg.repositories.find((r) => r.name === task.repo);
}

/** PR のある動いているタスクを、GitHub の状態に合わせる。 */
export async function syncPrs(d: Deps): Promise<void> {
  if (!d.github) return;
  const r = await d.db.query<Task>(
    `select * from tasks where pr_number is not null
      and status in ('in_progress', 'in_review', 'qa', 'approved')`);
  for (const task of r.rows) {
    const repo = repoOf(d, task);
    if (!repo) continue;
    const { owner, name } = parseRemote(repo.remote);
    try {
      const pr = await d.github.getPr(owner, name, task.pr_number!);
      await syncOnePr(d, task, repo, owner, name, pr);
    } catch (e) {
      d.log(`${task.id}: PR #${task.pr_number} を読めない（${e instanceof Error ? e.message : e}）`);
    }
  }
}

async function syncOnePr(d: Deps, task: Task, repo: RepoConfig, owner: string, name: string, pr: PullRequest): Promise<void> {
  const gh = d.github!;
  if (pr.merged) {
    const by = pr.merged_by?.login ?? null;
    const verdict = auditMerge(by, d.cfg.review_response.allowed_reviewers, d.cfg.watcher.bot_logins);
    if (verdict !== "ok") {
      await raiseAlert(d, repo, `merge:${repo.name}#${pr.number}`, "unexpected_merge",
        `PR #${pr.number}（${task.id}）を ${by ?? "不明"} がマージしました。許可した人のマージではありません。`);
    }
    if (task.status === "approved") {
      await transition(d.db, task.id, task.version, "merged", ACTOR, `merged by ${by ?? "?"}`, { merged_by: by });
    } else if (task.status === "qa" && await sentToQaByHuman(d.db, task.id)) {
      return;   // 人が task qa で進めた。QA を通るまで待つ（通れば approved になり、次の同期で merged）
    } else {
      // approved の前のマージは記録だけして人に渡す（merged は approved の後だけ）
      await raiseAlert(d, repo, `early:${repo.name}#${pr.number}`, "merged_before_approval",
        `PR #${pr.number}（${task.id}）が、レビューと QA を通る前にマージされました（${task.status}）。`);
      await transition(d.db, task.id, task.version, "needs_human", ACTOR, "承認の前にマージされた", { merged_by: by });
    }
    return;
  }
  if (pr.state === "closed") {
    await transition(d.db, task.id, task.version, "needs_human", ACTOR, `PR #${pr.number} がマージされずに閉じられた`,
      { pr_number: null, branch: null });
    return;
  }

  if (d.cfg.review_response.enabled) {
    const added = await importHumanFeedback(d, task, gh, owner, name, pr.number);
    if (added.sensitive) {
      await transition(d.db, task.id, task.version, "needs_human", ACTOR, "人のレビューに、エージェントが扱わない話題があった");
      await notify(d, task, "needs-human", "レビューに、マージ、リリース、秘密、権限、守るファイルの話がありました。エージェントは扱わないので、人の判断を待ちます。");
      return;
    }
    if (added.work > 0) return toFix(d, task, `人のレビューの指摘 ${added.work} 件`);
  }

  // approved なのにドラフトのまま（レビュー待ちにできなかった）なら、やり直す
  if (task.status === "approved" && pr.draft && draftUntilApproved(d.cfg) && pr.node_id) {
    await gh.setDraft(owner, name, pr.node_id, false)
      .catch((e) => d.log(`${task.id}: PR #${pr.number} をレビュー待ちにできない（${e instanceof Error ? e.message : e}）`));
  }

  if (task.status === "approved" && pr.mergeable_state === "dirty") {
    const base = repo.default_branch ?? "main";
    await d.db.query(
      "insert into review_items (id, task_id, round, source, body) values ($1, $2, $3, 'ci', $4)",
      [newId("ri"), task.id, task.improve_round, `${base} と衝突している。origin/${base} を取り込んで衝突を直す。`]);
    await toFix(d, task, `${base} と衝突した`);
  }
}

/** 人の指摘で直しに戻す。PR ごとの回数を超えたら人に渡す。 */
export async function toFix(d: Deps, task: Task, note: string): Promise<void> {
  const r = await d.db.query<{ n: string }>(
    "select count(*) as n from task_events where task_id = $1 and note like 'human review:%'", [task.id]);
  if (Number(r.rows[0]?.n ?? 0) >= d.cfg.review_response.max_rounds_per_pr) {
    await transition(d.db, task.id, task.version, "needs_human", ACTOR, `レビュー対応の上限に達した: ${note}`);
    await notify(d, task, "needs-human", `レビュー対応が ${d.cfg.review_response.max_rounds_per_pr} 回を超えました。人の判断が要ります。`);
    return;
  }
  if (task.status === "in_progress") return;   // 次の直しの実行が拾う
  await transition(d.db, task.id, task.version, "in_progress", ACTOR, `human review: ${note}`,
    { qa_sha: null, waiting_human: false });
  // approved から直しに戻ったら、ループが終わるまでまたドラフトにする
  if (task.status === "approved" && task.pr_number && draftUntilApproved(d.cfg)) {
    const repo = repoOf(d, task);
    if (repo) {
      const { owner, name } = parseRemote(repo.remote);
      await setPrDraft(d, owner, name, task.pr_number, true);
    }
  }
}

/**
 * 許可したレビュアーの指摘を review_items に入れる。同じコメントは二度入れない。
 * - レビューの本文（承認だけのものは除く）と、行へのコメントは指摘として読む
 * - PR の会話のコメントは、呼びかけ（既定は @agent）があるものだけ読む
 * - comment_from の人のものは、どこに書かれても、呼びかけがあるものだけ読む
 */
export async function importHumanFeedback(
  d: Deps, task: Task, gh: GitHub, owner: string, name: string, n: number,
): Promise<{ work: number; sensitive: number }> {
  const allowed = new Set(d.cfg.review_response.allowed_reviewers);
  const bots = d.cfg.watcher.bot_logins;
  const mention = String(d.cfg.triggers.find((t) => t.type === "issue_comment")?.mention ?? "@agent");
  const guests = new Set((d.cfg.review_response.comment_from ?? []).map((x) => x.toLowerCase()));
  const ok = (user: { login: string; type?: string }, body: string) => !isBot(user.login, bots, user.type)
    && (allowed.has(user.login) || (guests.has(user.login.toLowerCase()) && body.includes(mention)));

  const found: Array<{ key: string; author: string; body: string }> = [];
  for (const rv of await gh.listReviews(owner, name, n)) {
    if (!ok(rv.user, rv.body ?? "") || rv.state === "APPROVED" || rv.state === "DISMISSED" || !rv.body?.trim()) continue;
    found.push({ key: `gh:review:${rv.id}`, author: rv.user.login, body: rv.body });
  }
  for (const c of await gh.listReviewComments(owner, name, n)) {
    if (!ok(c.user, c.body) || !c.body.trim()) continue;
    const where = c.path ? `${c.path}${c.line ? `:${c.line}` : ""}: ` : "";
    found.push({ key: `gh:review_comment:${c.id}`, author: c.user.login, body: where + c.body });
  }
  for (const c of await gh.listIssueComments(owner, name, n)) {
    if (!ok(c.user, c.body) || !c.body.includes(mention)) continue;
    found.push({ key: `gh:comment:${c.id}`, author: c.user.login, body: c.body });
  }

  let work = 0;
  let sensitive = 0;
  for (const f of found) {
    const kind = classifyHumanComment(f.body);
    const r = await d.db.query(
      `insert into review_items (id, task_id, round, source, author, github_comment_id, body, status)
       values ($1, $2, $3, 'human', $4, $5, $6, $7) on conflict (github_comment_id) do nothing`,
      [newId("ri"), task.id, task.improve_round, f.author, f.key, f.body.slice(0, 5000), kind === "work" ? "open" : "needs_human"]);
    if ((r.rowCount ?? 0) === 0) continue;
    if (kind === "work") work++;
    else sensitive++;
  }
  return { work, sensitive };
}

/** github_issue トリガーの設定。なければ null。 */
export function issueTrigger(cfg: Deps["cfg"], repo: string): { labels: string[] } | null {
  const t = cfg.triggers.find((x) => x.type === "github_issue");
  if (!t) return null;
  const repos = t.repos;
  if (Array.isArray(repos) && !repos.includes(repo)) return null;
  const labels = Array.isArray(t.labels) ? t.labels.map(String) : [];
  return { labels };
}

/** Issue を取り込んでタスクにし、人の担当を記録する。 */
export async function syncIssues(d: Deps): Promise<void> {
  if (!d.github) return;
  for (const repo of d.cfg.repositories.filter((r) => r.watch !== false && !isLocalRepo(r))) {
    const trigger = issueTrigger(d.cfg, repo.name);
    const syncAssignees = d.cfg.claim.humans.sync_github_assignees;
    if (!trigger && !syncAssignees) continue;
    const { owner, name } = parseRemote(repo.remote);
    const since = await getCursor(d.db, repo.name, "issues");
    if (!since) {
      // 初回は今から。過去の Issue をまとめてタスクにしない
      await setCursor(d.db, repo.name, "issues", new Date().toISOString());
      continue;
    }
    try {
      const issues = await d.github.listIssuesSince(owner, name, since);
      let latest = since;
      for (const issue of issues) {
        if (issue.updated_at > latest) latest = issue.updated_at;
        if (issue.pull_request) continue;
        if (trigger) await intakeIssue(d, repo, owner, name, issue, trigger.labels);
        if (syncAssignees) await syncAssignee(d, repo, issue);
      }
      await setCursor(d.db, repo.name, "issues", latest);
    } catch (e) {
      d.log(`${repo.name}: Issue を読めない（${e instanceof Error ? e.message : e}）`);
    }
  }
}

async function tasksLastHour(db: Q): Promise<number> {
  const r = await db.query<{ n: string }>(
    "select count(*) as n from tasks where source like 'github_issue#%' and created_at > now() - interval '1 hour'");
  return Number(r.rows[0]?.n ?? 0);
}

export async function intakeIssue(
  d: Deps, repo: RepoConfig, owner: string, name: string, issue: Issue, labels: string[],
): Promise<Task | null> {
  const p = d.cfg.trigger_policy;
  const author = issue.user.login;
  if (issue.state !== "open") return null;
  if (!p.allowed_actors.includes(author) || p.ignore_actors.includes(author) || isBot(author, d.cfg.watcher.bot_logins, issue.user.type)) return null;
  if (labels.length && !issue.labels.some((l) => labels.includes(l.name))) return null;
  const source = `github_issue#${issue.number}`;
  const exists = await d.db.query("select 1 from tasks where repo = $1 and source = $2", [repo.name, source]);
  if ((exists.rowCount ?? 0) > 0) return null;
  if ((await tasksLastHour(d.db)) >= p.max_tasks_per_hour) {
    d.log(`${repo.name}#${issue.number}: 1時間のタスク作成の上限に達したので、次の回に回す`);
    return null;
  }

  const checklist = parseChecklist(issue.body);
  const task = await createTask(d.db, {
    title: issue.title.slice(0, 200), repo: repo.name, source, hasExternalInput: true,
    criteria: checklist.map((body) => ({ kind: criterionKind(body), body })),
  }, ACTOR, p.max_task_depth);
  if (checklist.length) {
    // 許可した人が書いた条件なので、原文のまま使って ready にする
    await transition(d.db, task.id, task.version, "ready", ACTOR, `from ${source}`);
  } else if (d.cfg.planner?.enabled) {
    // 条件がなければプランナーが分ける。proposed のまま置く（claimPlan が拾う）
    await d.github!.comment(owner, name, issue.number,
      `**agentflow**（\`${task.id}\`）: タスクにしました。受け入れ条件がないので、プランナーが条件つきのタスクに分けます。分けたタスクは人が承認してから取りかかります。`).catch(() => undefined);
  } else {
    await transition(d.db, task.id, task.version, "needs_human", ACTOR, "Issue に受け入れ条件（チェックリスト）がない");
    await d.github!.comment(owner, name, issue.number,
      `**agentflow**（\`${task.id}\`）: タスクにしましたが、受け入れ条件がありません。本文に \`- [ ] 条件\` の形で書いてください。書いたら人が \`agentflow-admin\` で ready にします。`).catch(() => undefined);
  }
  d.log(`${repo.name}#${issue.number} からタスク ${task.id} を作った`);
  return task;
}

/** Issue に人が付いていれば、そのタスクを人の担当として記録する。外れたら記録を消す（人の担当は ready に戻さない）。 */
export async function syncAssignee(d: Deps, repo: RepoConfig, issue: Issue): Promise<void> {
  const r = await d.db.query<Task>(
    "select * from tasks where repo = $1 and source = $2 and status in ('proposed', 'ready', 'needs_human')",
    [repo.name, `github_issue#${issue.number}`]);
  const task = r.rows[0];
  if (!task || task.assignee_type === "agent") return;
  const human = issue.assignees.find((a) => !isBot(a.login, d.cfg.watcher.bot_logins, a.type))?.login ?? null;
  if (human === task.assignee) return;
  await setFields(d.db, task.id, task.version, human ? { assignee: human, assignee_type: "human" } : { assignee: null, assignee_type: null });
  d.log(`${task.id}: 人の担当を ${human ?? "なし"} にした`);
}

/**
 * 手元だけで回すリポジトリ: 人が repositories/<名前> で main にマージしたかを確かめる。
 *   - 置いたコミットが main に入っていて approved なら merged にする
 *   - approved の前に入っていたら、警告を残して needs_human にする
 *   - マージされずにブランチが消されていたら needs_human にする（PR が閉じられたのと同じ）
 * 見るのは人のリポジトリだけ。エージェントのコンテナには渡していない。
 */
export async function syncLocal(d: Deps): Promise<void> {
  const r = await d.db.query<Task>(
    `select * from tasks where local_review and pushed_sha is not null
      and status in ('in_progress', 'in_review', 'qa', 'approved')`);
  for (const task of r.rows) {
    const repo = repoOf(d, task);
    if (!repo || !isLocalRepo(repo)) continue;
    const dir = repoDir(d.root, repo);
    const base = repo.default_branch ?? "main";
    const sha = task.pushed_sha!;
    if (!/^[0-9a-f]{40}$/.test(sha)) continue;
    // 直しの実行で新しいコミットを置く前のものは、まだ決められない
    if (task.status === "in_progress" && task.assignee_type === "agent") continue;
    // コミットが消えていたら（ブランチを消して gc した）マージされていないとみなす
    const merged = await gitOk(dir, ["merge-base", "--is-ancestor", sha, `refs/heads/${base}`]).catch(() => false);
    if (merged) {
      if (task.status === "approved") {
        await transition(d.db, task.id, task.version, "merged", ACTOR, `手元で ${base} にマージされた`, { merged_by: "local" });
        d.log(`${task.id}: 手元のマージを記録した（${task.branch}）`);
      } else {
        await raiseAlert(d, repo, `early-local:${repo.name}:${task.id}`, "merged_before_approval",
          `${task.id}「${task.title}」のブランチ ${task.branch} が、レビューと QA を通る前に ${base} にマージされました（${task.status}）。`);
        await transition(d.db, task.id, task.version, "needs_human", ACTOR, "承認の前にマージされた", { merged_by: "local" });
      }
      continue;
    }
    const exists = task.branch ? await gitOk(dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${task.branch}`]) : false;
    if (!exists) {
      await transition(d.db, task.id, task.version, "needs_human", ACTOR,
        `ブランチ ${task.branch ?? "?"} がマージされずに消された`, { local_review: false, branch: null, pushed_sha: null });
    }
  }
}
