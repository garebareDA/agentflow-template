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
import type { LinearAction, LinearIssue, LinearSource } from "../watcher/src/linear.js";
import { syncLinear } from "../watcher/src/linear-sync.js";

const url = process.env.TEST_AGENT_DATABASE_URL;

/** 偽の Linear。チケットを持ち、渡された操作を記録する。 */
class FakeLinear implements LinearSource {
  issues: LinearIssue[] = [];
  watched: string[][] = [];
  writes: LinearAction[] = [];
  fail = new Set<string>();
  constructor(private readonly team: string) {}
  async read(team: string, since: string, watch: string[]) {
    this.watched.push(watch);
    return { issues: this.issues.filter((i) => team === this.team && (i.updatedAt > since || watch.includes(i.identifier))), complete: true };
  }
  async write(_team: string, actions: LinearAction[]) {
    this.writes.push(...actions);
    return actions.map((a) => ({ identifier: a.identifier, ok: !this.fail.has(a.identifier) }));
  }
  get moves() { return this.writes.filter((a) => a.kind === "move").map((a) => a.kind === "move" ? `${a.identifier}:${a.state}` : ""); }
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
    type: "linear_issue", team, repo, poll_minutes: 0,
    pick: { states: ["Ready"], labels: ["agent"] },
    write_back: { in_progress: "Doing", in_review: "Review", done: "Shipped" },
  });
  const cfg = validateConfig(raw);
  const lin = new FakeLinear(team);
  const logs: string[] = [];
  const d = { db, cfg, root: "/nowhere", log: (s: string) => logs.push(s), github: null, linear: lin } as unknown as Deps;
  const issue = (n: number, x: Partial<LinearIssue> = {}): LinearIssue => ({
    identifier: `${team}-${n}`, title: `チケット ${n}`, description: "- [ ] 保存できる\n- [ ] 消せる",
    url: "", updatedAt: later(), state: { name: "Ready", type: "unstarted" }, assignedToMe: true,
    creatorEmail: "other@example.com", labels: ["agent"], ...x,
  });

  // 初回は時刻を覚えるだけ
  lin.issues = [issue(1)];
  await syncLinear(d);
  assert.equal(await row(db, repo, `linear#${team}-1`), undefined);

  lin.issues = [
    issue(2),                                              // 取り込む
    issue(3, { assignedToMe: false }),                     // 自分に付いていない
    issue(5, { state: { name: "Backlog", type: "backlog" } }),  // 決まりの状態でない
    issue(6, { labels: [] }),                              // ラベルがない
    issue(7, { description: "説明だけ" }),                  // 条件がない
    issue(8),                                              // 後で外す
  ];
  await syncLinear(d);
  const a = await row(db, repo, `linear#${team}-2`);
  assert.equal(a?.status, "ready");
  assert.equal((await db.query("select 1 from acceptance_criteria where task_id = $1", [a!.id])).rowCount, 2);
  for (const n of [3, 5, 6]) assert.equal(await row(db, repo, `linear#${team}-${n}`), undefined, `${n}`);
  assert.equal((await row(db, repo, `linear#${team}-7`))?.status, "needs_human");
  assert.ok(lin.writes.some((a) => a.kind === "comment" && a.identifier === `${team}-7` && a.body.includes("受け入れ条件")));

  // 同じチケットからは二度作らない
  lin.issues = [issue(2)];
  await syncLinear(d);
  assert.equal((await db.query("select 1 from tasks where repo = $1 and source = $2", [repo, `linear#${team}-2`])).rowCount, 1);

  // 始まる前に自分から外れたら止める
  // 自分から外れると「自分に付いた」読み取りには出てこないので、始まる前のタスクのチケットは名前で読ませる
  lin.issues = [issue(8, { assignedToMe: false, updatedAt: "2000-01-01T00:00:00.000Z" })];
  await syncLinear(d);
  assert.ok(lin.watched.at(-1)!.includes(`${team}-8`));
  assert.equal((await row(db, repo, `linear#${team}-8`))?.status, "needs_human");

  // 進み具合をチームの状態の名前で返す。同じ段階は二度動かさない
  let t = a!;
  t = await transition(db, t.id, t.version, "in_progress", "test", "claim", { assignee: "builder", assignee_type: "agent" });
  lin.issues = [];
  await syncLinear(d);
  await syncLinear(d);
  assert.deepEqual(lin.moves, [`${team}-2:Doing`]);
  t = await transition(db, t.id, t.version, "in_review", "test");
  t = await transition(db, t.id, t.version, "qa", "test");
  await syncLinear(d);
  assert.equal(lin.moves.length, 1);                       // まだ同じ段階
  t = await transition(db, t.id, t.version, "approved", "test");
  lin.fail.add(`${team}-2`);                               // 書けなかったら、次の回にもう一度する
  await syncLinear(d);
  lin.fail.clear();
  await syncLinear(d);
  assert.deepEqual(lin.moves, [`${team}-2:Doing`, `${team}-2:Review`, `${team}-2:Review`]);
  t = await transition(db, t.id, t.version, "merged", "test");
  await syncLinear(d);
  assert.deepEqual(lin.moves, [`${team}-2:Doing`, `${team}-2:Review`, `${team}-2:Review`, `${team}-2:Shipped`]);

  // 始まった後は、チケットが閉じられても止めない（人が決める）
  assert.equal((await row(db, repo, `linear#${team}-2`))?.status, "merged");
  await db.end();
});
