// エージェントが使うスキル（Claude Code の SKILL.md）。人が足すか承認したものだけが active になる（012）。
// watcher はタスクの範囲に合う active なスキルを、コンテナの ~/.claude/skills/<名前>/SKILL.md に置く。
import type pg from "pg";
import { newId } from "./ids.js";

type Q = pg.Pool | pg.PoolClient;

export interface Skill {
  id: string;
  name: string;
  description: string;
  body: string;
  scope: string;
  status: "proposed" | "active" | "retired";
  source: "manual" | "agent" | "repo" | "template";   // repo と template は、人がマージしたファイルから watcher が入れたもの（013）
  source_path: string | null;
  created_by: string;
  approved_by: string | null;
}

export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SCOPE = /^(global|(repo|stack):[A-Za-z0-9._-]+)$/;

/** 確かめる。問題があれば文を返す。 */
export function checkSkill(s: { name: string; description: string; body: string; scope: string }): string | null {
  if (!SKILL_NAME.test(s.name)) return `スキルの名前は英小文字、数字、- だけ（64 文字まで）: ${s.name}`;
  if (!SCOPE.test(s.scope)) return `スキルの範囲は global、repo:<名前>、stack:<名前> のどれか: ${s.scope}`;
  if (!s.description.trim() || s.description.length > 1024) return "スキルの説明は 1 から 1024 文字";
  if (!s.body.trim() || s.body.length > 50_000) return "スキルの本文は 1 から 50000 文字";
  return null;
}

/** SKILL.md の文から、frontmatter の name と description、本文を読む。 */
export function parseSkillMarkdown(text: string): { name?: string; description?: string; body: string; humanOnly?: true } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { body: text.trim() };
  const field = (k: string) => {
    const f = new RegExp(`^${k}:\\s*(.*)$`, "m").exec(m[1]!)?.[1]?.trim();
    if (!f) return undefined;
    if (f.startsWith('"')) { try { return JSON.parse(f) as string; } catch { return f; } }
    return f.replace(/^'(.*)'$/, "$1");
  };
  const out: { name?: string; description?: string; body: string; humanOnly?: true } =
    { name: field("name"), description: field("description"), body: m[2]!.trim() };
  // disable-model-invocation: true は、人が /名前 で呼ぶだけのスキル。エージェントには渡さない
  if (field("disable-model-invocation") === "true") out.humanOnly = true;
  return out;
}

/** コンテナに置く SKILL.md。説明は1行にして、YAML の文字列として書く。 */
export function skillMarkdown(s: Pick<Skill, "name" | "description" | "body">): string {
  const desc = JSON.stringify(s.description.replace(/\s+/g, " ").trim());
  return `---\nname: ${s.name}\ndescription: ${desc}\n---\n\n${s.body.trim()}\n`;
}

export async function addSkill(
  db: Q, s: { name: string; description: string; body: string; scope: string; createdBy: string; sourceTask?: string; manual?: boolean },
): Promise<Skill> {
  const bad = checkSkill(s);
  if (bad) throw new Error(bad);
  // source を書けるのは人のロールだけ（エージェントのロールの提案は agent のまま）
  const r = await db.query<Skill>(
    `insert into skills (id, name, description, body, scope, source_task, created_by${s.manual ? ", source" : ""})
     values ($1, $2, $3, $4, $5, $6, $7${s.manual ? ", 'manual'" : ""}) returning *`,
    [newId("sk"), s.name, s.description, s.body, s.scope, s.sourceTask ?? null, s.createdBy]);
  return r.rows[0]!;
}

/** 人がマージしたファイルから入れる（af_sync_skill）。返すのは added、updated、same、kept のどれか。 */
export async function syncSkill(
  db: Q, s: { source: "repo" | "template"; scope: string; name: string; description: string; body: string; path: string; sha: string },
): Promise<string> {
  const bad = checkSkill(s);
  if (bad) throw new Error(bad);
  const r = await db.query<{ r: string }>("select af_sync_skill($1, $2, $3, $4, $5, $6, $7) as r",
    [s.source, s.scope, s.name, s.description, s.body, s.path, s.sha]);
  return r.rows[0]!.r;
}

/** ファイルから消えたものを retired にする。 */
export async function retireSyncedSkills(db: Q, source: "repo" | "template", scope: string, keep: string[]): Promise<number> {
  const r = await db.query<{ n: number }>("select af_retire_synced_skills($1, $2, $3::text[]) as n", [source, scope, keep]);
  return r.rows[0]!.n;
}

/** 人が承認する。同じ範囲で同じ名前の active なものは retired にする。 */
export async function approveSkill(c: Q, id: string, by: string): Promise<Skill> {
  const cur = (await c.query<Skill>("select * from skills where id = $1 for update", [id])).rows[0];
  if (!cur) throw new Error(`スキル ${id} がない`);
  if (cur.status === "retired") throw new Error("retired のスキルは承認できない");
  await c.query("update skills set status = 'retired' where scope = $1 and name = $2 and status = 'active' and id <> $3",
    [cur.scope, cur.name, id]);
  const r = await c.query<Skill>("update skills set status = 'active', approved_by = $2 where id = $1 returning *", [id, by]);
  return r.rows[0]!;
}

const RANK = (scope: string) => (scope.startsWith("repo:") ? 0 : scope.startsWith("stack:") ? 1 : 2);

/** タスクに渡す active なスキル。同じ名前は、repo、stack、global の順に近いものを使う。 */
export async function skillsFor(db: Q, repo: string, stack?: string): Promise<Skill[]> {
  const scopes = ["global", `repo:${repo}`, ...(stack ? [`stack:${stack}`] : [])];
  const r = await db.query<Skill>(
    "select * from skills where status = 'active' and scope = any($1::text[]) order by name", [scopes]);
  const byName = new Map<string, Skill>();
  for (const s of r.rows) {
    const had = byName.get(s.name);
    if (!had || RANK(s.scope) < RANK(had.scope)) byName.set(s.name, s);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}
