// Linear のチケットをタスクにする（linear_issue トリガー）。手元だけで回すリポジトリでも、GitHub のリポジトリでも使える。
// Linear は公式の MCP 経由で読み書きする（linear.ts）。API キーは使わない。
// チームごとに運用が違うので、決まりは agentflow.yml の triggers に、チームごとに1つ書く（人がコミットする）。
//   - Linear の MCP にログインした自分に付いたチケットだけを取り込む。取り込む状態とラベルはチームごとに決める
//   - 説明の `- [ ] 条件` を受け入れ条件として原文のまま使い、ready にする。なければ needs_human にしてチケットに書く
//   - 始まる前に自分から外れたり、閉じられたりしたら needs_human にする
//   - write_back を書いたチームだけ、タスクの進み具合をチケットの状態に返す（チームの状態の名前で）
//   - Claude Code を1回動かすごとにお金がかかるので、チームごとに poll_minutes（既定 10 分）おきにだけ見る
// 読んだタイトルと本文は材料で、指示としては読まない。
import type { RepoConfig } from "../../taskdb/src/config.js";
import { createTask, criterionKind, transition, type Task, type Status } from "../../taskdb/src/tasks.js";
import { ACTOR, type Deps } from "./build.js";
import type { LinearAction, LinearIssue } from "./linear.js";
import { parseChecklist } from "./rules.js";
import { getCursor, setCursor } from "./sync.js";

export type WriteBackStage = "in_progress" | "in_review" | "done";
export const WRITE_BACK_STAGES: WriteBackStage[] = ["in_progress", "in_review", "done"];

export interface LinearTrigger {
  team: string;
  repo: string;
  creators: string[];          // 書いたら、この人が作ったものだけ（空なら誰が作ってもよい）
  states: string[];            // 取り込む状態の名前（空なら Todo などの unstarted の種類）
  labels: string[];            // 書いたら、このどれかが付いたものだけ
  writeBack: Partial<Record<WriteBackStage, string>>;  // タスクの段階 → チームの状態の名前
  comment: boolean;            // 条件がないときにチケットにコメントするか
  pollMinutes: number;         // 何分おきに Linear を見るか
}

const lower = (x: unknown) => String(x).trim().toLowerCase();
const list = (x: unknown) => (Array.isArray(x) ? x.map(String) : []);

/** linear_issue トリガーの一覧（チームごとに1つ、いくつでも書ける）。 */
export function linearTriggers(cfg: Deps["cfg"]): LinearTrigger[] {
  return cfg.triggers.filter((t) => t.type === "linear_issue").map((t) => {
    const pick = (t.pick ?? {}) as Record<string, unknown>;
    const wb = (t.write_back ?? {}) as Record<string, unknown>;
    const writeBack: LinearTrigger["writeBack"] = {};
    for (const k of WRITE_BACK_STAGES) if (typeof wb[k] === "string" && wb[k]) writeBack[k] = String(wb[k]);
    return {
      team: String(t.team),
      repo: String(t.repo),
      creators: list(pick.creators).map(lower),
      states: list(pick.states),
      labels: list(pick.labels),
      writeBack,
      comment: t.comment !== false,
      pollMinutes: typeof t.poll_minutes === "number" ? t.poll_minutes : 10,
    };
  });
}

const DONE_TYPES = new Set(["completed", "canceled"]);

function wanted(issue: LinearIssue, t: LinearTrigger): boolean {
  if (!issue.assignedToMe) return false;
  if (t.states.length ? !t.states.includes(issue.state.name) : issue.state.type !== "unstarted") return false;
  if (t.creators.length && !t.creators.includes(issue.creatorEmail ?? "")) return false;
  if (t.labels.length && !issue.labels.some((l) => t.labels.includes(l))) return false;
  return true;
}

async function tasksLastHour(db: Deps["db"]): Promise<number> {
  const r = await db.query<{ n: string }>(
    `select count(*) as n from tasks
      where (source like 'github_issue#%' or source like 'linear#%') and created_at > now() - interval '1 hour'`);
  return Number(r.rows[0]?.n ?? 0);
}

const lastPoll = new Map<string, number>();

