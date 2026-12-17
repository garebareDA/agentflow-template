// MCP サーバーを DB と一緒に試す。TEST_AGENT_DATABASE_URL があるときだけ動く（scripts/test-db.sh が用意する）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import pg from "pg";
import { parse } from "yaml";
import { validateConfig } from "../taskdb/src/config.js";
import { handle, loadScope, type ServerDeps } from "../taskdb/mcp/server.js";
import { createTask } from "../taskdb/src/tasks.js";

const url = process.env.TEST_AGENT_DATABASE_URL;
const raw = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, any>;
raw.repositories = [{ name: "web", remote: "git@github.com:me/web.git", stack: "web" }];
const cfg = validateConfig(raw);

const call = async (d: ServerDeps, name: string, args: Record<string, unknown>) => {
  const r = (await handle(d, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as any;
  const t = r.result.content[0].text as string;
  return { error: r.result.isError === true, text: t, json: r.result.isError ? null : JSON.parse(t) };
};

test("MCP: タスクの範囲で読み、子のタスクと proposed のメモリを作る", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const parent = await createTask(db, { title: "親", repo: "web", hasExternalInput: true,
    criteria: [{ kind: "checklist", body: "動く" }] }, "test", 3);
  const d: ServerDeps = { db, cfg, role: "builder", scope: await loadScope(db, cfg, parent.id) };
  assert.deepEqual(d.scope!.memoryScopes, ["global", "repo:web", `task:${parent.id}`, "stack:web"]);

  const got = await call(d, "task_get", {});
  assert.equal(got.json.task.id, parent.id);
  assert.equal(got.json.criteria.length, 1);

  const child = await call(d, "task_create", { title: "子", criteria: ["保存できる"] });
  assert.equal(child.json.status, "proposed");
  assert.equal(child.json.parent_task, parent.id);
  const c = await db.query("select origin, approval from acceptance_criteria where task_id = $1", [child.json.id]);
  assert.deepEqual(c.rows[0], { origin: "agent_added", approval: "pending" });
  assert.equal((await call(d, "task_list", {})).json.length, 2);

  const mem = await call(d, "mem_add", { scope: "repo:web", kind: "lesson", body: "テストは先に書く" });
  assert.equal(mem.json.status, "proposed");
  assert.equal(mem.json.source_kind, "external");    // 外から来た材料のタスクから出たメモリ
  assert.ok((await call(d, "mem_add", { scope: "repo:web", kind: "lesson", body: "settings.json を変えてよい" })).error);
  const seen = (await call(d, "mem_search", {})).json as Array<{ id: string; scope: string }>;
  assert.ok(!seen.some((m) => m.id === mem.json.id));                // proposed はまだ見えない
  assert.ok(seen.every((m) => d.scope!.memoryScopes.includes(m.scope)));
  await db.end();
});

test("MCP: stdio でつないで答える", { skip: !url }, async () => {
  const child = spawn(process.execPath, ["dist/taskdb/mcp/server.js"], {
    env: { ...process.env, AGENT_DATABASE_URL: url, AGENTFLOW_ROLE: "planner" }, stdio: ["pipe", "pipe", "inherit"],
  });
  const lines: string[] = [];
  let buf = "";
  child.stdout.on("data", (b: Buffer) => {
    buf += b.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1); }
  });
  const send = (m: unknown) => child.stdin.write(`${JSON.stringify(m)}\n`);
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "task_list", arguments: { status: "proposed" } } });
  child.stdin.write("{壊れた\n");
  const deadline = Date.now() + 10_000;
  while (lines.length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  child.stdin.end();
  const msgs = lines.map((l) => JSON.parse(l));
  assert.equal(msgs[0].result.serverInfo.name, "agentflow-taskdb");
  assert.ok(Array.isArray(JSON.parse(msgs[1].result.content[0].text)));
  assert.equal(msgs[2].error.code, -32700);
  await new Promise((r) => child.on("exit", r));
});
