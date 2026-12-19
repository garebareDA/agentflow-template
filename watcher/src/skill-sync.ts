// 人がマージしたスキルのファイルを、DB の skills に自動で入れる（013）。watcher の周回ごとに動く。
//   - template: テンプレートの HEAD の .claude/skills/<名前>/SKILL.md → 範囲 global
//   - repo:     各リポジトリの既定のブランチの .claude/skills/<名前>/SKILL.md → 範囲 repo:<名前>
// 中身が同じならなにもしない。変わったら入れ直し、消えたら retired にする。
// frontmatter に disable-model-invocation: true があるもの（人が /名前 で呼ぶだけのもの）は入れない。
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isLocalRepo, type RepoConfig } from "../../taskdb/src/config.js";
import { parseSkillMarkdown, retireSyncedSkills, syncSkill } from "../../taskdb/src/skills.js";
import { repoDir, type Deps } from "./build.js";
import { git } from "./git.js";

const SKILL_FILE = /^\.claude\/skills\/([a-z0-9][a-z0-9-]{0,63})\/SKILL\.md$/;

export interface SkillFile { name: string; path: string; text: string }

/** git のある場所の、ある版の .claude/skills/<名前>/SKILL.md を読む。 */
export async function skillFilesAt(dir: string, ref: string): Promise<SkillFile[]> {
  const list = await git(dir, ["ls-tree", "-r", "--name-only", ref, "--", ".claude/skills"]);
  const out: SkillFile[] = [];
  for (const path of list.split("\n").filter(Boolean)) {
    const m = SKILL_FILE.exec(path);
    if (!m) continue;
    out.push({ name: m[1]!, path, text: await git(dir, ["show", `${ref}:${path}`]) });
  }
  return out;
}

/** リポジトリの既定のブランチ。GitHub のものは取ってきた origin のものを使う。 */
async function defaultRef(dir: string, repo: RepoConfig): Promise<string | null> {
  const branch = repo.default_branch ?? "main";
  const refs = isLocalRepo(repo) ? [`refs/heads/${branch}`] : [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`];
  for (const r of refs) {
    if (await git(dir, ["rev-parse", "--verify", "--quiet", r]).then(() => true, () => false)) return r;
  }
  return null;
}

async function syncOne(d: Pick<Deps, "db" | "log">, source: "repo" | "template", scope: string, files: SkillFile[]) {
  const kept: string[] = [];
  const changed: string[] = [];
  for (const f of files) {
    const p = parseSkillMarkdown(f.text);
    if (p.humanOnly) continue;
    if (!p.description) { d.log(`スキル ${f.path}（${scope}）に description がないので入れない`); continue; }
    try {
      const sha = createHash("sha256").update(f.text).digest("hex");
      const r = await syncSkill(d.db, { source, scope, name: f.name, description: p.description, body: p.body, path: f.path, sha });
      kept.push(f.name);
      if (r === "added" || r === "updated") changed.push(`${f.name}（${r === "added" ? "足した" : "入れ直した"}）`);
    } catch (e) {
      d.log(`スキル ${f.path}（${scope}）を入れられない: ${e instanceof Error ? e.message : e}`);
      kept.push(f.name);   // 前に入れたものは残す
    }
  }
  const retired = await retireSyncedSkills(d.db, source, scope, kept);
  if (changed.length || retired) d.log(`スキルの同期（${scope}）: ${[...changed, retired ? `${retired} 件を retired` : ""].filter(Boolean).join("、")}`);
}

export async function syncSkillFiles(d: Pick<Deps, "db" | "cfg" | "root" | "log">): Promise<void> {
  // 読めなかった場所は、消えたと見なさない（retired にしない）
  const template = await skillFilesAt(d.root, "HEAD").catch(() => null);
  if (template) await syncOne(d, "template", "global", template);
  for (const repo of d.cfg.repositories) {
    const dir = repoDir(d.root, repo);
    if (!existsSync(dir)) continue;
    const ref = await defaultRef(dir, repo);
    if (!ref) continue;
    const files = await skillFilesAt(dir, ref).catch(() => null);
    if (files) await syncOne(d, "repo", `repo:${repo.name}`, files);
  }
}
