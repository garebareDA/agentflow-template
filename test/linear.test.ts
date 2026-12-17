// Linear のクライアントと設定の試験（DB は使わない）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { validateConfig } from "../taskdb/src/config.js";
import { Linear } from "../watcher/src/linear.js";
import { linearTriggers, stageOf } from "../watcher/src/linear-sync.js";

type Call = { url: string; headers: Record<string, string>; body: { query: string; variables: Record<string, unknown> } };

function fakeFetch(replies: unknown[], calls: Call[]): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    const r = replies.shift();
    return new Response(JSON.stringify(r), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

const node = (identifier: string, updatedAt: string) => ({
  id: `id-${identifier}`, identifier, title: identifier, description: null, url: "", updatedAt,
  state: { name: "Todo", type: "unstarted" }, creator: null, assignee: null, labels: { nodes: [] },
});

test("Linear: 鍵は Bearer を付けずに渡し、ページをたどって古い順に返す", async () => {
  const calls: Call[] = [];
  const l = new Linear("lin_api_x", fakeFetch([
    { data: { issues: { nodes: [node("ENG-2", "2026-12-17T02:00:00Z")], pageInfo: { hasNextPage: true, endCursor: "c1" } } } },
    { data: { issues: { nodes: [node("ENG-1", "2026-12-17T01:00:00Z")], pageInfo: { hasNextPage: false, endCursor: null } } } },
  ], calls));
  const { issues, complete } = await l.listIssuesSince("ENG", "2026-12-17T00:00:00Z");
  assert.deepEqual(issues.map((i) => i.identifier), ["ENG-1", "ENG-2"]);
  assert.equal(complete, true);
  assert.equal(calls[0]!.url, "https://api.linear.app/graphql");
  assert.equal(calls[0]!.headers.authorization, "lin_api_x");
  assert.equal(calls[0]!.body.variables.team, "ENG");
  assert.equal(calls[1]!.body.variables.after, "c1");
});

test("Linear: 読み切れなければ complete が false、エラーは投げる", async () => {
  const many = { data: { issues: { nodes: [], pageInfo: { hasNextPage: true, endCursor: "c" } } } };
  const l = new Linear("k", fakeFetch([many, many], []));
  assert.equal((await l.listIssuesSince("ENG", "x", 2)).complete, false);
  const bad = new Linear("k", fakeFetch([{ errors: [{ message: "Authentication required" }] }], []));
  await assert.rejects(bad.listIssuesSince("ENG", "x"), /Authentication required/);
});

test("Linear: チームの状態は一度だけ読む", async () => {
  const calls: Call[] = [];
  const l = new Linear("k", fakeFetch([{ data: { workflowStates: { nodes: [{ id: "s1", name: "Doing", type: "started" }] } } }], calls));
  assert.equal((await l.teamStates("ENG"))[0]!.name, "Doing");
  assert.equal((await l.teamStates("ENG"))[0]!.id, "s1");
  assert.equal(calls.length, 1);
});

const base = () => {
  const c = parse(readFileSync("agentflow.yml", "utf8"));
  c.repositories = [{ name: "hello", stack: "web" }];
  return c;
};
const trigger = (x: Record<string, unknown> = {}) => ({ type: "linear_issue", team: "ENG", repo: "hello", assignee: "me@example.com", ...x });

test("設定: linear_issue はチーム、リポジトリ、自分のメールアドレスが要る", () => {
  const ok = base();
  ok.triggers.push(trigger({ pick: { states: ["Todo"], labels: ["agent"] }, write_back: { in_progress: "Doing", done: "Done" } }));
  assert.doesNotThrow(() => validateConfig(ok));
  for (const [x, re] of [
    [{ team: "eng-x" }, /team/],
    [{ repo: "nope" }, /repo/],
    [{ assignee: "me" }, /assignee/],
    [{ pick: { creators: ["someone"] } }, /creators/],
    [{ pick: { states: "Todo" } }, /pick.states/],
    [{ write_back: { started: "Doing" } }, /write_back/],
  ] as const) {
    const c = base();
    c.triggers.push(trigger(x));
    assert.throws(() => validateConfig(c), re);
  }
});

test("設定: チームごとの決まりを読む", () => {
  const c = base();
  c.triggers.push(trigger({ assignee: "Me@Example.com", write_back: { in_review: "Review" } }));
  c.triggers.push(trigger({ team: "GAME", pick: { states: ["Ready"] } }));
  const [a, b] = linearTriggers(validateConfig(c));
  assert.equal(a!.assignee, "me@example.com");
  assert.deepEqual(a!.states, []);
  assert.deepEqual(a!.writeBack, { in_review: "Review" });
  assert.equal(b!.team, "GAME");
  assert.deepEqual(b!.states, ["Ready"]);
});

test("タスクの状態をチケットの段階にする", () => {
  assert.equal(stageOf("ready"), null);
  assert.equal(stageOf("in_progress"), "in_progress");
  assert.equal(stageOf("qa"), "in_progress");
  assert.equal(stageOf("approved"), "in_review");
  assert.equal(stageOf("merged"), "done");
  assert.equal(stageOf("needs_human"), null);
});
