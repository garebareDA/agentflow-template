// 手元だけのリポジトリ（remote なし）に残った、終わったタスクのブランチを片付ける（repos prune-branches）。
//   - 書く役のブランチ agent/<タスク>/try-<n> と、テストを書く役のブランチ agentflow/tests/<タスク> だけを見る
//   - タスクが merged か released なら消してよい（マージに使わなかった試行のブランチも、もう要らない）
//   - 今チェックアウトしているブランチと、DB にないタスクのブランチは消さない
//   - 人のリポジトリを触るので、人が確かめてから消す。GitHub のリポジトリのブランチは触らない
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import type pg from "pg";
import { isLocalRepo, type AgentflowConfig } from "./config.js";
import { repoPath } from "./repos.js";

const exec = promisify(execFile);
const HARDEN = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
const git = async (cwd: string, args: string[]) => (await exec("git", [...HARDEN, ...args], { cwd })).stdout.trim();

/** ブランチの名前からタスクの id を読む。agentflow のブランチでなければ null。 */
export function taskOfBranch(branch: string): string | null {
  const m = /^agent\/([A-Za-z0-9_]+)\/try-\d+$/.exec(branch) ?? /^agentflow\/tests\/([A-Za-z0-9_]+)$/.exec(branch);
  return m ? m[1]! : null;
}

export interface Prunable { repo: string; dir: string; branch: string; task: string; status: string }

export async function prunableBranches(db: pg.Pool | pg.PoolClient, root: string, cfg: Pick<AgentflowConfig, "repositories">,
  only: string[] = []): Promise<Prunable[]> {
  const out: Prunable[] = [];
  for (const repo of cfg.repositories) {
    if (!isLocalRepo(repo) || (only.length && !only.includes(repo.name))) continue;
    const dir = repoPath(root, repo.name);
    if (!existsSync(dir)) continue;
    const branches = (await git(dir, ["for-each-ref", "--format=%(refname:short)", "refs/heads/agent/", "refs/heads/agentflow/tests/"]))
      .split("\n").filter(Boolean);
    const current = await git(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "");
    const byTask = new Map<string, string[]>();
    for (const b of branches) {
      const t = taskOfBranch(b);
      if (!t || b === current) continue;
      byTask.set(t, [...(byTask.get(t) ?? []), b]);
    }
    if (!byTask.size) continue;
    const r = await db.query<{ id: string; status: string }>("select id, status from tasks where id = any($1::text[])", [[...byTask.keys()]]);
    for (const row of r.rows) {
      if (row.status !== "merged" && row.status !== "released") continue;
      for (const branch of byTask.get(row.id) ?? []) out.push({ repo: repo.name, dir, branch, task: row.id, status: row.status });
    }
  }
  return out.sort((a, b) => `${a.repo} ${a.branch}`.localeCompare(`${b.repo} ${b.branch}`));
}

export async function deleteBranches(list: Prunable[]): Promise<void> {
  for (const p of list) await git(p.dir, ["branch", "-D", "--", p.branch]);
}
