import { randomUUID } from "node:crypto";

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/** タスクのブランチ名。試行回数を入れ、古い試行への push を見分ける（6、22）。 */
export function branchName(taskId: string, attempt: number): string {
  return `agent/${taskId}/try-${attempt}`;
}

/** ブランチ名から task_id と試行回数を読む。agent/ でないブランチは null。 */
export function parseBranch(ref: string): { taskId: string; attempt: number } | null {
  const m = /^agent\/([A-Za-z0-9_-]+)\/try-(\d+)$/.exec(ref.replace(/^refs\/heads\//, ""));
  return m ? { taskId: m[1]!, attempt: Number(m[2]) } : null;
}
