#!/usr/bin/env node
// agentflow-admin: 人だけが使う CLI（human ロールの接続で動く、27）。
// HUMAN_DATABASE_URL はエージェントのコンテナにもクラウドにも渡さない。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { loadConfig } from "../src/config.js";
import { pool, withTx } from "../src/db.js";
import { approveMemory } from "../src/memory.js";
import { args, need, print } from "../src/args.js";

const HELP = `agentflow-admin <command>

  queue                                     承認待ち、人に知らせた PR、needs_human を1つの一覧で見る（30）
  approve --request <id> --by <GitHub ID>   承認待ちを1件承認する
  reject  --request <id> --by <GitHub ID>   承認待ちを1件断る
  criterion approve --task <id> --idx <n> --by <GitHub ID>   書き直しや追加の条件を必須にする
  tests lock --task <id> --idx <n> --repo-dir <パス> --by <GitHub ID>
                                            受け入れテストのハッシュを固定する（実装前の main で失敗したものだけ、31）
  settings sync                             agentflow.yml を DB に同期する（人のコミットからだけ、10）
`;

async function main(): Promise<void> {
  const a = args(process.argv.slice(2));
  const [group, cmd] = a._;
  if (!group || a.flags.help) return void process.stdout.write(HELP);
  const cfg = loadConfig();
  const db = pool("human");
  try {
    if (group === "queue") {
      const reqs = await db.query(
        `select id, kind, task_id, target, summary, requested_by, created_at
           from approval_requests where status = 'pending' order by created_at`);
      const approved = await db.query(
        "select id, title, repo, pr_number from tasks where status = 'approved' order by updated_at");
      const stuck = await db.query(
        "select id, title, repo from tasks where status = 'needs_human' order by updated_at");
      print({ approvals: reqs.rows, ready_to_merge: approved.rows, needs_human: stuck.rows });
    } else if (group === "approve" || group === "reject") {
      const id = Number(need(a, "request"));
      const by = need(a, "by");
      await withTx(db, async (c) => {
        const r = await c.query("select * from approval_requests where id = $1 and status = 'pending' for update", [id]);
        const req = r.rows[0] as { kind: string; task_id: string | null; target: string | null } | undefined;
        if (!req) throw new Error(`承認待ち ${id} がない`);
        await c.query("update approval_requests set status = $2, decided_at = now() where id = $1",
          [id, group === "approve" ? "approved" : "rejected"]);
        if (group === "reject") return;
        await c.query("insert into approvals (task_id, kind, target, approved_by) values ($1, $2, $3, $4)",
          [req.task_id, req.kind, req.target, by]);
        if ((req.kind === "criteria_rewrite" || req.kind === "agent_added_criteria") && req.task_id && req.target) {
          await c.query("update acceptance_criteria set approval = 'approved' where task_id = $1 and idx = $2",
            [req.task_id, Number(req.target)]);
        }
        if (req.kind === "global_memory" && req.target) await approveMemory(c, req.target, by);
      });
      print({ [group === "approve" ? "approved" : "rejected"]: id });
    } else if (group === "criterion" && cmd === "approve") {
      const task = need(a, "task");
      const idx = Number(need(a, "idx"));
      const by = need(a, "by");
      await withTx(db, async (c) => {
        await c.query("update acceptance_criteria set approval = 'approved' where task_id = $1 and idx = $2", [task, idx]);
        await c.query("insert into approvals (task_id, kind, target, approved_by) values ($1, 'criterion', $2, $3)",
          [task, String(idx), by]);
      });
      print({ approved: `${task}#${idx}` });
    } else if (group === "tests" && cmd === "lock") {
      const task = need(a, "task");
      const idx = Number(need(a, "idx"));
      const r = await db.query<{ test_path: string | null; failed_on_main: boolean | null }>(
        "select test_path, failed_on_main from acceptance_criteria where task_id = $1 and idx = $2", [task, idx]);
      const row = r.rows[0];
      if (!row?.test_path) throw new Error("その条件にはテストのパスがない");
      if (cfg.acceptance.tests_must_fail_on_main && row.failed_on_main !== true) {
        throw new Error("実装前の main で失敗したことが記録されていない。常に通るテストは固定しない（31）");
      }
      const hash = createHash("sha256").update(readFileSync(join(need(a, "repo-dir"), row.test_path))).digest("hex");
      await withTx(db, async (c) => {
        await c.query("update acceptance_criteria set file_hash = $3 where task_id = $1 and idx = $2", [task, idx, hash]);
        await c.query("insert into approvals (task_id, kind, target, approved_by) values ($1, 'acceptance_tests', $2, $3)",
          [task, String(idx), need(a, "by")]);
      });
      print({ locked: `${task}#${idx}`, sha256: hash });
    } else if (group === "settings" && cmd === "sync") {
      const commit = humanCommit("agentflow.yml", cfg.watcher.bot_logins);
      const doc = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, unknown>;
      await withTx(db, async (c) => {
        for (const [key, value] of Object.entries(doc)) {
          await c.query(
            `insert into settings (key, value, synced_from_commit) values ($1, $2, $3)
             on conflict (key) do update set value = excluded.value,
               synced_from_commit = excluded.synced_from_commit, synced_at = now()`,
            [key, JSON.stringify(value), commit]);
        }
      });
      print({ synced_from_commit: commit, keys: Object.keys(doc) });
    } else {
      process.stdout.write(HELP);
      process.exitCode = 2;
    }
  } finally {
    await db.end();
  }
}

/** ファイルがコミット済みで手元の変更がなく、最後に変えたのがボットでないことを確かめる。 */
function humanCommit(file: string, bots: string[]): string {
  const dirty = execFileSync("git", ["status", "--porcelain", "--", file], { encoding: "utf8" }).trim();
  if (dirty) throw new Error(`${file} にコミットしていない変更がある。人がコミットしてから同期する`);
  const out = execFileSync("git", ["log", "-1", "--format=%H%x00%an%x00%ae", "--", file], { encoding: "utf8" }).trim();
  const [hash, name, email] = out.split("\0");
  if (!hash) throw new Error(`${file} のコミットが見つからない`);
  const who = `${name ?? ""} ${email ?? ""}`.toLowerCase();
  if (who.includes("[bot]") || bots.some((b) => b && who.includes(b.toLowerCase()))) {
    throw new Error(`${file} を最後に変えたのはボット（${name}）。人のコミットからだけ同期する`);
  }
  return hash;
}

main().catch((e: unknown) => {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
});
