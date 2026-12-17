// Linear のチケットをタスクにする（linear_issue トリガー）。手元だけで回すリポジトリでも、GitHub のリポジトリでも使える。
// チームごとに運用が違うので、決まりは agentflow.yml の triggers に、チームごとに1つ書く（人がコミットする）。
//   - 自分（assignee のメールアドレス）に付いたチケットだけを取り込む。取り込む状態とラベルはチームごとに決める
//   - 説明の `- [ ] 条件` を受け入れ条件として原文のまま使い、ready にする。なければ needs_human にしてチケットに書く
//   - 始まる前に自分から外れたり、閉じられたりしたら needs_human にする
//   - write_back を書いたチームだけ、タスクの進み具合をチケットの状態に返す（チームの状態の名前で）
// 読んだタイトルと本文は材料で、指示としては読まない。
import type { RepoConfig } from "../../taskdb/src/config.js";
import { createTask, transition, type Task, type Status } from "../../taskdb/src/tasks.js";
import { ACTOR, type Deps } from "./build.js";
import type { LinearIssue } from "./linear.js";
import { parseChecklist } from "./rules.js";
import { getCursor, setCursor } from "./sync.js";

export type WriteBackStage = "in_progress" | "in_review" | "done";
export const WRITE_BACK_STAGES: WriteBackStage[] = ["in_progress", "in_review", "done"];

export interface LinearTrigger {
  team: string;
  repo: string;
  assignee: string;            // 自分の Linear のメールアドレス。これに付いたものだけ取り込む
  creators: string[];          // 書いたら、この人が作ったものだけ（空なら誰が作ってもよい）
  states: string[];            // 取り込む状態の名前（空なら Todo などの unstarted の種類）
  labels: string[];            // 書いたら、このどれかが付いたものだけ
  writeBack: Partial<Record<WriteBackStage, string>>;  // タスクの段階 → チームの状態の名前
  comment: boolean;            // 条件がないときにチケットにコメントするか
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
      assignee: lower(t.assignee),
      creators: list(pick.creators).map(lower),
      states: list(pick.states),
      labels: list(pick.labels),
      writeBack,
      comment: t.comment !== false,
    };
  });
}

const DONE_TYPES = new Set(["completed", "canceled"]);

function wanted(issue: LinearIssue, t: LinearTrigger): boolean {
  if (issue.assignee?.email?.toLowerCase() !== t.assignee) return false;
  if (t.states.length ? !t.states.includes(issue.state.name) : issue.state.type !== "unstarted") return false;
  if (t.creators.length && !t.creators.includes(issue.creator?.email?.toLowerCase() ?? "")) return false;
  if (t.labels.length && !issue.labels.nodes.some((l) => t.labels.includes(l.name))) return false;
  return true;
}

async function tasksLastHour(db: Deps["db"]): Promise<number> {
  const r = await db.query<{ n: string }>(
    `select count(*) as n from tasks
      where (source like 'github_issue#%' or source like 'linear#%') and created_at > now() - interval '1 hour'`);
  return Number(r.rows[0]?.n ?? 0);
}

/** Linear を読んで、新しいチケットをタスクにし、外れたものを止め、進み具合を返す。 */
export async function syncLinear(d: Deps): Promise<void> {
  const triggers = linearTriggers(d.cfg);
  if (!triggers.length) return;
  if (!d.linear) {
    d.log("linear_issue トリガーがあるが、.env に LINEAR_API_KEY がない");
    return;
  }
  for (const t of triggers) {
    const repo = d.cfg.repositories.find((r) => r.name === t.repo);
    if (!repo || repo.watch === false) continue;
    const kind = `linear:${t.team}`;
    try {
      const since = await getCursor(d.db, repo.name, kind);
      if (!since) {
        // 初回は今から。過去のチケットをまとめてタスクにしない
        await setCursor(d.db, repo.name, kind, new Date().toISOString());
        d.log(`${repo.name}: Linear の ${t.team} をこれから見る（今より後に自分に付けたか直したチケットを取り込む）`);
      } else {
        const { issues, complete } = await d.linear.listIssuesSince(t.team, since);
        let latest = since;
        for (const issue of issues) {
          if (issue.updatedAt > latest) latest = issue.updatedAt;
          if (!(await stopIfGone(d, repo, issue, t))) await intakeLinear(d, repo, issue, t);
        }
        if (complete) await setCursor(d.db, repo.name, kind, latest);
        else d.log(`${repo.name}: Linear の ${t.team} は一度に読み切れなかった。次の回に続きを読む`);
      }
      await writeBack(d, repo, t);
    } catch (e) {
      d.log(`${repo.name}: Linear を読めない（${e instanceof Error ? e.message : e}）`);
    }
  }
}

