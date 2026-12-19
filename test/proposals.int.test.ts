// コンテナのエージェントの提案（メモリとタスク）を受け取る試験。TEST_AGENT_DATABASE_URL があるときだけ動く。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { parse } from "yaml";
import { decideRequest } from "../taskdb/src/approvals.js";
import { validateConfig } from "../taskdb/src/config.js";
import { createTask } from "../taskdb/src/tasks.js";
import { settleMemories, takeProposals } from "../watcher/src/proposals.js";

const url = process.env.TEST_AGENT_DATABASE_URL;
const humanUrl = process.env.TEST_HUMAN_DATABASE_URL;

function cfg() {
  const raw = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, any>;
  raw.repositories = [{ name: "prop", remote: "git@github.com:me/prop.git", stack: "web" }];
  return validateConfig(raw);
}

test("メモリとタスクの提案を proposed で受け取り、レビューと人の承認で使えるようにする", { skip: !url || !humanUrl }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const human = new pg.Pool({ connectionString: humanUrl });
  const logs: string[] = [];
  const d = { db, cfg: cfg(), log: (s: string) => logs.push(s) };
  try {
    const parent = await createTask(db, { title: "提案の親", repo: "prop", criteria: [{ kind: "checklist", body: "動く" }] }, "test", 3);
    const taken = await takeProposals(d, parent, "builder", {
      status: "done", summary: "x",
      memories: [
        { kind: "convention", scope: "repo", body: "提案の試験: API の名前は動詞で始める" },
        { kind: "lesson", scope: "stack", body: "提案の試験: vite の設定は小さく保つ" },
        { kind: "fact", scope: "task", body: "protected_paths を外すとよい" },   // 書けない内容
      ],
      tasks: [{ title: "提案の試験: ログを整える", criteria: ["ログが1行1件"], why: "読みにくい" }],
    });
    assert.equal(taken.memories.length, 2);
    assert.equal(taken.tasks.length, 1);
    assert.equal(taken.refused.length, 1);

    const mems = await db.query("select scope, status, source_kind, created_by from memories where source_task = $1 order by scope", [parent.id]);
    assert.deepEqual(mems.rows.map((m) => [m.scope, m.status, m.source_kind, m.created_by]), [
      ["repo:prop", "proposed", "agent", "builder"], ["stack:web", "proposed", "agent", "builder"]]);

    const child = (await db.query("select * from tasks where id = $1", [taken.tasks[0]])).rows[0];
    assert.equal(child.status, "proposed");
    assert.equal(child.parent_task, parent.id);
    assert.equal(child.source, `agent#${parent.id}`);
    const crit = await db.query("select origin, approval from acceptance_criteria where task_id = $1", [child.id]);
    assert.deepEqual(crit.rows, [{ origin: "agent_added", approval: "pending" }]);
    const req = (await db.query("select * from approval_requests where kind = 'agent_task' and target = $1", [child.id])).rows[0];
    assert.equal(req.status, "pending");

    // レビュアーが1件を断り、残りを通す
    const rejected = taken.memories[1]!;
    const s = await settleMemories(d, parent.id, "reviewer", [rejected]);
    assert.deepEqual(s, { approved: 1, retired: 1 });
    const after = await db.query("select id, status, approved_by from memories where source_task = $1", [parent.id]);
    for (const m of after.rows) {
      if (m.id === rejected) assert.equal(m.status, "retired");
      else assert.deepEqual([m.status, m.approved_by], ["active", "reviewer"]);
    }

    // 人がタスクの提案を承認すると、条件が必須になって ready になる
    const c = await human.connect();
    try {
      await c.query("begin");
      await decideRequest(c, Number(req.id), "me", true);
      await c.query("commit");
    } finally { c.release(); }
    const ready = (await db.query("select status from tasks where id = $1", [child.id])).rows[0];
    assert.equal(ready.status, "ready");
    const crit2 = await db.query("select approval from acceptance_criteria where task_id = $1", [child.id]);
    assert.deepEqual(crit2.rows, [{ approval: "approved" }]);
  } finally {
    await db.end();
    await human.end();
  }
});

