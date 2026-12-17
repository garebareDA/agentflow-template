// Linear の取り込みの試験。TEST_AGENT_DATABASE_URL があるときだけ動く（scripts/test-db.sh が用意する）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { parse } from "yaml";
import { validateConfig } from "../taskdb/src/config.js";
import { transition, type Task } from "../taskdb/src/tasks.js";
import type { Deps } from "../watcher/src/build.js";
import { Linear, type LinearIssue, type WorkflowState } from "../watcher/src/linear.js";
import { syncLinear } from "../watcher/src/linear-sync.js";

const url = process.env.TEST_AGENT_DATABASE_URL;

/** 偽の Linear。チケットを持ち、コメントと状態の移動を記録する。 */
class FakeLinear extends Linear {
  issues: LinearIssue[] = [];
  comments: Array<{ id: string; body: string }> = [];
  moves: Array<{ id: string; state: string }> = [];
  constructor(private readonly team: string) { super("k"); }
  override async listIssuesSince(team: string, since: string) {
    return { issues: this.issues.filter((i) => team === this.team && i.updatedAt > since), complete: true };
  }
  override async comment(id: string, body: string) { this.comments.push({ id, body }); }
  override async teamStates(): Promise<WorkflowState[]> {
    return [{ id: "st-doing", name: "Doing", type: "started" }, { id: "st-review", name: "Review", type: "started" },
      { id: "st-done", name: "Shipped", type: "completed" }];
  }
  override async moveIssue(id: string, stateId: string) { this.moves.push({ id, state: stateId }); }
}

let clock = Date.parse("2030-01-01T00:00:00Z");
const later = () => new Date((clock += 60_000)).toISOString();

const row = async (db: pg.Pool, repo: string, source: string) =>
  (await db.query<Task>("select * from tasks where repo = $1 and source = $2", [repo, source])).rows[0];

test("Linear: 自分に付いたチケットだけ取り込み、外れたら止め、進み具合を返す", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const team = `T${randomUUID().slice(0, 6).replace(/-/g, "")}`.toUpperCase();
  const repo = `lin-${team.toLowerCase()}`;
  const raw = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, any>;
  raw.repositories = [{ name: repo, stack: "web" }];
  raw.triggers.push({
    type: "linear_issue", team, repo, assignee: "me@example.com",
    pick: { states: ["Ready"], labels: ["agent"] },
    write_back: { in_progress: "Doing", in_review: "Review", done: "Shipped" },
  });
  const cfg = validateConfig(raw);
  const lin = new FakeLinear(team);
  const logs: string[] = [];
  const d = { db, cfg, root: "/nowhere", log: (s: string) => logs.push(s), github: null, linear: lin } as unknown as Deps;
  const me = { id: "u1", email: "me@example.com", name: "me" };
  const other = { id: "u2", email: "other@example.com", name: "other" };
  const issue = (n: number, x: Partial<LinearIssue> = {}): LinearIssue => ({
    id: `uuid-${n}`, identifier: `${team}-${n}`, title: `チケット ${n}`, description: "- [ ] 保存できる\n- [ ] 消せる",
    url: "", updatedAt: later(), state: { name: "Ready", type: "unstarted" }, creator: other, assignee: me,
    labels: { nodes: [{ name: "agent" }] }, ...x,
  });

  // 初回は時刻を覚えるだけ
  lin.issues = [issue(1)];
  await syncLinear(d);
  assert.equal(await row(db, repo, `linear#${team}-1`), undefined);

  lin.issues = [
    issue(2),                                              // 取り込む
    issue(3, { assignee: other }),                         // 人に付いている
    issue(4, { assignee: null }),                          // 誰にも付いていない
    issue(5, { state: { name: "Backlog", type: "backlog" } }),  // 決まりの状態でない
    issue(6, { labels: { nodes: [] } }),                   // ラベルがない
    issue(7, { description: "説明だけ" }),                  // 条件がない
    issue(8),                                              // 後で外す
  ];
  await syncLinear(d);
  const a = await row(db, repo, `linear#${team}-2`);
  assert.equal(a?.status, "ready");
  assert.equal((await db.query("select 1 from acceptance_criteria where task_id = $1", [a!.id])).rowCount, 2);
  for (const n of [3, 4, 5, 6]) assert.equal(await row(db, repo, `linear#${team}-${n}`), undefined, `${n}`);
  assert.equal((await row(db, repo, `linear#${team}-7`))?.status, "needs_human");
  assert.ok(lin.comments.some((c) => c.id === "uuid-7"));

  // 同じチケットからは二度作らない
  lin.issues = [issue(2)];
  await syncLinear(d);
  assert.equal((await db.query("select 1 from tasks where repo = $1 and source = $2", [repo, `linear#${team}-2`])).rowCount, 1);

  // 始まる前に自分から外れたら止める
  lin.issues = [issue(8, { assignee: other })];
  await syncLinear(d);
  assert.equal((await row(db, repo, `linear#${team}-8`))?.status, "needs_human");

  // 進み具合をチームの状態の名前で返す。同じ段階は二度動かさない
  let t = a!;
  t = await transition(db, t.id, t.version, "in_progress", "test", "claim", { assignee: "builder", assignee_type: "agent" });
  lin.issues = [];
  await syncLinear(d);
  await syncLinear(d);
  assert.deepEqual(lin.moves, [{ id: "uuid-2", state: "st-doing" }]);
  t = await transition(db, t.id, t.version, "in_review", "test");
  t = await transition(db, t.id, t.version, "qa", "test");
  await syncLinear(d);
  assert.equal(lin.moves.length, 1);                       // まだ同じ段階
  t = await transition(db, t.id, t.version, "approved", "test");
  await syncLinear(d);
  t = await transition(db, t.id, t.version, "merged", "test");
  await syncLinear(d);
  assert.deepEqual(lin.moves.map((m) => m.state), ["st-doing", "st-review", "st-done"]);

  // 始まった後は、チケットが閉じられても止めない（人が決める）
  assert.equal((await row(db, repo, `linear#${team}-2`))?.status, "merged");
  await db.end();
});
