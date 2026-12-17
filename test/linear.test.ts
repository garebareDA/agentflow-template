// Linear の MCP 経由の読み書きと設定の試験（DB も Claude Code も使わない）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { validateConfig } from "../taskdb/src/config.js";
import { LinearMcp, extractJson, mcpSettings, parseIssues, type Exec } from "../watcher/src/linear.js";
import { linearTriggers, stageOf } from "../watcher/src/linear-sync.js";

const base = () => {
  const c = parse(readFileSync("agentflow.yml", "utf8"));
  c.repositories = [{ name: "hello", stack: "web" }];
  return c;
};
const trigger = (x: Record<string, unknown> = {}) => ({ type: "linear_issue", team: "ENG", repo: "hello", ...x });

/** claude -p の出力のふりをする。 */
const out = (result: unknown) => JSON.stringify({ type: "result", is_error: false, result: typeof result === "string" ? result : JSON.stringify(result) });

const issue = (identifier: string, updatedAt: string, x: Record<string, unknown> = {}) => ({
  identifier, title: identifier, description: "- [ ] 動く", url: "https://linear.app/x", updatedAt,
  state: { name: "Todo", type: "unstarted" }, assignedToMe: true, creatorEmail: "Boss@Example.com", labels: ["agent"], ...x,
});

test("Linear: 読むときは読み取り専用の MCP だけを、テンプレートの外で使わせる", async () => {
  const calls: Array<{ cmd: string; args: string[]; cwd: string }> = [];
  const exec: Exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts.cwd });
    return out(`読みました。\n${JSON.stringify({ complete: true, issues: [issue("ENG-2", "2026-12-17T02:00:00Z"), issue("ENG-1", "2026-12-17T01:00:00Z")] })}`);
  };
  const l = new LinearMcp(mcpSettings(validateConfig(base())), exec);
  const { issues, complete } = await l.read("ENG", "2026-12-17T00:00:00Z", ["ENG-9", "bad; rm -rf"]);
  assert.equal(complete, true);
  assert.deepEqual(issues.map((i) => i.identifier), ["ENG-1", "ENG-2"]);   // 古い順
  assert.equal(issues[0]!.creatorEmail, "boss@example.com");
  const { cmd, args, cwd } = calls[0]!;
  assert.equal(cmd, "claude");
  assert.ok(!cwd.startsWith(process.cwd()));
  assert.deepEqual(args.slice(args.indexOf("--allowedTools") + 1), ["mcp__linear-readonly"]);
  assert.equal(args[args.indexOf("--tools") + 1], "");                      // 組み込みの道具はなし
  assert.equal(args[args.indexOf("--permission-mode") + 1], "dontAsk");
  const prompt = args[args.indexOf("-p") + 1]!;
  assert.match(prompt, /ENG-9/);
  assert.doesNotMatch(prompt, /rm -rf/);                                   // 形の違う識別子は渡さない
});

test("Linear: 書くときは決めた道具だけを使わせ、答えた識別子だけを受け取る", async () => {
  let args: string[] = [];
  const exec: Exec = async (_c, a) => {
    args = a;
    return out({ results: [{ identifier: "ENG-1", ok: true }, { identifier: "ENG-2", ok: false }, { identifier: "OTHER-1", ok: true }] });
  };
  const l = new LinearMcp(mcpSettings(validateConfig(base())), exec);
  const r = await l.write("ENG", [
    { identifier: "ENG-1", kind: "move", state: "In Progress" },
    { identifier: "ENG-2", kind: "comment", body: "条件がありません" },
  ]);
  assert.deepEqual(r, [{ identifier: "ENG-1", ok: true }, { identifier: "ENG-2", ok: false }]);
  assert.deepEqual(args.slice(args.indexOf("--allowedTools") + 1), ["mcp__linear__list_issue_statuses", "mcp__linear__update_issue", "mcp__linear__create_comment"]);
  assert.match(args[args.indexOf("-p") + 1]!, /ENG-1 の状態を、チーム ENG の「In Progress」/);
});

test("Linear: Claude Code の答えを確かめる", () => {
  assert.throws(() => extractJson(JSON.stringify({ is_error: true, result: "auth" })), /エラー/);
  assert.throws(() => extractJson(out("JSON はありません")), /JSON がない/);
  assert.throws(() => parseIssues({ complete: true }), /issues/);
  const { issues, complete } = parseIssues({ issues: [
    issue("ENG-1", "2026-12-17T01:00:00Z"),
    issue("eng-2", "2026-12-17T01:00:00Z"),                                // 大文字にそろえる
    issue("ENG-3", "きのう"),                                              // 時刻でない
    issue("ENG 4", "2026-12-17T01:00:00Z"),                                // 識別子でない
    issue("ENG-5", "2026-12-17T01:00:00Z", { state: { name: "x", type: "done" } }),  // 知らない種類
    issue("ENG-6", "2026-12-17T01:00:00Z", { assignedToMe: "yes", creatorEmail: "nobody", labels: ["a", 1] }),
    null,
  ] });
  assert.equal(complete, false);
  assert.deepEqual(issues.map((i) => i.identifier), ["ENG-1", "ENG-2", "ENG-6"]);
  assert.equal(issues[2]!.assignedToMe, false);
  assert.equal(issues[2]!.creatorEmail, null);
  assert.deepEqual(issues[2]!.labels, ["a"]);
});

