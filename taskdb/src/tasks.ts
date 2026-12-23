// タスクの操作。状態の遷移の正しさは DB 側（002_rules.sql）でも確かめる。
import type pg from "pg";
import { newId } from "./ids.js";

export type Status =
  | "proposed"
  | "ready"
  | "in_progress"
  | "in_review"
  | "qa"
  | "approved"
  | "merged"
  | "released"
  | "needs_human"
  | "closed";       // 人がやめたと決めた（af-admin task close）。ここから先へは進まない

export interface Task {
  id: string;
  title: string;
  repo: string;
  source: string | null;
  status: Status;
  priority: number;
  due_on: string | null;
  assignee: string | null;
  assignee_type: "agent" | "human" | null;
  lease_until: Date | null;
  attempts: number;
  runs: number;
  pr_number: number | null;
  worktree: string | null;
  exec_mode: "local" | "cloud" | null;
  cloud_session: string | null;
  improve_round: number;
  parent_task: string | null;
  depth: number;
  has_external_input: boolean;
  built_by: string | null;
  branch: string | null;
  base_sha: string | null;
  qa_sha: string | null;
  waiting_human: boolean;
  merged_by: string | null;
  local_review: boolean;      // 手元のリポジトリにブランチを置いてレビューに回した（GitHub を使わない）
  pushed_sha: string | null;  // 最後に置いたコミット
  version: number;
}

export interface Criterion {
  kind: "checklist" | "test" | "manual" | "proof";
  body: string;
  origin?: "written" | "agent_added" | "rewrite";
}

export interface NewTask {
  title: string;
  repo: string;
  source?: string;
  priority?: number;
  dueOn?: string;
  parentTask?: string;
  execMode?: "local" | "cloud";
  hasExternalInput?: boolean;
  criteria?: Criterion[];
}

type Q = pg.Pool | pg.PoolClient;

/** watcher が書き換える列。状態は transition で変える。 */
export type TaskField =
  | "pr_number" | "built_by" | "worktree" | "cloud_session" | "branch" | "base_sha" | "improve_round"
  | "qa_sha" | "waiting_human" | "merged_by" | "assignee" | "assignee_type" | "local_review" | "pushed_sha";
const TASK_FIELDS = new Set<string>([
  "pr_number", "built_by", "worktree", "cloud_session", "branch", "base_sha", "improve_round",
  "qa_sha", "waiting_human", "merged_by", "assignee", "assignee_type", "local_review", "pushed_sha",
]);

/** 状態を変えずに列を書く。version が合うときだけ。新しい version を返す。 */
export async function setFields(db: Q, taskId: string, version: number, fields: Partial<Pick<Task, TaskField>>): Promise<number> {
  const sets: string[] = [];
  const vals: unknown[] = [taskId, version];
  for (const [k, v] of Object.entries(fields)) {
    if (!TASK_FIELDS.has(k)) throw new Error(`書けない列: ${k}`);
    vals.push(v);
    sets.push(`${k} = $${vals.length}`);
  }
  if (sets.length === 0) return version;
  const r = await db.query<{ version: number }>(
    `update tasks set ${sets.join(", ")} where id = $1 and version = $2 returning version`, vals);
  if (r.rowCount === 0) throw new Error(`タスク ${taskId} の version が合わない（ほかで更新された）`);
  return r.rows[0]!.version;
}

