// 人が承認したスキル（DB の skills）を、エージェントの実行に渡す。
//   - タスクの範囲（global、repo:<名前>、stack:<名前>）に合う active なものを /out/skill--<名前>.md に置く
//     （人が足したもの、承認した提案、main の .claude/skills/ から自動で入れたもの。skill-sync.ts）
//   - run-agent.sh がコンテナの ~/.claude/skills/<名前>/SKILL.md に写し、Claude Code のスキルとして読まれる
//   - プロンプトには一覧を足す。合うものは必ず使う（.claude/agent-rules.md「リポジトリのルールとスキル」）
import type pg from "pg";
import type { AgentflowConfig } from "../../taskdb/src/config.js";
import { skillMarkdown, skillsFor, type Skill } from "../../taskdb/src/skills.js";
import type { Job } from "./runner.js";

export const skillFileName = (name: string) => `skill--${name}.md`;

/** プロンプトに足す一覧。説明は人が承認した文。 */
export function skillsSection(skills: Array<Pick<Skill, "name" | "description" | "scope">>): string {
  return [
    "",
    "人が承認したスキル（~/.claude/skills に置いた。タスクに合うものは必ず使う）:",
    ...skills.map((s) => `- ${s.name}（${s.scope}）: ${s.description.replace(/\s+/g, " ").slice(0, 300)}`),
  ].join("\n");
}

/** 実行にスキルを足す。スキルがなければそのまま返す。 */
export function attachSkills(job: Job, skills: Skill[]): Job {
  if (!skills.length) return job;
  const files = { ...(job.files ?? {}) };
  for (const s of skills) files[skillFileName(s.name)] = skillMarkdown(s);
  return { ...job, files, prompt: `${job.prompt}\n${skillsSection(skills)}` };
}

export async function withSkills(d: { db: pg.Pool; cfg: AgentflowConfig }, task: { repo: string }, job: Job): Promise<Job> {
  const stack = d.cfg.repositories.find((r) => r.name === task.repo)?.stack;
  // そのリポジトリの .claude/skills/ から入れたものは、worktree にあって Claude Code が読むので、重ねて置かない
  const skills = (await skillsFor(d.db, task.repo, stack)).filter((s) => !(s.source === "repo" && s.scope === `repo:${task.repo}`));
  return attachSkills(job, skills);
}
