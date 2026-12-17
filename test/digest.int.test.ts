// 承認待ちを1日1回まとめる試験。TEST_AGENT_DATABASE_URL があるときだけ動く。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { parse } from "yaml";
import { validateConfig } from "../taskdb/src/config.js";
import { createTask, transition } from "../taskdb/src/tasks.js";
import type { Deps } from "../watcher/src/build.js";
import { buildDigest, dailyDigest, DIGEST_LABEL } from "../watcher/src/digest.js";
import { GitHub, StaticToken } from "../watcher/src/github.js";
import { DryRunner } from "../watcher/src/runner.js";

const url = process.env.TEST_AGENT_DATABASE_URL;

class FakeGitHub extends GitHub {
  created: Array<{ owner: string; repo: string; title: string; body: string; labels?: string[] }> = [];
  comments: Array<{ n: number; body: string }> = [];
  constructor() { super(new StaticToken("x")); }
  override async findOpenIssue(_o: string, _r: string, label: string) {
    return this.created.length && label === DIGEST_LABEL ? { number: 77, html_url: "https://example.test/77" } : null;
  }
  override async createIssue(owner: string, repo: string, p: { title: string; body: string; labels?: string[] }) {
    this.created.push({ owner, repo, ...p });
    return { number: 77, html_url: "https://example.test/77" };
  }
  override async comment(_o: string, _r: string, n: number, body: string) {
    this.comments.push({ n, body });
    return {};
  }
}

test("承認待ちのまとめ: 決めた時刻の後に1日1回だけ、ファイルと GitHub の Issue に出す", { skip: !url }, async () => {
  const db = new pg.Pool({ connectionString: url });
  const raw = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, any>;
  raw.repositories = [{ name: "dg", stack: "web", remote: "https://github.com/me/dg.git" }];
  raw.notify.digest = { hour: 9, repo: "dg" };
  const cfg = validateConfig(raw);
  const root = mkdtempSync(join(tmpdir(), "af-digest-"));
  const gh = new FakeGitHub();
  const logs: string[] = [];
  const d: Deps = { db, cfg, root, log: (s) => logs.push(s), github: gh, runner: new DryRunner() };

  const t = await createTask(db, { title: "条件のないタスク\n改行入り", repo: "dg" }, "test", 3);
  await transition(db, t.id, t.version, "needs_human", "test", "受け入れ条件がない");
  await db.query("insert into approval_requests (kind, task_id, target, summary, requested_by) values ('agent_added_criteria', $1, '0', '条件を足したい', 'builder')", [t.id]);

  const md = (await buildDigest(d, new Date("2030-01-01T10:00:00"))).markdown;
  assert.match(md, /人が決める（needs_human）/);
  assert.ok(md.includes(`\`${t.id}\` 条件のないタスク 改行入り: 受け入れ条件がない`));
  assert.match(md, /人の承認待ち/);
  assert.match(md, /agent_added_criteria/);

  // 9時より前は出さない
  assert.equal(await dailyDigest(d, new Date("2030-01-01T08:59:00")), false);
  assert.equal(gh.created.length, 0);
  // 9時を過ぎた最初の回に出す。Issue がなければ作る
  assert.equal(await dailyDigest(d, new Date("2030-01-01T09:05:00")), true);
  assert.equal(gh.created.length, 1);
  assert.deepEqual(gh.created[0]!.labels, [DIGEST_LABEL]);
  assert.ok(existsSync(join(root, ".worktrees", "_digest", "2030-01-01.md")));
  // 同じ日はもう出さない
  assert.equal(await dailyDigest(d, new Date("2030-01-01T18:00:00")), false);
  // 次の日は、同じ Issue にコメントする
  assert.equal(await dailyDigest(d, new Date("2030-01-02T09:30:00")), true);
  assert.equal(gh.created.length, 1);
  assert.equal(gh.comments.length, 1);
  assert.equal(gh.comments[0]!.n, 77);
  await db.end();
});