/** タスクを proposed で作る。親があれば深さを1つ増やし、上限を超えたら断る（8）。 */
export async function createTask(db: Q, t: NewTask, actor: string, maxDepth: number): Promise<Task> {
  let depth = 0;
  if (t.parentTask) {
    const r = await db.query<{ depth: number }>("select depth from tasks where id = $1", [t.parentTask]);
    if (r.rowCount === 0) throw new Error(`親タスク ${t.parentTask} がない`);
    depth = r.rows[0]!.depth + 1;
    if (depth > maxDepth) throw new Error(`タスクの深さが上限 ${maxDepth} を超える`);
  }
  const id = newId("t");
  const r = await db.query<Task>(
    `insert into tasks (id, title, repo, source, priority, due_on, parent_task, depth, exec_mode, has_external_input)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning *`,
    [id, t.title, t.repo, t.source ?? null, t.priority ?? 2, t.dueOn ?? null, t.parentTask ?? null, depth,
     t.execMode ?? null, t.hasExternalInput ?? false],
  );
  let idx = 0;
  for (const c of t.criteria ?? []) {
    const origin = c.origin ?? "written";
    await db.query(
      `insert into acceptance_criteria (task_id, idx, kind, body, original_body, origin, approval)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [id, idx++, c.kind, c.body, origin === "written" ? c.body : null, origin,
       origin === "written" ? "not_needed" : "pending"],
    );
  }
  await logEvent(db, id, actor, null, "proposed", "created");
  return r.rows[0]!;
}

export async function logEvent(
  db: Q, taskId: string, actor: string, from: string | null, to: string | null, note?: string, eventId?: string,
): Promise<boolean> {
  const r = await db.query(
    `insert into task_events (event_id, task_id, actor, from_status, to_status, note)
     values ($1, $2, $3, $4, $5, $6) on conflict (event_id) do nothing`,
    [eventId ?? newId("ev"), taskId, actor, from, to, note ?? null],
  );
  return (r.rowCount ?? 0) > 0;   // false なら同じ出来事をもう処理している
}

/**
 * ready のタスクを1つ取る。1文の条件付き更新で取り合いを防ぐ。
 * 順番は優先度、期限、作成順。依存先がすべて merged か released のものだけ。
 */
/** まだテストを書く役が動いていない、固定されていない test か proof の条件がある（必須の条件だけ数える）。 */
const NEEDS_TESTS = `exists (select 1 from acceptance_criteria c
                             where c.task_id = t.id and c.kind in ('test', 'proof') and c.file_hash is null
                               and (c.origin = 'written' or c.approval = 'approved'))
                   and not exists (select 1 from runs r where r.task_id = t.id and r.role = 'test-writer')`;

export async function claimNext(
  db: Q, agent: string, leaseMinutes: number, repo?: string, opts: { skipUnwrittenTests?: boolean } = {},
): Promise<Task | null> {
  const r = await db.query<Task>(
    `update tasks set status = 'in_progress', assignee = $1, assignee_type = 'agent',
            lease_until = now() + make_interval(mins => $2), attempts = attempts + 1, runs = runs + 1
      where id = (select t.id from tasks t
                   where t.status = 'ready'
                     and t.assignee_type is null
                     and ($3::text is null or t.repo = $3)
                     and not ($4::boolean and ${NEEDS_TESTS})
                     and not exists (select 1 from task_deps d join tasks x on x.id = d.depends_on
                                      where d.task_id = t.id and x.status not in ('merged', 'released'))
                   order by t.priority, t.due_on nulls last, t.created_at
                   limit 1
                   for update skip locked)
      returning *`,
    [agent, leaseMinutes, repo ?? null, opts.skipUnwrittenTests ?? false],
  );
  const t = r.rows[0] ?? null;
  if (t) await logEvent(db, t.id, agent, "ready", "in_progress", `claim try-${t.attempts}`);
  return t;
}

/** リースを延ばす。version が合わなければ false を返し、呼び出し側はその場で止まる（6）。 */
export async function heartbeat(db: Q, taskId: string, version: number, agent: string, leaseMinutes: number): Promise<number | null> {
  const r = await db.query<{ version: number }>(
    `update tasks set lease_until = now() + make_interval(mins => $4)
      where id = $1 and version = $2 and assignee = $3 and status in ('proposed', 'ready', 'in_progress', 'in_review', 'qa')
      returning version`,
    [taskId, version, agent, leaseMinutes],
  );
  return r.rows[0]?.version ?? null;
}

/** 状態を進める。claim 時の version が合うときだけ書く。 */
export async function transition(
  db: Q, taskId: string, version: number, to: Status, actor: string, note?: string,
  extra: Partial<Pick<Task, TaskField>> = {},
): Promise<Task> {
  const before = await db.query<Task>("select * from tasks where id = $1", [taskId]);
  const cur = before.rows[0];
  if (!cur) throw new Error(`タスク ${taskId} がない`);
  const sets = ["status = $3"];
  const vals: unknown[] = [taskId, version, to];
  for (const [k, v] of Object.entries(extra)) {
    if (!TASK_FIELDS.has(k)) throw new Error(`書けない列: ${k}`);
    vals.push(v);
    sets.push(`${k} = $${vals.length}`);
  }
  // 段階が変わったら担当とリースを外す。次の段階の役が改めて取る
  if (!("assignee" in extra)) sets.push("assignee = null, assignee_type = null, lease_until = null");
  const r = await db.query<Task>(
    `update tasks set ${sets.join(", ")} where id = $1 and version = $2 returning *`,
    vals,
  );
  if (r.rowCount === 0) throw new Error(`タスク ${taskId} の version が合わない（ほかで更新された）`);
  await logEvent(db, taskId, actor, cur.status, to, note);
  return r.rows[0]!;
}

/**
 * レビューや QA の段階のタスクを1つ取る。状態は変えず、担当とリースだけ付ける。
 * 人の確認待ち（waiting_human）は取らない。
 */
export async function claimStage(
  db: Q, status: "in_review" | "qa", role: string, leaseMinutes: number, exclude: string[] = [],
): Promise<Task | null> {
  const r = await db.query<Task>(
    `update tasks set assignee = $2, assignee_type = 'agent', lease_until = now() + make_interval(mins => $3)
      where id = (select id from tasks
                   where status = $1 and assignee is null and not waiting_human and (pr_number is not null or local_review)
                     and not (id = any($4::text[]))
                   order by priority, due_on nulls last, updated_at
                   limit 1 for update skip locked)
      returning *`,
    [status, role, leaseMinutes, exclude],
  );
  return r.rows[0] ?? null;
}

/**
 * プランナーに渡すタスクを取る。受け入れ条件のない proposed のタスクで、まだプランナーが動いていないもの。
 * エージェントが提案した子タスク（agent#）は条件つきなので入らない。
 */
export async function claimPlan(db: Q, leaseMinutes: number, exclude: string[] = []): Promise<Task | null> {
  const r = await db.query<Task>(
    `update tasks set assignee = 'planner', assignee_type = 'agent', lease_until = now() + make_interval(mins => $1)
      where id = (select t.id from tasks t
                   where t.status = 'proposed' and t.assignee is null and coalesce(t.source, '') not like 'agent#%'
                     and not exists (select 1 from acceptance_criteria c where c.task_id = t.id)
                     and not exists (select 1 from runs r where r.task_id = t.id and r.role = 'planner')
                     and not (t.id = any($2::text[]))
                   order by t.priority, t.due_on nulls last, t.created_at
                   limit 1 for update skip locked)
      returning *`,
    [leaseMinutes, exclude],
  );
  return r.rows[0] ?? null;
}

/**
 * テストを書く役に渡すタスクを取る。ready のまま担当だけ付ける（書き終わったら人の承認待ちにする）。
 * 依存先が終わっていないものは取らない。
 */
export async function claimTestWrite(db: Q, leaseMinutes: number, exclude: string[] = []): Promise<Task | null> {
  const r = await db.query<Task>(
    `update tasks set assignee = 'test-writer', assignee_type = 'agent', lease_until = now() + make_interval(mins => $1),
            runs = runs + 1
      where id = (select t.id from tasks t
                   where t.status = 'ready' and t.assignee_type is null and ${NEEDS_TESTS}
                     and not exists (select 1 from task_deps d join tasks x on x.id = d.depends_on
                                      where d.task_id = t.id and x.status not in ('merged', 'released'))
                     and not (t.id = any($2::text[]))
                   order by t.priority, t.due_on nulls last, t.created_at
                   limit 1 for update skip locked)
      returning *`,
    [leaseMinutes, exclude],
  );
  return r.rows[0] ?? null;
}

/** 指摘を直す実行のために、レビューから戻ってきたタスクを取る。試行回数は増やさない。 */
export async function claimFix(db: Q, leaseMinutes: number, exclude: string[] = []): Promise<Task | null> {
  const r = await db.query<Task>(
    `update tasks set assignee = 'builder', assignee_type = 'agent',
            lease_until = now() + make_interval(mins => $1), runs = runs + 1
      where id = (select id from tasks
                   where status = 'in_progress' and assignee is null and (pr_number is not null or local_review)
                     and not (id = any($2::text[]))
                   order by priority, due_on nulls last, updated_at
                   limit 1 for update skip locked)
      returning *`,
    [leaseMinutes, exclude],
  );
  const t = r.rows[0] ?? null;
  if (t) await logEvent(db, t.id, "builder", "in_progress", "in_progress", `fix round ${t.improve_round}`);
  return t;
}

/** いまエージェントが動かしている数（どの段階でも）。 */
export async function busyAgents(db: Q): Promise<number> {
  const r = await db.query<{ n: string }>(
    "select count(*) as n from tasks where assignee_type = 'agent' and lease_until > now()");
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * needs_human で止まった PR を、人が見て QA に進める（人のロールだけ。DB も確かめる）。
 * エージェントが残した指摘と、人の判断に回した話題は、人が見送ったことにする。直しを待つ人の指摘が残っていれば進めない。
 */
export async function sendToQa(db: Q, taskId: string, by: string): Promise<{ declined: number }> {
  const human = await db.query("select 1 from review_items where task_id = $1 and source = 'human' and status = 'open'", [taskId]);
  if (human.rowCount) throw new Error("人の指摘が残っている。直しに戻すか、指摘を片付けてから進める");
  const r = await db.query(
    `update tasks set status = 'qa', waiting_human = false, qa_sha = null, assignee = null, assignee_type = null, lease_until = null
      where id = $1 and status = 'needs_human' and not (local_review and merged_by is not null) returning id`, [taskId]);
  if ((r.rowCount ?? 0) === 0) throw new Error("needs_human のタスクだけ QA に進められる（手元だけのリポジトリは、マージの前だけ）");
  const items = await db.query("update review_items set status = 'declined' where task_id = $1 and status in ('open', 'needs_human')", [taskId]);
  await logEvent(db, taskId, by, "needs_human", "qa", `sent to QA by human（見送った指摘 ${items.rowCount ?? 0} 件）`);
  return { declined: items.rowCount ?? 0 };
}

/**
 * やめたタスクを閉じる（人のロールだけ。DB も確かめる）。DB からは消さない。
 * 閉じられるのは proposed、needs_human、人の確認待ちの QA。待っているタスクがあれば、そちらが始まらなくなるので閉じない。
 */
export async function closeTask(db: Q, taskId: string, by: string, reason: string): Promise<{ from: string }> {
  const t = await db.query<{ status: string }>("select status from tasks where id = $1 for update", [taskId]);
  const from = t.rows[0]?.status;
  if (!from) throw new Error(`タスク ${taskId} がない`);
  if (!["proposed", "needs_human", "qa"].includes(from)) throw new Error(`タスクが ${from} なので閉じられない（proposed、needs_human、確認待ちのときだけ）`);
  const waiting = await db.query<{ id: string }>(
    `select x.id from task_deps d join tasks x on x.id = d.task_id
      where d.depends_on = $1 and x.status not in ('merged', 'released', 'closed') order by x.id`, [taskId]);
  if (waiting.rowCount) throw new Error(`このタスクを待っているタスクがある: ${waiting.rows.map((r) => r.id).join(", ")}`);
  await db.query(
    "update tasks set status = 'closed', waiting_human = false, assignee = null, assignee_type = null, lease_until = null where id = $1", [taskId]);
  await db.query("update review_items set status = 'declined' where task_id = $1 and status in ('open', 'needs_human')", [taskId]);
  await db.query(
    `update approval_requests set status = 'rejected', decided_at = now()
      where status = 'pending' and (task_id = $1 or (kind = 'agent_task' and target = $1))`, [taskId]);
  await logEvent(db, taskId, by, from, "closed", `closed by human: ${reason}`);
  return { from };
}

/** いまの QA が、人が needs_human から進めたものか（この遷移は、DB が人のロールにしか許さない）。 */
export async function sentToQaByHuman(db: Q, taskId: string): Promise<boolean> {
  const r = await db.query<{ from_status: string | null }>(
    "select from_status from task_events where task_id = $1 and to_status = 'qa' order by at desc limit 1", [taskId]);
  return r.rows[0]?.from_status === "needs_human";
}

/**
 * レビューや QA の段階で、エージェントを起こす前に失敗したときに、リースを minutes 分後までに縮める。延ばすことはしない。
 * すぐに外さないのは、同じ失敗を毎周くり返さないため。
 */
export async function shortenStageLease(db: Q, taskId: string, role: string, minutes: number): Promise<boolean> {
  const r = await db.query(
    `update tasks set lease_until = least(lease_until, now() + make_interval(mins => $3))
      where id = $1 and assignee = $2 and assignee_type = 'agent' and status in ('in_review', 'qa')`,
    [taskId, role, minutes]);
  return (r.rowCount ?? 0) > 0;
}

/** レビューや QA の段階でリースが切れたものは、担当だけ外す。 */
export async function expireStageLeases(db: Q): Promise<number> {
  const r = await db.query(
    `update tasks set assignee = null, assignee_type = null, lease_until = null
      where status in ('proposed', 'ready', 'in_review', 'qa', 'approved') and assignee_type = 'agent' and lease_until < now()`);
  return r.rowCount ?? 0;
}

/** 期限が切れたエージェントのリースを ready に戻す。人の担当と cloud は戻さない（13、22）。 */
export async function expireLeases(db: Q, actor: string): Promise<string[]> {
  const r = await db.query<{ id: string }>(
    `select id, version from tasks
      where status = 'in_progress' and assignee_type = 'agent'
        and coalesce(exec_mode, 'local') = 'local' and lease_until < now() and pr_number is null and not local_review`,
  );
  const out: string[] = [];
  for (const row of r.rows as Array<{ id: string; version: number }>) {
    try {
      await transition(db, row.id, row.version, "ready", actor, "lease expired");
      out.push(row.id);
    } catch {
      // ほかで更新されたものは飛ばす
    }
  }
  // PR（または手元のブランチ）のある直しの実行は ready に戻さず、担当だけ外して同じ PR で直し直す
  const fix = await db.query<{ id: string }>(
    `update tasks set assignee = null, assignee_type = null, lease_until = null
      where status = 'in_progress' and assignee_type = 'agent' and lease_until < now() and (pr_number is not null or local_review)
      returning id`);
  out.push(...fix.rows.map((x) => x.id));
  return out;
}

/** 回数の上限を超えたタスクを needs_human にする（9、21）。 */
export async function enforceLimits(db: Q, actor: string, maxAttempts: number, maxRuns: number): Promise<string[]> {
  const r = await db.query<{ id: string; version: number }>(
    `select id, version from tasks
      where status in ('ready', 'in_progress', 'in_review', 'qa')
        and (attempts >= $1 or runs >= $2)
        and not (status = 'in_progress' and lease_until > now())`,
    [maxAttempts, maxRuns],
  );
  const out: string[] = [];
  for (const row of r.rows) {
    try {
      await transition(db, row.id, row.version, "needs_human", actor, "limit reached");
      out.push(row.id);
    } catch {
      /* 飛ばす */
    }
  }
  return out;
}

export async function runsToday(db: Q): Promise<number> {
  const r = await db.query<{ n: string }>(
    "select count(*) as n from runs where started_at >= date_trunc('day', now())",
  );
  return Number(r.rows[0]?.n ?? 0);
}

export async function listTasks(db: Q, status?: string): Promise<Task[]> {
  const r = await db.query<Task>(
    `select * from tasks where ($1::text is null or status = $1)
      order by priority, due_on nulls last, created_at`,
    [status ?? null],
  );
  return r.rows;
}

/**
 * 条件の文の頭で種類を決める。「[test]」か「test:」で始まれば受け入れテスト（テストを書く役が tests/acceptance/ に書く）、
 * 「[proof]」か「proof:」なら Lean の証明（テストを書く役が定理の文を書き、書く役が証明する）、
 * 「[manual]」か「manual:」なら人が確かめる条件、ほかは checklist。文は原文のまま残す。
 */
export function criterionKind(body: string): "checklist" | "test" | "manual" | "proof" {
  const m = /^\s*(?:\[(test|manual|proof)\]|(test|manual|proof)\s*[:：])/i.exec(body);
  const k = (m?.[1] ?? m?.[2])?.toLowerCase();
  return k === "test" || k === "manual" || k === "proof" ? k : "checklist";
}

export async function criteriaFor(db: Q, taskId: string) {
  const r = await db.query<{
    idx: number; kind: string; body: string; origin: string; approval: string; test_path: string | null;
  }>("select idx, kind, body, origin, approval, test_path from acceptance_criteria where task_id = $1 order by idx", [taskId]);
  return r.rows;
}

export async function costToday(db: Q): Promise<number> {
  const r = await db.query<{ n: string | null }>(
    "select sum(cost_usd) as n from runs where started_at >= date_trunc('day', now())");
  return Number(r.rows[0]?.n ?? 0);
}

export async function costForTask(db: Q, taskId: string): Promise<number> {
  const r = await db.query<{ n: string | null }>("select sum(cost_usd) as n from runs where task_id = $1", [taskId]);
  return Number(r.rows[0]?.n ?? 0);
}

export async function startRun(db: Q, taskId: string, role: string, mode: string): Promise<number> {
  const r = await db.query<{ id: string }>(
    "insert into runs (task_id, role, exec_mode) values ($1, $2, $3) returning id", [taskId, role, mode]);
  return Number(r.rows[0]!.id);
}

export async function finishRun(
  db: Q, runId: number, outcome: string, costUsd: number | null, summary: string | null, container?: string,
): Promise<void> {
  await db.query(
    "update runs set ended_at = now(), outcome = $2, cost_usd = $3, summary = $4, container = $5 where id = $1",
    [runId, outcome, costUsd, summary, container ?? null]);
}

export async function openReviewItems(db: Q, taskId: string) {
  const r = await db.query<{ id: string; source: string; body: string }>(
    "select id, source, body from review_items where task_id = $1 and status = 'open' order by round, id", [taskId]);
  return r.rows;
}