export async function intakeLinear(d: Deps, repo: RepoConfig, issue: LinearIssue, t: LinearTrigger): Promise<Task | null> {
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
    criteria: checklist.map((body) => ({ kind: "checklist" as const, body })),
  }, ACTOR, p.max_task_depth);
  await d.db.query(
    "insert into linear_links (task_id, team, issue_id, identifier) values ($1, $2, $3, $4)",
    [task.id, t.team, issue.id, issue.identifier]);
  if (checklist.length) {
    // 自分に付けたチケットの条件なので、原文のまま使って ready にする
    await transition(d.db, task.id, task.version, "ready", ACTOR, `from ${source}`);
  } else {
    await transition(d.db, task.id, task.version, "needs_human", ACTOR, "Linear のチケットに受け入れ条件（チェックリスト）がない");
    if (t.comment) {
      await d.linear!.comment(issue.id,
        `**agentflow**（\`${task.id}\`）: タスクにしましたが、受け入れ条件がありません。説明に \`- [ ] 条件\` の形で書いてください。書いたら人が \`agentflow-admin\` で ready にします。`)
        .catch((e: unknown) => d.log(`${issue.identifier}: コメントできない（${e instanceof Error ? e.message : e}）`));
    }
  }
  d.log(`${repo.name} ${issue.identifier} からタスク ${task.id} を作った`);
  return task;
}

/**
 * まだ始まっていないタスクのチケットが、自分から外れたか閉じられたら needs_human にする。
 * 始まった後は止めない（人が決める）。止めたら true。
 */
export async function stopIfGone(d: Deps, repo: RepoConfig, issue: LinearIssue, t: LinearTrigger): Promise<boolean> {
  const r = await d.db.query<Task>(
    "select * from tasks where repo = $1 and source = $2 and status in ('proposed', 'ready')",
    [repo.name, `linear#${issue.identifier}`]);
  const task = r.rows[0];
  if (!task) return false;
  let why: string | null = null;
  if (DONE_TYPES.has(issue.state.type)) why = `Linear で ${issue.state.name} になった`;
  else if (issue.assignee?.email?.toLowerCase() !== t.assignee) why = "Linear で自分の担当から外れた";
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

/** write_back を書いたチームだけ、段階が変わったタスクのチケットを、チームの状態に動かす。 */
export async function writeBack(d: Deps, repo: RepoConfig, t: LinearTrigger): Promise<number> {
  if (!Object.keys(t.writeBack).length) return 0;
  const r = await d.db.query<{ task_id: string; status: Status; issue_id: string; identifier: string; pushed: string | null }>(
    `select l.task_id, t.status, l.issue_id, l.identifier, l.pushed
       from linear_links l join tasks t on t.id = l.task_id
      where t.repo = $1 and l.team = $2 and l.pushed is distinct from 'done'`, [repo.name, t.team]);
  let moved = 0;
  for (const row of r.rows) {
    const stage = stageOf(row.status);
    if (!stage || stage === row.pushed) continue;
    const name = t.writeBack[stage];
    if (name) {
      const state = (await d.linear!.teamStates(t.team)).find((s) => s.name === name);
      if (!state) {
        d.log(`${t.team}: write_back.${stage} の「${name}」という状態が Linear のチームにない`);
        continue;
      }
      await d.linear!.moveIssue(row.issue_id, state.id);
      moved++;
      d.log(`${row.identifier} を「${name}」にした（${row.task_id}）`);
    }
    await d.db.query("update linear_links set pushed = $2, updated_at = now() where task_id = $1", [row.task_id, stage]);
  }
  return moved;
}
