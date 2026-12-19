// テストを書く役が書いた受け入れテストを、人が承認して固定する（19、31）。agentflow-admin tests approve から使う。
// 承認待ち（acceptance_tests）のブランチにあるファイルのハッシュを記録し、タスクを ready に戻す。
// 以後ビルダーはこのブランチから始め、QA はハッシュが変わっていないかを確かめる。
import { createHash } from "node:crypto";
import type pg from "pg";
import { logEvent, transition } from "./tasks.js";

export interface LockResult { request: number; branch: string; locked: Array<{ idx: number; path: string; sha256: string }> }

/**
 * readFile はブランチの中のファイルを読む（admin-cli は git show で読む）。
 * tests_must_fail_on_main が true なら、main で失敗したと記録されていないテストは固定しない。
 */
export async function lockTests(
  c: pg.PoolClient, taskId: string, by: string, mustFail: boolean,
  readFile: (branch: string, path: string) => Buffer,
): Promise<LockResult> {
  const req = (await c.query<{ id: number; target: string }>(
    `select id, target from approval_requests
      where task_id = $1 and kind = 'acceptance_tests' and status = 'pending' order by id desc limit 1 for update`, [taskId])).rows[0];
  if (!req) throw new Error(`タスク ${taskId} に、承認待ちの受け入れテストがない`);
  const t = (await c.query<{ status: string; version: number }>("select status, version from tasks where id = $1 for update", [taskId])).rows[0];
  if (t?.status !== "needs_human") throw new Error(`needs_human のタスクだけ固定できる（今は ${t?.status}）`);

  const rows = (await c.query<{ idx: number; test_path: string | null; failed_on_main: boolean | null }>(
    `select idx, test_path, failed_on_main from acceptance_criteria
      where task_id = $1 and kind in ('test', 'proof') and (origin = 'written' or approval = 'approved') order by idx`, [taskId])).rows;
  const missing = rows.filter((r) => !r.test_path).map((r) => `#${r.idx}`);
  if (missing.length) throw new Error(`テストのない条件がある: ${missing.join(", ")}`);
  if (mustFail) {
    const passing = rows.filter((r) => r.failed_on_main !== true).map((r) => `#${r.idx}`);
    if (passing.length) throw new Error(`実装前の main で失敗したと記録されていないテストは固定しない（31）: ${passing.join(", ")}`);
  }

  const locked: LockResult["locked"] = [];
  for (const r of rows) {
    const sha256 = createHash("sha256").update(readFile(req.target, r.test_path!)).digest("hex");
    await c.query("update acceptance_criteria set file_hash = $3 where task_id = $1 and idx = $2", [taskId, r.idx, sha256]);
    await c.query("insert into approvals (task_id, kind, target, approved_by) values ($1, 'acceptance_tests', $2, $3)",
      [taskId, String(r.idx), by]);
    locked.push({ idx: r.idx, path: r.test_path!, sha256 });
  }
  await c.query("update approval_requests set status = 'approved', decided_at = now() where id = $1", [req.id]);
  await logEvent(c, taskId, by, null, null, `受け入れテストを固定した（${req.target}、${locked.length} 件）`);
  await transition(c, taskId, t.version, "ready", by, "受け入れテストを固定した");
  return { request: req.id, branch: req.target, locked };
}
