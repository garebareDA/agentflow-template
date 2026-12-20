import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectOutside, outsideFiles, storePath, sweepAcceptance } from "../watcher/src/acceptance.js";
import { checkTests } from "../watcher/src/testwrite.js";

const t = (idx: number, path: string, rule?: string) => ({ idx, path, checks: "", failed_on_main: true, output: "", rule });

test("置き場所: 決まりがなければ .agentflow/acceptance/ に置き、コミットはなくてよい", () => {
  const r = checkTests([t(0, ".agentflow/acceptance/add.test.js")], [0], [], [], { outside: [".agentflow/acceptance/add.test.js"] });
  assert.deepEqual(r.problems, []);
  const missing = checkTests([t(0, ".agentflow/acceptance/add.test.js")], [0], [], [], { outside: [] });
  assert.match(missing.problems.join(), /置かれていない/);
});

test("置き場所: リポジトリの中に書くなら根拠のルールが要り、守るパスには書けない", () => {
  const none = checkTests([t(0, "test/add.test.js")], [0], ["test/add.test.js"]);
  assert.match(none.problems.join(), /rule/);
  const ok = checkTests([t(0, "test/acceptance/add.test.js", "CONTRIBUTING.md")], [0],
    ["test/acceptance/add.test.js", "test/acceptance/helper.js"]);
  assert.deepEqual(ok.problems, []);   // 同じフォルダの補助のファイルはよい
  const guarded = checkTests([t(0, "AGENTS.md", "CLAUDE.md")], [0], ["AGENTS.md"], [], { protectedPaths: ["AGENTS.md", "tests/acceptance/"] });
  assert.match(guarded.problems.join(), /守るパス/);
  const stray = checkTests([t(0, "test/a.test.js", "CLAUDE.md")], [0], ["test/a.test.js", "src/app.js"]);
  assert.match(stray.problems.join(), /テストの外を変えた: src\/app\.js/);
});

test("置き場所: worktree から .acceptance/<タスク>/ に移し、パスは外へ出られない", () => {
  const root = mkdtempSync(join(tmpdir(), "af-acc-"));
  const wt = join(root, "wt");
  mkdirSync(join(wt, ".agentflow", "acceptance", "lean"), { recursive: true });
  writeFileSync(join(wt, ".agentflow", "acceptance", "a.test.js"), "a");
  writeFileSync(join(wt, ".agentflow", "acceptance", "lean", "Mul.lean"), "m");
  assert.deepEqual(outsideFiles(wt), [".agentflow/acceptance/a.test.js", ".agentflow/acceptance/lean/Mul.lean"]);
  collectOutside(root, "t_1", wt);
  assert.equal(readFileSync(storePath(root, "t_1", ".agentflow/acceptance/lean/Mul.lean"), "utf8"), "m");
  assert.throws(() => storePath(root, "t_1", ".agentflow/acceptance/../../x"), /外を指している/);
  assert.throws(() => storePath(root, "t_1", "tests/a.js"), /外に置くテストではない/);
});

test("置き場所: released、DB にないタスク、手元だけのリポジトリの merged のものを消す", async () => {
  const root = mkdtempSync(join(tmpdir(), "af-acc-"));
  const tasks: Record<string, { status: string; repo: string }> = {
    t_rel: { status: "released", repo: "web" },
    t_merged_gh: { status: "merged", repo: "web" },        // GitHub のものは released まで残す
    t_merged_local: { status: "merged", repo: "hello" },   // 手元だけのものはリリースがないので merged で消す
    t_approved_local: { status: "approved", repo: "hello" },
  };
  for (const id of [...Object.keys(tasks), "t_gone"]) {
    mkdirSync(join(root, ".acceptance", id), { recursive: true });
    writeFileSync(join(root, ".acceptance", id, "a.test.js"), "a");
  }
  const db = { query: async (_q: string, [id]: string[]) => ({ rows: tasks[id!] ? [tasks[id!]] : [] }) };
  const cfg = { repositories: [{ name: "web", stack: "web", remote: "git@github.com:me/web.git" }, { name: "hello", stack: "web" }] };
  const done = await sweepAcceptance({ db: db as never, root, log: () => {}, cfg: cfg as never });
  assert.deepEqual(done.sort(), ["t_gone", "t_merged_local", "t_rel"]);
  assert.ok(existsSync(join(root, ".acceptance", "t_merged_gh")));
  assert.ok(existsSync(join(root, ".acceptance", "t_approved_local")));
  assert.ok(!existsSync(join(root, ".acceptance", "t_merged_local")));
});
