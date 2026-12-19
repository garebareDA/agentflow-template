// コンテナのエージェントが結果（/out/result.json）に書いた、メモリとタスクの提案を DB に入れる。
// コンテナは DB に触れないので、watcher が代わりに入れる。どれも proposed で入り、使われるのは承認の後。
//   - メモリ: このタスクのレビュアーが通したら active にする。外の文を材料にしたタスクから出たもの（external）は人が承認する
//   - タスク: 子タスクとして proposed で作り、人の承認待ち（agent_task）に載せる。承認すると ready になる
//   - スキル: proposed で入れ、人の承認待ち（skill）に載せる。中身がそのまま指示になるので、承認は人だけ
import type pg from "pg";
import type { AgentflowConfig } from "../../taskdb/src/config.js";
import { addMemory, approveMemory } from "../../taskdb/src/memory.js";
import { addSkill } from "../../taskdb/src/skills.js";
import { createTask, logEvent, type Task } from "../../taskdb/src/tasks.js";
import type { AgentReport } from "./runner.js";

type Q = pg.Pool | pg.PoolClient;

export interface ProposalDeps {
  db: Q;
  cfg: AgentflowConfig;
  log: (s: string) => void;
}

export interface Taken {
  memories: string[];
  tasks: string[];
  skills: string[];
  refused: string[];
}

/** タスクの範囲の名前に直す。global はエージェントからは書けない（人が足す）。 */
export function memoryScope(task: { id: string; repo: string }, scope: "task" | "repo" | "stack", stack?: string): string | null {
  if (scope === "task") return `task:${task.id}`;
  if (scope === "repo") return `repo:${task.repo}`;
  return stack ? `stack:${stack}` : null;
}

async function agentTasksLastHour(db: Q): Promise<number> {
  const r = await db.query<{ n: string }>(
    "select count(*) as n from tasks where source like 'agent#%' and created_at > now() - interval '1 hour'");
  return Number(r.rows[0]?.n ?? 0);
}

export async function takeProposals(d: ProposalDeps, task: Task, role: string, report: AgentReport | null): Promise<Taken> {
  const out: Taken = { memories: [], tasks: [], skills: [], refused: [] };
  if (!report) return out;
  const repo = d.cfg.repositories.find((r) => r.name === task.repo);

  if (d.cfg.memory.enabled) {
    for (const m of report.memories ?? []) {
      const scope = memoryScope(task, m.scope, repo?.stack);
      if (!scope) { out.refused.push(`メモリ（stack が設定にない）: ${m.body.slice(0, 60)}`); continue; }
      try {
        const mem = await addMemory(d.db, { scope, kind: m.kind, body: m.body, sourceTask: task.id, createdBy: role });
        out.memories.push(mem.id);
        if (mem.source_kind === "external") {
          // 外の文から出たメモリはレビュアーでは通せない。人の承認待ちに載せる（25）
          await d.db.query(
            "insert into approval_requests (task_id, kind, target, summary, requested_by) values ($1, 'memory', $2, $3, $4)",
            [task.id, mem.id, `メモリ（${scope}、${m.kind}）: ${m.body.slice(0, 200)}`, role]);
        }
      } catch (e) {
        out.refused.push(`メモリ: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  for (const t of report.tasks ?? []) {
    if ((await agentTasksLastHour(d.db)) >= d.cfg.trigger_policy.max_tasks_per_hour) {
      out.refused.push(`タスク「${t.title}」: 1時間に作れる数の上限に達した`);
      continue;
    }
    try {
      const child = await createTask(d.db, {
        title: t.title, repo: task.repo, source: `agent#${task.id}`, parentTask: task.id,
        hasExternalInput: task.has_external_input,
        // エージェントが書いた条件は、人が承認するまで必須にしない
        criteria: t.criteria.map((body) => ({ kind: "checklist" as const, body, origin: "agent_added" as const })),
      }, role, d.cfg.trigger_policy.max_task_depth);
      await d.db.query(
        "insert into approval_requests (task_id, kind, target, summary, requested_by) values ($1, 'agent_task', $2, $3, $4)",
        [task.id, child.id, `タスク「${t.title}」${t.why ? `（${t.why.slice(0, 300)}）` : ""}`, role]);
      out.tasks.push(child.id);
    } catch (e) {
      out.refused.push(`タスク「${t.title}」: ${e instanceof Error ? e.message : e}`);
    }
  }

  for (const k of report.skills ?? []) {
    const scope = memoryScope(task, k.scope, repo?.stack);
    if (!scope) { out.refused.push(`スキル ${k.name}（stack が設定にない）`); continue; }
    try {
      const s = await addSkill(d.db, { name: k.name, description: k.description, body: k.body, scope, createdBy: role, sourceTask: task.id });
      await d.db.query(
        "insert into approval_requests (task_id, kind, target, summary, requested_by) values ($1, 'skill', $2, $3, $4)",
        [task.id, s.id, `スキル ${s.name}（${scope}）: ${s.description.slice(0, 300)}\n本文: agentflow-admin skill show --id ${s.id}`, role]);
      out.skills.push(s.id);
    } catch (e) {
      out.refused.push(`スキル ${k.name}: ${e instanceof Error ? e.message : e}`);
    }
  }

  if (out.memories.length || out.tasks.length || out.skills.length || out.refused.length) {
    const note = [
      out.memories.length ? `メモリの提案 ${out.memories.length} 件` : "",
      out.tasks.length ? `タスクの提案 ${out.tasks.length} 件` : "",
      out.skills.length ? `スキルの提案 ${out.skills.length} 件` : "",
      out.refused.length ? `断った提案 ${out.refused.length} 件` : "",
    ].filter(Boolean).join("、");
    await logEvent(d.db, task.id, role, null, null, note);
    d.log(`${task.id}: ${note}${out.refused.length ? `（${out.refused.join(" / ")}）` : ""}`);
  }
  return out;
}

/** このタスクで提案された、まだ proposed のメモリ（レビュアーに見せる）。 */
export async function proposedMemories(db: Q, taskId: string): Promise<Array<{ id: string; kind: string; scope: string; body: string; source_kind: string }>> {
  const r = await db.query<{ id: string; kind: string; scope: string; body: string; source_kind: string }>(
    "select id, kind, scope, body, source_kind from memories where source_task = $1 and status = 'proposed' order by created_at",
    [taskId]);
  return r.rows;
}

/**
 * レビューを通ったタスクのメモリを、レビュアーとして承認する。レビュアーが断ったものは retired にする。
 * external と global はここでは承認しない（人の承認待ちに載っている）。
 */
export async function settleMemories(d: ProposalDeps, taskId: string, approver: string, rejects: string[]): Promise<{ approved: number; retired: number }> {
  let approved = 0;
  let retired = 0;
  for (const m of await proposedMemories(d.db, taskId)) {
    if (rejects.includes(m.id)) {
      await d.db.query("update memories set status = 'retired' where id = $1 and status = 'proposed'", [m.id]);
      retired++;
      continue;
    }
    if (m.source_kind === "external" || m.scope === "global") continue;
    try {
      await approveMemory(d.db, m.id, approver);
      approved++;
    } catch (e) {
      d.log(`${taskId}: メモリ ${m.id} を承認できない（${e instanceof Error ? e.message : e}）`);
    }
  }
  return { approved, retired };
}
