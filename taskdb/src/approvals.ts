// 承認待ち（approval_requests）を人が承認する、または断る。agentflow-admin の approve と reject から使う（30）。
import type pg from "pg";
import { approveMemory } from "./memory.js";
import { approveSkill } from "./skills.js";
import { logEvent, transition } from "./tasks.js";

export async function decideRequest(c: pg.PoolClient, id: number, by: string, approve: boolean): Promise<void> {
  const r = await c.query("select * from approval_requests where id = $1 and status = 'pending' for update", [id]);
  const req = r.rows[0] as { kind: string; task_id: string | null; target: string | null } | undefined;
  if (!req) throw new Error(`承認待ち ${id} がない`);
  if (approve && req.kind === "acceptance_tests") {
    throw new Error("受け入れテストは agentflow-admin tests approve --task <id> で承認する（ハッシュを固定するため）");
  }
  await c.query("update approval_requests set status = $2, decided_at = now() where id = $1",
    [id, approve ? "approved" : "rejected"]);

  if (!approve) {
    // 断った提案は使われないようにする。タスクは proposed のまま残す（取られるのは ready だけ）
    if (req.kind === "agent_task" && req.target) await logEvent(c, req.target, by, null, null, `承認待ち ${id} を却下`);
    if (req.kind === "memory" && req.target) {
      await c.query("update memories set status = 'retired' where id = $1 and status = 'proposed'", [req.target]);
    }
    if (req.kind === "skill" && req.target) {
      await c.query("update skills set status = 'retired' where id = $1 and status = 'proposed'", [req.target]);
    }
    return;
  }

  await c.query("insert into approvals (task_id, kind, target, approved_by) values ($1, $2, $3, $4)",
    [req.task_id, req.kind, req.target, by]);
  if ((req.kind === "criteria_rewrite" || req.kind === "agent_added_criteria") && req.task_id && req.target) {
    await c.query("update acceptance_criteria set approval = 'approved' where task_id = $1 and idx = $2",
      [req.task_id, Number(req.target)]);
  }
  // global のメモリと、外の文から出たメモリ（memory）は人が承認する（5、25）
  if ((req.kind === "global_memory" || req.kind === "memory") && req.target) await approveMemory(c, req.target, by);
  // スキルは中身がそのままエージェントへの指示になるので、人だけが承認する
  if (req.kind === "skill" && req.target) await approveSkill(c, req.target, by);
  if (req.kind === "agent_task" && req.target) {
    // エージェントが提案したタスク: 書いた条件を承認して ready にする
    await c.query("update acceptance_criteria set approval = 'approved' where task_id = $1 and origin = 'agent_added'", [req.target]);
    const t = await c.query<{ version: number }>("select version from tasks where id = $1 and status = 'proposed' for update", [req.target]);
    if (t.rows[0]) await transition(c, req.target, t.rows[0].version, "ready", by, `承認待ち ${id} を承認`);
  }
}