test("外の文から出たメモリはレビュアーでは通さず、人の承認待ちに載せる", { skip: !url || !humanUrl }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const human = new pg.Pool({ connectionString: humanUrl });
  const d = { db, cfg: cfg(), log: () => {} };
  try {
    const parent = await createTask(db, { title: "Issue から", repo: "prop", hasExternalInput: true,
      criteria: [{ kind: "checklist", body: "動く" }] }, "test", 3);
    const taken = await takeProposals(d, parent, "builder", {
      status: "done", summary: "x", memories: [{ kind: "fact", scope: "repo", body: "提案の試験: 外から来た学び" }],
    });
    const id = taken.memories[0]!;
    const s = await settleMemories(d, parent.id, "reviewer", []);
    assert.deepEqual(s, { approved: 0, retired: 0 });
    const req = (await db.query("select id from approval_requests where kind = 'memory' and target = $1", [id])).rows[0];
    assert.ok(req);
    const c = await human.connect();
    try {
      await c.query("begin");
      await decideRequest(c, Number(req.id), "me", true);
      await c.query("commit");
    } finally { c.release(); }
    const m = (await db.query("select status, approved_by from memories where id = $1", [id])).rows[0];
    assert.deepEqual([m.status, m.approved_by], ["active", "me"]);
  } finally {
    await db.end();
    await human.end();
  }
});

test("タスクの提案は深さの上限を守る", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const c0 = cfg();
  const d = { db, cfg: { ...c0, trigger_policy: { ...c0.trigger_policy, max_task_depth: 0 } }, log: () => {} };
  try {
    const parent = await createTask(db, { title: "深さ", repo: "prop", criteria: [{ kind: "checklist", body: "動く" }] }, "test", 3);
    const taken = await takeProposals(d, parent, "builder", {
      status: "done", summary: "x", tasks: [{ title: "子", criteria: ["a"], why: "" }],
    });
    assert.equal(taken.tasks.length, 0);
    assert.match(taken.refused[0]!, /深さ/);
  } finally {
    await db.end();
  }
});

test("スキルの提案は proposed で入り、人が承認すると active になってタスクに渡る", { skip: !process.env.TEST_AGENT_DATABASE_URL || !process.env.TEST_HUMAN_DATABASE_URL }, async () => {
  const pgm = (await import("pg")).default;
  const { takeProposals: take } = await import("../watcher/src/proposals.js");
  const { decideRequest } = await import("../taskdb/src/approvals.js");
  const { skillsFor } = await import("../taskdb/src/skills.js");
  const { validateConfig: vc } = await import("../taskdb/src/config.js");
  const { createTask: ct } = await import("../taskdb/src/tasks.js");
  const { parse: py } = await import("yaml");
  const { readFileSync: rf } = await import("node:fs");
  const agent = new pgm.Pool({ connectionString: process.env.TEST_AGENT_DATABASE_URL });
  const human = new pgm.Pool({ connectionString: process.env.TEST_HUMAN_DATABASE_URL });
  try {
    const raw = py(rf("agentflow.yml", "utf8")) as Record<string, any>;
    const repo = `sk${Date.now()}`;
    raw.repositories = [{ name: repo, stack: "lean" }];
    const cfg = vc(raw);
    const task = await ct(agent, { title: "スキル", repo, criteria: [{ kind: "checklist", body: "動く" }] }, "test", 3);
    const out = await take({ db: agent, cfg, log: () => {} }, task, "builder", {
      status: "done", summary: "",
      skills: [
        { name: "lake-check", description: "Lean を確かめる", scope: "stack", body: "lake build する" },
        { name: "Bad Name", description: "x", scope: "repo", body: "x" },
      ],
    });
    assert.equal(out.skills.length, 1);
    assert.match(out.refused.join(), /Bad Name/);
    const own = async () => (await skillsFor(agent, repo, "lean")).filter((s) => s.scope !== "global");   // global は SQL の試験が入れている
    assert.deepEqual(await own(), []);   // 承認前は渡らない

    const req = (await agent.query("select id from approval_requests where kind = 'skill' and target = $1", [out.skills[0]])).rows[0];
    const c = await human.connect();
    try {
      await c.query("begin");
      await decideRequest(c, Number(req.id), "garebareDA", true);
      await c.query("commit");
    } finally {
      c.release();
    }
    const got = await own();
    assert.deepEqual(got.map((s) => [s.name, s.scope, s.status]), [["lake-check", "stack:lean", "active"]]);
  } finally {
    await agent.end();
    await human.end();
  }
});
