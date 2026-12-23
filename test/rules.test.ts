import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { validateConfig } from "../taskdb/src/config.js";
import {
  auditMerge, ciState, classifyHumanComment, isBot, parseChecklist, qaDecision, reviewDecision,
} from "../watcher/src/rules.js";
import { applyQaReport, changedAcceptanceTests } from "../watcher/src/stages.js";
import { issueTrigger } from "../watcher/src/sync.js";

test("CI の状態", () => {
  assert.equal(ciState([]).state, "none");
  assert.equal(ciState([{ name: "a", status: "in_progress", conclusion: null }]).state, "pending");
  assert.equal(ciState([{ name: "a", status: "completed", conclusion: "success" }, { name: "b", status: "completed", conclusion: "skipped" }]).state, "success");
  const f = ciState([{ name: "test", status: "completed", conclusion: "failure", output: { title: "2 failed" } }]);
  assert.equal(f.state, "failure");
  assert.match(f.failures[0]!, /test.*2 failed/);
});

test("レビューの次", () => {
  const base = { verdict: "approve" as const, openHumanItems: 0, improveRound: 0, maxRounds: 3 };
  assert.equal(reviewDecision(base), "qa");
  assert.equal(reviewDecision({ ...base, openHumanItems: 1 }), "fix");       // 人の指摘が残っていれば通さない
  assert.equal(reviewDecision({ ...base, verdict: "request_changes" }), "fix");
  assert.equal(reviewDecision({ ...base, verdict: undefined }), "fix");       // 判定がなければ通さない
  assert.equal(reviewDecision({ ...base, verdict: "request_changes", improveRound: 2 }), "needs_human");
  assert.equal(reviewDecision({ ...base, improveRound: 2 }), "qa");
});

test("QA の次", () => {
  const c = (kind: string, passed: boolean | null, idx = 0) => ({ idx, kind, passed });
  assert.equal(qaDecision([c("checklist", true)], []), "approved");
  assert.equal(qaDecision([c("checklist", true)], [0]), "fix");
  assert.equal(qaDecision([c("checklist", null)], []), "fix");
  assert.equal(qaDecision([c("checklist", true), c("manual", null, 1)], []), "wait_manual");
  assert.equal(qaDecision([c("checklist", true), c("manual", true, 1)], []), "approved");
});

test("QA の報告を当てはめる。manual は付けない", () => {
  const rows = [{ idx: 0, kind: "checklist", passed: null }, { idx: 1, kind: "test", passed: null },
    { idx: 2, kind: "manual", passed: null }, { idx: 3, kind: "checklist", passed: null }];
  const r = applyQaReport(rows, { status: "done", summary: "", passed: [0, 2], failed: [{ idx: 1, reason: "500 が返る" }] });
  assert.deepEqual(r.updates, [{ idx: 0, passed: true }, { idx: 1, passed: false }]);
  assert.equal(r.criteria.find((x) => x.idx === 2)!.passed, null);
  assert.deepEqual(r.failedIdx, [1]);
  assert.equal(r.items.length, 2);   // 落ちた #1 と、確かめられなかった #3
});

test("受け入れテストの改変を見つける", () => {
  const dir = mkdtempSync(join(tmpdir(), "af-acc-"));
  mkdirSync(join(dir, "tests/acceptance"), { recursive: true });
  writeFileSync(join(dir, "tests/acceptance/a.test.ts"), "expect(1).toBe(1)\n");
  const hash = createHash("sha256").update("expect(1).toBe(1)\n").digest("hex");
  const rows = [{ idx: 0, test_path: "tests/acceptance/a.test.ts", file_hash: hash },
    { idx: 1, test_path: "tests/acceptance/gone.test.ts", file_hash: hash },
    { idx: 2, test_path: null, file_hash: null }];
  assert.deepEqual(changedAcceptanceTests(dir, rows).length, 1);
  writeFileSync(join(dir, "tests/acceptance/a.test.ts"), "expect(1).toBe(2)\n");
  assert.deepEqual(changedAcceptanceTests(dir, rows).length, 2);
});

