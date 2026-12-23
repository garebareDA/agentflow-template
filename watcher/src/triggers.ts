// schedule と file_change のトリガー。どちらも agentflow.yml に人が書いて、人がコミットする。
//   - schedule: cron の時刻ごとにタスクを1つ作る（定期の見直し、依存の更新など）
//   - file_change: リポジトリの main（default_branch）で決めたパスが変わったら、タスクを1つ作る
// タイトル、説明、受け入れ条件はトリガーの設定に書く。条件があれば ready、なければ needs_human にする。
// 最初の1回は「今」を覚えるだけで、過去の分はタスクにしない。PC が止まっていた間の分は、まとめて1つだけ作る。
import { isLocalRepo, type AgentflowConfig, type RepoConfig } from "../../taskdb/src/config.js";
import { createTask, criterionKind, transition, type Task } from "../../taskdb/src/tasks.js";
import { ACTOR, repoDir, type Deps } from "./build.js";
import { lastFire, parseCron } from "../../taskdb/src/cron.js";
import { git, gitOk } from "./git.js";

interface Common {
  name: string;
  repo: string;
  title: string;
  body: string;
  criteria: string[];
  skipIfOpen: boolean;   // 前に作ったタスクが終わっていなければ、新しく作らない
  priority: number;
}
export interface ScheduleTrigger extends Common { cron: string }
export interface FileChangeTrigger extends Common { paths: string[]; branch: string | null }

const strs = (x: unknown) => (Array.isArray(x) ? x.map(String) : []);

function common(t: Record<string, unknown>): Common {
  return {
    name: String(t.name),
    repo: String(t.repo),
    title: String(t.title),
    body: typeof t.body === "string" ? t.body : "",
    criteria: strs(t.criteria),
    skipIfOpen: t.skip_if_open !== false,
    priority: typeof t.priority === "number" ? t.priority : 2,
  };
}

export function scheduleTriggers(cfg: AgentflowConfig): ScheduleTrigger[] {
  return cfg.triggers.filter((t) => t.type === "schedule").map((t) => ({ ...common(t), cron: String(t.cron) }));
}

export function fileChangeTriggers(cfg: AgentflowConfig): FileChangeTrigger[] {
  return cfg.triggers.filter((t) => t.type === "file_change").map((t) => ({
    ...common(t), paths: strs(t.paths), branch: typeof t.branch === "string" ? t.branch : null,
  }));
}

async function getState(db: Deps["db"], key: string): Promise<string | null> {
  const r = await db.query<{ value: string }>("select value from trigger_state where key = $1", [key]);
  return r.rows[0]?.value ?? null;
}

async function setState(db: Deps["db"], key: string, value: string): Promise<void> {
  await db.query(
    `insert into trigger_state (key, value) values ($1, $2)
     on conflict (key) do update set value = excluded.value, updated_at = now()`, [key, value]);
}

async function tasksLastHour(db: Deps["db"]): Promise<number> {
  const r = await db.query<{ n: string }>(
    `select count(*) as n from tasks
      where (source like 'github_issue#%' or source like 'linear#%' or source like 'schedule#%' or source like 'file_change#%')
        and created_at > now() - interval '1 hour'`);
  return Number(r.rows[0]?.n ?? 0);
}

/** 前に作ったタスクがまだ終わっていなければ、その id。 */
async function openTask(db: Deps["db"], repo: string, prefix: string): Promise<string | null> {
  const r = await db.query<{ id: string }>(
    `select id from tasks where repo = $1 and source like $2 and status not in ('merged', 'released', 'closed') limit 1`,
    [repo, `${prefix}%`]);
  return r.rows[0]?.id ?? null;
}

/**
 * トリガーからタスクを作る。作れなかったら null（上限、前のタスクが終わっていない、もう作った）。
 * null のときも、呼んだ側は覚えた値を進める（同じ回の分を何度も作ろうとしない）。上限だけは次の回にもう一度する。
 */
