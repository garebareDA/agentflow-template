import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type pg from "pg";
import { parse } from "yaml";
import { validateConfig } from "../taskdb/src/config.js";
import { handle, TOOLS, type ServerDeps } from "../taskdb/mcp/server.js";
import type { Task } from "../taskdb/src/tasks.js";

const cfg = validateConfig(parse(readFileSync("agentflow.yml", "utf8")));
/** DB に触れたら失敗する。入力の確かめが DB の前で止まることを見る。 */
const noDb = { query: async () => { throw new Error("DB に触れた"); } } as unknown as pg.Pool;
const scoped: ServerDeps = {
  db: noDb, cfg, role: "builder",
  scope: { task: { id: "t_1", repo: "web" } as Task, memoryScopes: ["global", "repo:web", "task:t_1"] },
};

const call = (d: ServerDeps, name: string, args: Record<string, unknown>) =>
  handle(d, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
const text = (r: unknown) => ((r as any).result.content[0].text as string);

test("MCP: 初期化とツールの一覧", async () => {
  const init = await handle(scoped, { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal((init as any).result.protocolVersion, "2025-03-26");
  assert.deepEqual((init as any).result.capabilities, { tools: {} });
  assert.equal(await handle(scoped, { jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const list = await handle(scoped, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  const names = (list as any).result.tools.map((t: { name: string }) => t.name);
  assert.deepEqual(names, ["task_get", "task_list", "task_create", "mem_search", "mem_add"]);
  // 承認、遷移、マージのツールはない
  assert.ok(!TOOLS.some((t) => /approve|move|merge|claim/.test(t.name)));
  assert.equal((await handle(scoped, { jsonrpc: "2.0", id: 3, method: "nope" }) as any).error.code, -32601);
  assert.equal((await call(scoped, "nope", {}) as any).error.code, -32602);
});

test("MCP: 範囲の外と、形の違う入力は DB の前で断る", async () => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ["task_get", { id: "t_other" }, /t_1 だけ/],
    ["task_create", { title: "x", criteria: [] }, /1つ以上/],
    ["task_create", { title: "x", criteria: ["動く"], priority: 9 }, /priority/],
    ["mem_add", { scope: "global", kind: "lesson", body: "x" }, /人が足す/],
    ["mem_add", { scope: "repo:game", kind: "lesson", body: "x" }, /書ける範囲/],
    ["mem_add", { scope: "repo:web", kind: "rule", body: "x" }, /kind/],
    ["mem_add", { scope: "repo:web; drop", kind: "lesson", body: "x" }, /形が違う/],
    ["mem_search", { scopes: ["repo:game"] }, /scopes が要る/],
  ];
  for (const [name, args, re] of cases) {
    const r = await call(scoped, name, args);
    assert.equal((r as any).result.isError, true, name);
    assert.match(text(r), re, `${name} ${JSON.stringify(args)}`);
  }
});

test("MCP: 範囲を絞らないときは repo が要る", async () => {
  const open: ServerDeps = { db: noDb, cfg, role: "planner", scope: null };
  assert.match(text(await call(open, "task_create", { title: "x", criteria: ["動く"] })), /repo が要る/);
  assert.match(text(await call(open, "task_create", { title: "x", repo: "nowhere", criteria: ["動く"] })), /リポジトリ nowhere がない/);
  assert.match(text(await call(open, "task_get", {})), /id が要る/);
});