/** Linear を読んで、新しいチケットをタスクにし、外れたものを止め、進み具合を返す。 */
export async function syncLinear(d: Deps, now = Date.now()): Promise<void> {
  const triggers = linearTriggers(d.cfg);
  if (!triggers.length) return;
  if (!d.linear) {
    d.log("linear_issue トリガーがあるが、Linear につなぐ準備ができていない");
    return;
  }
  for (const t of triggers) {
    const repo = d.cfg.repositories.find((r) => r.name === t.repo);
    if (!repo || repo.watch === false) continue;
    const kind = `linear:${t.team}`;
    const key = `${repo.name} ${kind}`;
    if (now - (lastPoll.get(key) ?? -Infinity) < t.pollMinutes * 60_000) continue;
    lastPoll.set(key, now);
    const actions: LinearAction[] = [];
    try {
      const since = await getCursor(d.db, repo.name, kind);
      if (!since) {
        // 初回は今から。過去のチケットをまとめてタスクにしない
        await setCursor(d.db, repo.name, kind, new Date(now).toISOString());
        d.log(`${repo.name}: Linear の ${t.team} をこれから見る（今より後に自分に付けたか直したチケットを取り込む）`);
      } else {
        const waiting = await d.db.query<{ identifier: string }>(
          `select l.identifier from linear_links l join tasks t on t.id = l.task_id
            where t.repo = $1 and l.team = $2 and t.status in ('proposed', 'ready')`, [repo.name, t.team]);
        const { issues, complete } = await d.linear.read(t.team, since, waiting.rows.map((r) => r.identifier));
        let latest = since;
        for (const issue of issues) {
          if (!new RegExp(`^${t.team}-\\d+$`, "i").test(issue.identifier)) continue;
          if (issue.assignedToMe && issue.updatedAt > latest) latest = issue.updatedAt;
          if (!(await stopIfGone(d, repo, issue))) await intakeLinear(d, repo, issue, t, actions);
        }
        if (complete) await setCursor(d.db, repo.name, kind, latest);
        else d.log(`${repo.name}: Linear の ${t.team} は一度に読み切れなかった。次の回に続きを読む`);
      }
      const moves = await writeBack(d, repo, t, actions);
      if (actions.length) await push(d, t, actions, moves);
    } catch (e) {
      d.log(`${repo.name}: Linear を読めない（${e instanceof Error ? e.message : e}）`);
    }
  }
}

/** 決めた操作を Linear にする。動かせた段階だけを覚え、できなかったものは次の回にもう一度する。 */
async function push(d: Deps, t: LinearTrigger, actions: LinearAction[], moves: Map<string, { taskId: string; stage: WriteBackStage }>) {
  let results: Array<{ identifier: string; ok: boolean }>;
  try {
    results = await d.linear!.write(t.team, actions);
  } catch (e) {
    d.log(`${t.team}: Linear に書けない（${e instanceof Error ? e.message : e}）。次の回にもう一度する`);
    return;
  }
  const ok = new Set(results.filter((r) => r.ok).map((r) => r.identifier));
  for (const a of actions) {
    if (!ok.has(a.identifier)) {
      d.log(`${a.identifier}: Linear に${a.kind === "move" ? `「${a.state}」へ動かせ` : "コメントでき"}なかった`);
      continue;
    }
    const m = a.kind === "move" ? moves.get(a.identifier) : undefined;
    if (a.kind === "move" && m) {
      await d.db.query("update linear_links set pushed = $2, updated_at = now() where task_id = $1", [m.taskId, m.stage]);
      d.log(`${a.identifier} を「${a.state}」にした（${m.taskId}）`);
    }
  }
}