async function makeTask(d: Deps, repo: RepoConfig, t: Common, kind: "schedule" | "file_change", at: string, extra: string):
  Promise<{ task: Task | null; retry: boolean }> {
  const prefix = `${kind}#${t.name}@`;
  const source = `${prefix}${at}`;
  if (t.skipIfOpen) {
    const open = await openTask(d.db, repo.name, prefix);
    if (open) {
      d.log(`${repo.name}: ${kind} の ${t.name} は、前のタスク ${open} が終わっていないので作らない`);
      return { task: null, retry: false };
    }
  }
  const exists = await d.db.query("select 1 from tasks where repo = $1 and source = $2", [repo.name, source]);
  if ((exists.rowCount ?? 0) > 0) return { task: null, retry: false };
  if ((await tasksLastHour(d.db)) >= d.cfg.trigger_policy.max_tasks_per_hour) {
    d.log(`${repo.name}: ${kind} の ${t.name}: 1時間のタスク作成の上限に達したので、次の回に回す`);
    return { task: null, retry: true };
  }
  const task = await createTask(d.db, {
    title: t.title.slice(0, 200), repo: repo.name, source, priority: t.priority,
    criteria: t.criteria.map((body) => ({ kind: criterionKind(body), body })),
  }, ACTOR, d.cfg.trigger_policy.max_task_depth);
  const material = [t.body.trim(), extra.trim()].filter(Boolean).join("\n\n");
  if (material) await d.db.query("insert into task_material (task_id, body) values ($1, $2)", [task.id, material.slice(0, 20_000)]);
  if (t.criteria.length) {
    await transition(d.db, task.id, task.version, "ready", ACTOR, `from ${source}`);
  } else {
    await transition(d.db, task.id, task.version, "needs_human", ACTOR, `${kind} の ${t.name} に受け入れ条件（criteria）がない`);
  }
  d.log(`${repo.name}: ${kind} の ${t.name} からタスク ${task.id} を作った`);
  return { task, retry: false };
}

function repoFor(d: Deps, name: string): RepoConfig | null {
  const repo = d.cfg.repositories.find((r) => r.name === name);
  return repo && repo.watch !== false ? repo : null;
}

/** cron の時刻が来たトリガーごとに、タスクを1つ作る。 */
export async function syncSchedules(d: Deps, now = new Date()): Promise<void> {
  for (const t of scheduleTriggers(d.cfg)) {
    const repo = repoFor(d, t.repo);
    if (!repo) continue;
    const key = `schedule:${t.name}`;
    try {
      const seen = await getState(d.db, key);
      if (!seen) {
        await setState(d.db, key, now.toISOString());
        d.log(`${repo.name}: schedule の ${t.name}（${t.cron}）をこれから見る`);
        continue;
      }
      const fire = lastFire(parseCron(t.cron), new Date(seen), now);
      if (!fire) continue;
      const { retry } = await makeTask(d, repo, t, "schedule", fire.toISOString(), `予定の時刻: ${fire.toISOString()}（${t.cron}）`);
      if (!retry) await setState(d.db, key, now.toISOString());
    } catch (e) {
      d.log(`${repo.name}: schedule の ${t.name} を見られない（${e instanceof Error ? e.message : e}）`);
    }
  }
}

/** 人の main の先頭。GitHub のリポジトリは origin から取ってくる。手元だけのリポジトリは人のブランチを見るだけ。 */
async function branchHead(d: Deps, repo: RepoConfig, branch: string): Promise<string> {
  const dir = repoDir(d.root, repo);
  if (isLocalRepo(repo)) return git(dir, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
  await git(dir, ["fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  return git(dir, ["rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`]);
}

/** 決めたパスが main で変わったトリガーごとに、タスクを1つ作る。 */
export async function syncFileChanges(d: Deps): Promise<void> {
  for (const t of fileChangeTriggers(d.cfg)) {
    const repo = repoFor(d, t.repo);
    if (!repo) continue;
    const key = `file_change:${t.name}`;
    const branch = t.branch ?? repo.default_branch ?? "main";
    try {
      const head = (await branchHead(d, repo, branch)).trim();
      if (!/^[0-9a-f]{40}$/.test(head)) continue;
      const seen = await getState(d.db, key);
      if (!seen) {
        await setState(d.db, key, head);
        d.log(`${repo.name}: file_change の ${t.name}（${t.paths.join(", ")}）を ${branch} の ${head.slice(0, 7)} から見る`);
        continue;
      }
      if (seen === head) continue;
      const dir = repoDir(d.root, repo);
      if (!(await gitOk(dir, ["merge-base", "--is-ancestor", seen, head]))) {
        // 履歴が書き換えられた。どこから比べればよいか分からないので、今から見直す
        d.log(`${repo.name}: file_change の ${t.name}: ${branch} の履歴が変わったので、${head.slice(0, 7)} から見直す`);
        await setState(d.db, key, head);
        continue;
      }
      const changed = (await git(dir, ["diff", "--name-only", `${seen}..${head}`, "--", ...t.paths]))
        .split("\n").map((s) => s.trim()).filter(Boolean);
      if (!changed.length) {
        await setState(d.db, key, head);
        continue;
      }
      // コミットの文は書く役が書いたものもあるので渡さない。変わったファイルと範囲だけを渡す
      const extra = [`${branch} の ${seen.slice(0, 12)}..${head.slice(0, 12)} で変わったファイル:`, ...changed.slice(0, 50).map((f) => `- ${f}`),
        "中身は作業ブランチの git diff で見る。"].join("\n");
      const { retry } = await makeTask(d, repo, t, "file_change", head, extra);
      if (!retry) await setState(d.db, key, head);
    } catch (e) {
      d.log(`${repo.name}: file_change の ${t.name} を見られない（${e instanceof Error ? e.message : e}）`);
    }
  }
}
