import { test } from "node:test";
import assert from "node:assert/strict";
import { checkProofSpec, forbiddenLean, judgeProof, okProofPath, parseAxioms, stripComments } from "../watcher/src/proof.js";
import { applyQaReport } from "../watcher/src/stages.js";
import { checkTests } from "../watcher/src/testwrite.js";
import { buildPrompt } from "../watcher/src/prompt.js";
import { LEAN_STANDARD_AXIOMS, proofSettings, validateConfig } from "../taskdb/src/config.js";

const SPEC = [
  "import Hello",
  "",
  "-- mul は可換",
  "theorem acceptance_2 : ∀ a b : Nat, Hello.mul a b = Hello.mul b a := Hello.mul_comm",
  "",
  "#print axioms acceptance_2",
].join("\n");

test("proof: 条件の種類として [proof] と proof: を読む", async () => {
  const { criterionKind } = await import("../taskdb/src/tasks.js");
  assert.equal(criterionKind("[proof] mul は可換"), "proof");
  assert.equal(criterionKind("Proof： mul は可換"), "proof");
  assert.equal(criterionKind("proofread する"), "checklist");
});

test("proof: 仕様のパスは .lean で、シェルに渡せる文字だけ", () => {
  assert.ok(okProofPath("tests/acceptance/Mul.lean"));
  assert.ok(okProofPath(".agentflow/acceptance/Mul.lean"));
  assert.ok(!okProofPath("tests/acceptance/mul.test.js"));
  assert.ok(!okProofPath("/abs/Mul.lean"));
  assert.ok(!okProofPath("tests/acceptance/../Mul.lean"));
  assert.ok(!okProofPath("tests/acceptance/a'; rm -rf x.lean"));
});

test("proof: 仕様には定理と #print axioms が要り、sorry と axiom は書けない", () => {
  assert.deepEqual(checkProofSpec(SPEC, 2), []);
  assert.equal(checkProofSpec(SPEC, 3).length, 2);
  assert.match(checkProofSpec(SPEC.replace(":= Hello.mul_comm", ":= by sorry"), 2).join(), /sorry/);
  assert.match(checkProofSpec(`axiom cheat : False\n${SPEC}`, 2).join(), /axiom/);
  // コメントの中の sorry は見ない
  assert.deepEqual(checkProofSpec(`/- sorry は使わない -/\n${SPEC}`, 2), []);
});

test("proof: コメントを取り除く（入れ子のブロックコメントも）", () => {
  assert.equal(stripComments("a /- x /- y -/ z -/ b -- c\nd"), "a  b \nd");
});

test("proof: #print axioms の出力を読む", () => {
  assert.deepEqual(parseAxioms("'acceptance_2' does not depend on any axioms", 2), []);
  assert.deepEqual(parseAxioms("'acceptance_2' depends on axioms: [propext, Quot.sound]", 2), ["propext", "Quot.sound"]);
  assert.deepEqual(parseAxioms("'Spec.acceptance_2' depends on axioms: [propext,\n Classical.choice,\n sorryAx]", 2),
    ["propext", "Classical.choice", "sorryAx"]);
  assert.equal(parseAxioms("'acceptance_20' does not depend on any axioms", 2), null);
  assert.equal(parseAxioms("", 2), null);
});

test("proof: 通すのは、コンパイルが通り axiom が許した中に収まるときだけ", () => {
  const ok = { exitCode: 0, timedOut: false, log: "'acceptance_1' depends on axioms: [propext]" };
  const judge = (r: typeof ok) => judgeProof(r, 1, "tests/acceptance/A.lean", LEAN_STANDARD_AXIOMS, 20);
  assert.equal(judge(ok), null);
  assert.match(judge({ ...ok, log: "'acceptance_1' depends on axioms: [propext, sorryAx]" })!, /sorry/);
  assert.match(judge({ ...ok, log: "'acceptance_1' depends on axioms: [Lean.ofReduceBool]" })!, /Lean.ofReduceBool/);
  assert.match(judge({ ...ok, exitCode: 1 })!, /コンパイルできない/);
  assert.match(judge({ ...ok, log: `tests/acceptance/A.lean:3:0: error: unknown identifier\n${ok.log}` })!, /コンパイルできない/);
  assert.match(judge({ ...ok, log: "" })!, /見つからない/);
  assert.match(judge({ ...ok, timedOut: true })!, /終わらなかった/);
});