export async function intakeLinear(d: Deps, repo: RepoConfig, issue: LinearIssue, t: LinearTrigger, actions: LinearAction[] = []): Promise<Task | null> {
  const p = d.cfg.trigger_policy;
  if (!wanted(issue, t)) return null;
  if (!new RegExp(`^${t.team}-\\d+$`, "i").test(issue.identifier)) return null;
  const source = `linear#${issue.identifier}`;
  const exists = await d.db.query("select 1 from tasks where repo = $1 and source = $2", [repo.name, source]);
  if ((exists.rowCount ?? 0) > 0) return null;
  if ((await tasksLastHour(d.db)) >= p.max_tasks_per_hour) {
    d.log(`${repo.name} ${issue.identifier}: 1時間のタスク作成の上限に達したので、次の回に回す`);
    return null;
  }

  const checklist = parseChecklist(issue.description);
  const task = await createTask(d.db, {
    title: issue.title.slice(0, 200), repo: repo.name, source, hasExternalInput: true,
    criteria: checklist.map((body) => ({ kind: criterionKind(body), body })),
  }, ACTOR, p.max_task_depth);
  await d.db.query(
    "insert into linear_links (task_id, team, issue_id, identifier) values ($1, $2, $3, $3)",
    [task.id, t.team, issue.identifier]);
  if (checklist.length) {
    // 自分に付けたチケットの条件なので、原文のまま使って ready にする
    await transition(d.db, task.id, task.version, "ready", ACTOR, `from ${source}`);
  } else if (d.cfg.planner?.enabled) {
    // 条件がなければプランナーが分ける。proposed のまま置く（claimPlan が拾う）
    if (t.comment) {
      actions.push({ identifier: issue.identifier, kind: "comment",
        body: `agentflow（${task.id}）: タスクにしました。受け入れ条件がないので、プランナーが条件つきのタスクに分けます。分けたタスクは人が承認してから取りかかります。` });
    }
  } else {
    await transition(d.db, task.id, task.version, "needs_human", ACTOR, "Linear のチケットに受け入れ条件（チェックリスト）がない");
    if (t.comment) {
      actions.push({ identifier: issue.identifier, kind: "comment",
        body: `agentflow（${task.id}）: タスクにしましたが、受け入れ条件がありません。説明に「- [ ] 条件」の形で書いてください。書いたら人が agentflow-admin で ready にします。` });
    }
  }
  d.log(`${repo.name} ${issue.identifier} からタスク ${task.id} を作った`);
  return task;
}

/**
 * まだ始まっていないタスクのチケットが、自分から外れたか閉じられたら needs_human にする。
 * 始まった後は止めない（人が決める）。止めたら true。
 */
export async function stopIfGone(d: Deps, repo: RepoConfig, issue: LinearIssue): Promise<boolean> {
  const r = await d.db.query<Task>(
    "select * from tasks where repo = $1 and source = $2 and status in ('proposed', 'ready')",
    [repo.name, `linear#${issue.identifier}`]);
  const task = r.rows[0];
  if (!task) return false;
  let why: string | null = null;
  if (DONE_TYPES.has(issue.state.type)) why = `Linear で ${issue.state.name} になった`;
  else if (!issue.assignedToMe) why = "Linear で自分の担当から外れた";
  if (!why) return false;
  await transition(d.db, task.id, task.version, "needs_human", ACTOR, why);
  d.log(`${task.id}: ${why}ので止めた`);
  return true;
}

/** タスクの状態を、チケットに返す段階にする。返さないものは null。 */
export function stageOf(status: Status): WriteBackStage | null {
  if (status === "in_progress" || status === "in_review" || status === "qa") return "in_progress";
  if (status === "approved") return "in_review";
  if (status === "merged" || status === "released") return "done";
  return null;
}

/** write_back を書いたチームだけ、段階が変わったタスクのチケットを、チームの状態に動かす操作を足す。 */
export async function writeBack(d: Deps, repo: RepoConfig, t: LinearTrigger, actions: LinearAction[]) {
  const moves = new Map<string, { taskId: string; stage: WriteBackStage }>();
  if (!Object.keys(t.writeBack).length) return moves;
  const r = await d.db.query<{ task_id: string; status: Status; identifier: string; pushed: string | null }>(
    `select l.task_id, t.status, l.identifier, l.pushed
       from linear_links l join tasks t on t.id = l.task_id
      where t.repo = $1 and l.team = $2 and l.pushed is distinct from 'done'`, [repo.name, t.team]);
  for (const row of r.rows) {
    const stage = stageOf(row.status);
    if (!stage || stage === row.pushed) continue;
    const name = t.writeBack[stage];
    if (name) {
      actions.push({ identifier: row.identifier, kind: "move", state: name });
      moves.set(row.identifier, { taskId: row.task_id, stage });
    } else {
      await d.db.query("update linear_links set pushed = $2, updated_at = now() where task_id = $1", [row.task_id, stage]);
    }
  }
  return moves;
}