test("設定: linear_issue はチームとリポジトリが要り、assignee は書かない", () => {
  const ok = base();
  ok.triggers.push(trigger({ pick: { states: ["Todo"], labels: ["agent"] }, write_back: { in_progress: "Doing", done: "Done" }, poll_minutes: 5 }));
  ok.linear = { read_server: "lin-ro", write_server: "lin", write_tools: ["update_issue"], timeout_seconds: 120 };
  assert.doesNotThrow(() => validateConfig(ok));
  for (const [x, re] of [
    [{ team: "eng-x" }, /team/],
    [{ repo: "nope" }, /repo/],
    [{ assignee: "me@example.com" }, /assignee/],
    [{ poll_minutes: -1 }, /poll_minutes/],
    [{ pick: { creators: ["someone"] } }, /creators/],
    [{ pick: { states: "Todo" } }, /pick.states/],
    [{ write_back: { started: "Doing" } }, /write_back/],
  ] as const) {
    const c = base();
    c.triggers.push(trigger(x));
    assert.throws(() => validateConfig(c), re);
  }
  for (const [l, re] of [
    [{ read_server: "a b" }, /read_server/],
    [{ read_server: "same", write_server: "same" }, /別の MCP/],
    [{ write_tools: ["ok", "no thanks"] }, /write_tools/],
    [{ timeout_seconds: 0 }, /timeout_seconds/],
  ] as const) {
    const c = base();
    c.linear = l;
    assert.throws(() => validateConfig(c), re);
  }
});

test("設定: チームごとの決まりを読む", () => {
  const c = base();
  c.triggers.push(trigger({ pick: { creators: ["Boss@Example.com"] }, write_back: { in_review: "Review" } }));
  c.triggers.push(trigger({ team: "GAME", pick: { states: ["Ready"] }, poll_minutes: 0 }));
  const [a, b] = linearTriggers(validateConfig(c));
  assert.deepEqual(a!.creators, ["boss@example.com"]);
  assert.deepEqual(a!.states, []);
  assert.deepEqual(a!.writeBack, { in_review: "Review" });
  assert.equal(a!.pollMinutes, 10);
  assert.equal(b!.team, "GAME");
  assert.deepEqual(b!.states, ["Ready"]);
  assert.equal(b!.pollMinutes, 0);
});

test("タスクの状態をチケットの段階にする", () => {
  assert.equal(stageOf("ready"), null);
  assert.equal(stageOf("in_progress"), "in_progress");
  assert.equal(stageOf("qa"), "in_progress");
  assert.equal(stageOf("approved"), "in_review");
  assert.equal(stageOf("merged"), "done");
  assert.equal(stageOf("needs_human"), null);
});

test("Linear: コメントを読むチケットを頼み、コメントの形を確かめる", async () => {
  let prompt = "";
  const exec: Exec = async (_cmd, args) => {
    prompt = args[args.indexOf("-p") + 1]!;
    return out({ complete: true, issues: [issue("ENG-1", "2026-12-17T01:00:00Z", { comments: [
      { id: "c2", body: "@agent 名前を直して", createdAt: "2026-12-17T03:00:00Z", byMe: true, authorEmail: "Me@Example.com" },
      { id: "c1", body: "先に書いた", createdAt: "2026-12-17T02:00:00Z", byMe: false, authorEmail: "x" },
      { id: "bad id", body: "形が違う", createdAt: "2026-12-17T02:00:00Z" },
      { id: "c3", body: "  ", createdAt: "2026-12-17T02:00:00Z" },
    ] })] });
  };
  const { issues } = await new LinearMcp(mcpSettings(validateConfig(base())), exec).read("ENG", "2026-12-17T00:00:00Z", [], ["ENG-1", "nope"]);
  assert.match(prompt, /コメントもすべて読む.*ENG-1/);
  assert.doesNotMatch(prompt, /nope/);
  assert.deepEqual(issues[0]!.comments!.map((c) => c.id), ["c1", "c2"]);
  assert.equal(issues[0]!.comments![0]!.authorEmail, null);
  assert.equal(issues[0]!.comments![1]!.authorEmail, "me@example.com");
});

test("設定: Linear のコメントを指摘にする決まり（既定は自分の @agent）", () => {
  const c = base();
  c.triggers.push(trigger());
  c.triggers.push(trigger({ team: "GAME", review_comments: { from: ["me", "Lead@Example.com"], mention: "" } }));
  c.triggers.push(trigger({ team: "OPS", review_comments: false }));
  const [a, b, o] = linearTriggers(validateConfig(c));
  assert.deepEqual(a!.review, { from: ["me"], mention: "@agent" });
  assert.deepEqual(b!.review, { from: ["me", "lead@example.com"], mention: "" });
  assert.equal(o!.review, null);
  for (const [x, re] of [
    [{ review_comments: { from: ["someone"] } }, /review_comments.from/],
    [{ review_comments: "yes" }, /review_comments/],
  ] as const) {
    const bad = base();
    bad.triggers.push(trigger(x));
    assert.throws(() => validateConfig(bad), re);
  }
});