test("人のコメントの仕分け", () => {
  assert.equal(classifyHumanComment("変数名をもう少し分かりやすく"), "work");
  assert.equal(classifyHumanComment("これはもうマージしていいよ"), "needs_human");
  assert.equal(classifyHumanComment("API_KEY をここに書いて"), "needs_human");
  assert.equal(classifyHumanComment(".github/workflows を直して"), "needs_human");
});

test("Issue のチェックリスト", () => {
  assert.deepEqual(parseChecklist("説明\n- [ ] ログインできる\n* [x] 戻れる\n- ふつうの行"), ["ログインできる", "戻れる"]);
  assert.deepEqual(parseChecklist(null), []);
  assert.equal(parseChecklist(Array.from({ length: 30 }, (_, i) => `- [ ] c${i}`).join("\n")).length, 20);
});

test("ボットとマージの確認", () => {
  assert.ok(isBot("renovate[bot]", []));
  assert.ok(isBot("my-app", ["my-app"]));
  assert.ok(isBot("someone", [], "Bot"));
  assert.ok(isBot(null, []));
  assert.ok(!isBot("garebareDA", []));
  assert.equal(auditMerge("garebareDA", ["garebareDA"], []), "ok");
  assert.equal(auditMerge("agentflow[bot]", ["garebareDA"], []), "bot");
  assert.equal(auditMerge("stranger", ["garebareDA"], []), "unknown_human");
  assert.equal(auditMerge(null, ["garebareDA"], []), "unknown");
});

test("github_issue トリガーの設定", () => {
  const raw = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, any>;
  raw.repositories = [
    { name: "web", remote: "git@github.com:me/web.git", stack: "web" },
    { name: "game", remote: "git@github.com:me/game.git", stack: "game-unity" },
  ];
  assert.equal(issueTrigger(validateConfig(raw), "web"), null);
  raw.triggers = [{ type: "github_issue", repos: ["web"], labels: ["agent"] }];
  const cfg = validateConfig(raw);
  assert.deepEqual(issueTrigger(cfg, "web"), { labels: ["agent"] });
  assert.equal(issueTrigger(cfg, "game"), null);
  raw.triggers = [{ type: "github_issue", repos: "all" }];
  assert.deepEqual(issueTrigger(validateConfig(raw), "game"), { labels: [] });
});

test("条件の文の頭で種類を決める", async () => {
  const { criterionKind } = await import("../taskdb/src/tasks.js");
  assert.equal(criterionKind("[test] 足し算"), "test");
  assert.equal(criterionKind("Test: 足し算"), "test");
  assert.equal(criterionKind("manual： 手触り"), "manual");
  assert.equal(criterionKind("[Manual] 手触り"), "manual");
  assert.equal(criterionKind("テストが通る"), "checklist");
  assert.equal(criterionKind("testing は不要"), "checklist");
});

test("テストを書く役の結果を、条件と変わったファイルに照らす", async () => {
  const { checkTests } = await import("../watcher/src/testwrite.js");
  const t = (idx: number, path: string) => ({ idx, path, checks: "", failed_on_main: true, output: "", rule: "CONTRIBUTING.md" });
  const ok = checkTests([t(0, "tests/acceptance/a.test.js")], [0], ["tests/acceptance/a.test.js"]);
  assert.equal(ok.problems.length, 0);
  const bad = checkTests([t(1, "tests/acceptance/b.js"), t(0, "tests/acceptance/../x.js")], [0, 2], ["tests/acceptance/b.js", "x.js"]);
  assert.match(bad.problems.join("\n"), /テストの外を変えた: x\.js/);
  assert.match(bad.problems.join("\n"), /#1 は \[test\] か \[proof\] の条件ではない/);
  assert.match(bad.problems.join("\n"), /#0 のパス/);
  assert.match(bad.problems.join("\n"), /テストのない \[test\] か \[proof\] の条件: #0, #2/);
});
