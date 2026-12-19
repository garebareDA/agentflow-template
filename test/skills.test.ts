import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSkill, parseSkillMarkdown, skillMarkdown, type Skill } from "../taskdb/src/skills.js";
import { attachSkills, skillFileName } from "../watcher/src/skills.js";
import { writeJobFiles, type Job } from "../watcher/src/runner.js";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const skill = (over: Partial<Skill> = {}): Skill => ({
  id: "sk_1", name: "lean-proof", description: "Lean の証明を書くとき。\n手順をまとめる", body: "1. lake build\n", scope: "stack:lean",
  status: "active", source: "manual", source_path: null, created_by: "me", approved_by: "me", ...over,
});

test("スキル: SKILL.md の frontmatter を読み、書き戻す", () => {
  const md = skillMarkdown(skill());
  assert.match(md, /^---\nname: lean-proof\ndescription: "Lean の証明を書くとき。 手順をまとめる"\n---\n\n1\. lake build\n$/);
  assert.deepEqual(parseSkillMarkdown(md), { name: "lean-proof", description: "Lean の証明を書くとき。 手順をまとめる", body: "1. lake build" });
  assert.deepEqual(parseSkillMarkdown("---\nname: a\ndescription: 'b'\n---\nc"), { name: "a", description: "b", body: "c" });
  assert.deepEqual(parseSkillMarkdown("本文だけ"), { body: "本文だけ" });
  assert.equal(parseSkillMarkdown("---\nname: a\ndescription: b\ndisable-model-invocation: true\n---\nc").humanOnly, true);
});

test("スキル: 名前と範囲を確かめる", () => {
  assert.equal(checkSkill(skill()), null);
  assert.match(checkSkill(skill({ name: "../x" }))!, /名前/);
  assert.match(checkSkill(skill({ scope: "task:t_1" }))!, /範囲/);
  assert.match(checkSkill(skill({ body: " " }))!, /本文/);
});

test("スキル: 実行に足すと /out に置くファイルとプロンプトの一覧が増える", () => {
  const job = { prompt: "本文", files: { "memories.md": "m" } } as unknown as Job;
  assert.equal(attachSkills(job, []), job);
  const j = attachSkills(job, [skill(), skill({ id: "sk_2", name: "review", scope: "global", description: "レビュー" })]);
  assert.deepEqual(Object.keys(j.files!).sort(), ["memories.md", "skill--lean-proof.md", "skill--review.md"]);
  assert.match(j.prompt, /人が承認したスキル[\s\S]*- lean-proof（stack:lean）[\s\S]*- review（global）: レビュー/);
  // /out に置ける名前になっている
  const dir = mkdtempSync(join(tmpdir(), "af-sk-"));
  writeJobFiles(dir, j.files);
  assert.match(readFileSync(join(dir, skillFileName("lean-proof")), "utf8"), /name: lean-proof/);
});