test("proof: 差分の .lean に足した、確かめ方を崩せる書き方を見つける", () => {
  const diff = [
    "+++ b/Hello/Basic.lean",
    "+theorem mul_comm (a b : Nat) : mul a b = mul b a := Nat.mul_comm a b",
    "+axiom cheat : False",
    "+@[implemented_by fastMul] def mul2 := mul",
    "+elab \"trust_me\" : tactic => pure ()",
    "+  simp -- sorry はコメントなので見ない",
    "+  exact by native_decide",
    "+++ b/README.md",
    "+axiom はここでは関係ない",
  ].join("\n");
  const found = forbiddenLean(diff);
  assert.equal(found.length, 4);
  assert.ok(found.every((f) => f.startsWith("Hello/Basic.lean")));
  assert.match(found.join("\n"), /axiom を足している/);
  assert.match(found.join("\n"), /implemented_by/);
  assert.match(found.join("\n"), /elab/);
  assert.match(found.join("\n"), /native_decide/);
});

test("proof: テストを書く役の結果で、[proof] の仕様は .lean でなければならない", () => {
  const t = (idx: number, path: string) => ({ idx, path, checks: "", failed_on_main: true, output: "", rule: "CLAUDE.md" });
  const r = checkTests([t(0, "tests/acceptance/a.test.js"), t(1, "tests/acceptance/b.test.js")], [0, 1],
    ["tests/acceptance/a.test.js", "tests/acceptance/b.test.js"], [1]);
  assert.deepEqual(r.ok.map((x) => x.idx), [0]);
  assert.match(r.problems.join(), /\.lean/);
});

test("proof: QA の報告は proof の条件の合否を変えない（watcher が先に付けている）", () => {
  const rows = [{ idx: 0, kind: "checklist", passed: null }, { idx: 1, kind: "proof", passed: true }];
  const r = applyQaReport(rows, { status: "done", summary: "", passed: [0], failed: [{ idx: 1, reason: "見ていない" }] });
  assert.deepEqual(r.updates, [{ idx: 0, passed: true }]);
  assert.equal(r.criteria[1]!.passed, true);
});

test("proof: [proof] の条件があるときだけ、役ごとの決まりをプロンプトに足す", () => {
  const base = {
    task: { id: "t_1", title: "mul", repo: "hello", attempts: 1 }, memories: [], branch: "agent/t_1/try-1",
    criteria: [{ idx: 0, kind: "proof", body: "[proof] mul は可換", origin: "written", approval: "not_needed" }],
  };
  assert.match(buildPrompt({ ...base, role: "builder" }), /sorryAx/);
  assert.match(buildPrompt({ ...base, role: "qa" }), /確かめ直さず/);
  assert.doesNotMatch(buildPrompt({ ...base, role: "builder", criteria: [{ ...base.criteria[0]!, kind: "checklist" }] }), /\[proof\] の条件:/);
});

test("proof: 設定の既定値と、確かめ", () => {
  const cfg = { proof: undefined, execution: { local: { docker: {} } } } as never;
  assert.deepEqual(proofSettings(cfg).allowedAxioms, ["propext", "Classical.choice", "Quot.sound"]);
  assert.equal(proofSettings(cfg).build, "lake build");
  assert.throws(() => validateConfig({ repositories: [], merge: { by: "human" }, proof: { allowed_axioms: ["sorryAx"] } }), /sorryAx/);
});
