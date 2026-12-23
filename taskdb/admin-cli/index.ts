#!/usr/bin/env node
// agentflow-admin: 人だけが使う CLI（human ロールの接続で動く、27）。
// HUMAN_DATABASE_URL はエージェントのコンテナにもクラウドにも渡さない。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { isOutsidePath, storePath } from "../src/acceptance-paths.js";
import { loadConfig } from "../src/config.js";
import { pool, withTx } from "../src/db.js";
import { newId } from "../src/ids.js";
import { decideRequest } from "../src/approvals.js";
import { DEFAULT_KEY, PUBLIC_KEY_PATH, generateReleaseKey, publicKeyOf, signApproval } from "../src/release.js";
import { logEvent, sendToQa, closeTask } from "../src/tasks.js";
import { addSkill, approveSkill, parseSkillMarkdown, skillMarkdown } from "../src/skills.js";
import { lockTests } from "../src/testlock.js";
import { args, need, print } from "../src/args.js";

const HELP = `agentflow-admin <command>

  queue                                     承認待ち、人に知らせた PR、needs_human を1つの一覧で見る（30）
  approve --request <id> --by <GitHub ID>   承認待ちを1件承認する
  reject  --request <id> --by <GitHub ID>   承認待ちを1件断る
  criterion approve --task <id> --idx <n> --by <GitHub ID>   書き直しや追加の条件を必須にする
  criterion check --task <id> --idx <n> --by <GitHub ID> (--pass | --fail --reason <理由>)
                                            manual の条件を人が確かめた結果を付ける。通らなければ直しに戻す
  review add --task <id> --by <名前> --body <指摘>
                                            人のレビューの指摘を足し、直しに戻す（手元だけで回すとき。GitHub では PR に書く）
  skill add --file <SKILL.md> --scope global|repo:<名前>|stack:<名前> --by <GitHub ID> [--name <名前>] [--description <説明>]
                                            スキルを足して active にする（name と description は SKILL.md の frontmatter からも読む）
  skill list [--all]                        スキルの一覧（--all で proposed と retired も）。source が repo と template のものは、
                                            main の .claude/skills/ から watcher が自動で入れたもの
  skill show --id <id>                      スキルの本文を見る（エージェントの提案を承認する前に）
  skill retire --id <id> --by <GitHub ID>   スキルを使わないようにする
                                            エージェントが提案したスキルは queue に載る。approve --request <id> で active になる
  task merged --task <id> --by <名前>       手元でスカッシュや cherry-pick でマージしたとき、merged と記録する
                                            （git merge なら watcher が自分で気づく）
  task qa --task <id> --by <名前>           needs_human で止まった PR を見て、これでよければ QA に進める。残った指摘は見送る
                                            （QA が通れば approved になり、マージできる。マージ済みの PR なら merged になる）
  task close --task <id> --by <名前> --reason <理由>
                                            やめたタスクを閉じる（proposed、needs_human、確認待ちのもの）。履歴は残り、元には戻せない。
                                            worktree は片付く。PR と Issue はそのまま
  tests approve --task <id> --by <GitHub ID>
                                            テストを書く役が書いた受け入れテストを、一覧を見て承認し、固定する（ready に戻る）
  tests lock --task <id> --idx <n> [--repo-dir <パス>] --by <GitHub ID>
                                            受け入れテストのハッシュを固定する（実装前の main で失敗したものだけ、31）。
                                            リポジトリの外のテストは .acceptance/<タスク>/ から読むので --repo-dir は要らない
  settings sync                             agentflow.yml を DB に同期する（人のコミットからだけ、10）
  release key [--key <パス>]                リリースの承認に使う鍵を作る（あれば公開鍵を出す）。公開鍵は各リポジトリの
                                            .github/agentflow-release.pub に置く
  release approve --task <id> --by <GitHub ID> [--sha <コミット>] [--hours 24] [--key <パス>]
                                            merged のタスクのリリースを承認し、release.yml に渡す署名を出す（G2）
  release done --task <id> --by <GitHub ID> リリースしたタスクを released にする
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
        "select id, title, repo, pr_number, branch, local_review from tasks where status = 'approved' order by updated_at");
      const stuck = await db.query(
        "select id, title, repo from tasks where status = 'needs_human' order by updated_at");
      print({ approvals: reqs.rows, ready_to_merge: approved.rows, needs_human: stuck.rows });
    } else if (group === "approve" || group === "reject") {
      const id = Number(need(a, "request"));
      const by = need(a, "by");
      await withTx(db, (c) => decideRequest(c, id, by, group === "approve"));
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
    } else if (group === "criterion" && cmd === "check") {
      const task = need(a, "task");
      const idx = Number(need(a, "idx"));
      const by = need(a, "by");
      const pass = a.flags.pass === true;
      if (pass === (a.flags.fail === true)) throw new Error("--pass か --fail のどちらか1つを付ける");
      const reason = pass ? null : need(a, "reason");
      await withTx(db, async (c) => {
        const r = await c.query("update acceptance_criteria set passed = $3, checked_by = $4 where task_id = $1 and idx = $2 and kind = 'manual'",
          [task, idx, pass, by]);
        if ((r.rowCount ?? 0) === 0) throw new Error("その番号の manual の条件がない");
        if (pass) {
          await c.query("update tasks set waiting_human = false where id = $1", [task]);
          return;
        }
        const t = await c.query<{ improve_round: number; status: string }>("select improve_round, status from tasks where id = $1 for update", [task]);
        const cur = t.rows[0];
        if (!cur) throw new Error(`タスク ${task} がない`);
        await c.query("insert into review_items (id, task_id, round, source, author, body) values ($1, $2, $3, 'qa', $4, $5)",
          [newId("ri"), task, cur.improve_round, by, `受け入れ条件 #${idx}（manual）が通らない: ${reason}`]);
        if (cur.status === "qa") {
          await c.query(
            `update tasks set status = 'in_progress', waiting_human = false, qa_sha = null, improve_round = improve_round + 1,
                    assignee = null, assignee_type = null, lease_until = null where id = $1`, [task]);
          await logEvent(c, task, by, "qa", "in_progress", `manual #${idx} failed`);
        }
      });
      print({ checked: `${task}#${idx}`, passed: pass });
    } else if (group === "review" && cmd === "add") {
      const task = need(a, "task");
      const by = need(a, "by");
      const body = need(a, "body");
      const moved = await withTx(db, async (c) => {
        const t = await c.query<{ improve_round: number; status: string }>(
          "select improve_round, status from tasks where id = $1 for update", [task]);
        const cur = t.rows[0];
        if (!cur) throw new Error(`タスク ${task} がない`);
        if (!["in_progress", "in_review", "qa", "approved"].includes(cur.status)) {
          throw new Error(`タスクが ${cur.status} なので指摘を足せない（レビュー中、QA 中、approved のときだけ）`);
        }
        await c.query("insert into review_items (id, task_id, round, source, author, body) values ($1, $2, $3, 'human', $4, $5)",
          [newId("ri"), task, cur.improve_round, by, body]);
        if (cur.status === "in_progress") return false;   // 直しの途中なら、次のレビューで拾われる
        await c.query(
          `update tasks set status = 'in_progress', waiting_human = false, qa_sha = null, improve_round = improve_round + 1,
                  assignee = null, assignee_type = null, lease_until = null where id = $1`, [task]);
        await logEvent(c, task, by, cur.status, "in_progress", "human review: local");
        return true;
      });
      print({ added: task, back_to_fix: moved });
    } else if (group === "task" && cmd === "merged") {
      const task = need(a, "task");
      const by = need(a, "by");
      const r = await db.query("update tasks set status = 'merged', merged_by = $2 where id = $1 and status = 'approved' returning id",
        [task, by]);
      if ((r.rowCount ?? 0) === 0) throw new Error("approved のタスクだけ merged にできる");
      await logEvent(db, task, by, "approved", "merged", "merged locally (recorded by hand)");
      print({ merged: task });
    } else if (group === "task" && cmd === "qa") {
      const task = need(a, "task");
      const r = await withTx(db, (c) => sendToQa(c, task, need(a, "by")));
      print({ qa: task, declined_items: r.declined });
    } else if (group === "task" && cmd === "close") {
      const task = need(a, "task");
      const r = await withTx(db, (c) => closeTask(c, task, need(a, "by"), need(a, "reason")));
      print({ closed: task, from: r.from });
    } else if (group === "tests" && cmd === "approve") {
      const task = need(a, "task");
      const repoName = (await db.query<{ repo: string }>("select repo from tasks where id = $1", [task])).rows[0]?.repo;
      const repo = cfg.repositories.find((r) => r.name === repoName);
      if (!repo) throw new Error(`タスク ${task} のリポジトリが agentflow.yml にない`);
      const dir = join("repositories", repo.name);
      const fetched = new Set<string>();
      // テストのブランチは、手元だけなら repositories/<名前> に、GitHub なら origin にある
      const read = (branch: string, path: string): Buffer => {
        // リポジトリの外に置いたテストは、テンプレートの .acceptance/<タスク>/ から読む
        if (isOutsidePath(path)) return readFileSync(storePath(process.cwd(), task, path));
        const local = `refs/heads/${branch}`;
        const hasLocal = !repo.remote && execFileSync("git", ["-C", dir, "for-each-ref", local]).toString().trim() !== "";
        let ref = local;
        if (!hasLocal) {
          ref = `refs/remotes/origin/${branch}`;
          if (!fetched.has(branch)) {
            execFileSync("git", ["-C", dir, "fetch", "--quiet", "origin", `+refs/heads/${branch}:${ref}`]);
            fetched.add(branch);
          }
        }
        return execFileSync("git", ["-C", dir, "show", `${ref}:${path}`], { maxBuffer: 10 * 1024 * 1024 });
      };
      const r = await withTx(db, (c) => lockTests(c, task, need(a, "by"), cfg.acceptance.tests_must_fail_on_main, read));
      print(r);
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
      const file = isOutsidePath(row.test_path) ? storePath(process.cwd(), task, row.test_path) : join(need(a, "repo-dir"), row.test_path);
      const hash = createHash("sha256").update(readFileSync(file)).digest("hex");
      await withTx(db, async (c) => {
        await c.query("update acceptance_criteria set file_hash = $3 where task_id = $1 and idx = $2", [task, idx, hash]);
        await c.query("insert into approvals (task_id, kind, target, approved_by) values ($1, 'acceptance_tests', $2, $3)",
          [task, String(idx), need(a, "by")]);
      });
      print({ locked: `${task}#${idx}`, sha256: hash });
    } else if (group === "skill" && cmd === "add") {
      const file = need(a, "file");
      const parsed = parseSkillMarkdown(readFileSync(file, "utf8"));
      const name = a.str("name") ?? parsed.name;
      const description = a.str("description") ?? parsed.description;
      if (!name || !description) throw new Error("--name と --description を付けるか、SKILL.md の frontmatter に name と description を書く");
      const by = need(a, "by");
      const s = await withTx(db, async (c) => {
        const added = await addSkill(c, { name, description, body: parsed.body, scope: need(a, "scope"), createdBy: by, manual: true });
        const active = await approveSkill(c, added.id, by);
        await c.query("insert into approvals (kind, target, approved_by) values ('skill', $1, $2)", [added.id, by]);
        return active;
      });
      print({ id: s.id, name: s.name, scope: s.scope, status: s.status });
    } else if (group === "skill" && cmd === "list") {
      const r = await db.query(
        `select id, name, scope, status, source, source_path, description, created_by, approved_by, updated_at from skills
          ${a.flags.all ? "" : "where status = 'active'"} order by scope, name, updated_at desc`);
      print(r.rows);
    } else if (group === "skill" && cmd === "show") {
      const r = await db.query("select * from skills where id = $1", [need(a, "id")]);
      if (!r.rows[0]) throw new Error("そのスキルがない");
      process.stdout.write(skillMarkdown(r.rows[0]));
    } else if (group === "skill" && cmd === "retire") {
      const r = await db.query("update skills set status = 'retired' where id = $1 and status <> 'retired' returning id", [need(a, "id")]);
      if ((r.rowCount ?? 0) === 0) throw new Error("そのスキルがないか、もう retired");
      print({ retired: need(a, "id"), by: need(a, "by") });
    } else if (group === "release" && cmd === "key") {
      const key = typeof a.flags.key === "string" ? a.flags.key : DEFAULT_KEY;
      const pub = existsSync(key) ? publicKeyOf(key) : generateReleaseKey(key);
      process.stdout.write(`秘密鍵: ${key}（このPCだけに置く。Git やコンテナには入れない）\n` +
        `次の公開鍵を、リリースする各リポジトリの ${PUBLIC_KEY_PATH} に置いてコミットする:\n\n${pub}`);
    } else if (group === "release" && cmd === "approve") {
      const task = need(a, "task");
      const by = need(a, "by");
      const key = typeof a.flags.key === "string" ? a.flags.key : DEFAULT_KEY;
      const t = (await db.query<{ repo: string; status: string }>("select repo, status from tasks where id = $1", [task])).rows[0];
      if (!t) throw new Error(`タスク ${task} がない`);
      if (t.status !== "merged") throw new Error(`リリースを承認できるのは merged のタスクだけ（今は ${t.status}）`);
      const repo = cfg.repositories.find((r) => r.name === t.repo);
      if (!repo?.remote) throw new Error("手元だけのリポジトリには release.yml がないので、承認は要らない。出したら release done で記録する");
      const m = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(repo.remote);
      if (!m) throw new Error(`GitHub の remote として読めない: ${repo.remote}`);
      const [owner, name] = [m[1]!, m[2]!];
      const branch = repo.default_branch ?? "main";
      const sha = typeof a.flags.sha === "string" ? a.flags.sha : execFileSync("git",
        ["-C", join("repositories", repo.name), "ls-remote", "origin", `refs/heads/${branch}`]).toString().split("\t")[0]!.trim();
      const hours = typeof a.flags.hours === "string" ? Number(a.flags.hours) : 24;
      if (!(hours > 0 && hours <= 168)) throw new Error("--hours は 1 から 168");
      const approval = signApproval({ repo: `${owner}/${name}`, task, sha, by, exp: Date.now() / 1000 + hours * 3600 }, key);
      await db.query("insert into approvals (task_id, kind, target, approved_by) values ($1, 'release', $2, $3)", [task, sha, by]);
      process.stdout.write(`${owner}/${name} の ${branch}（${sha.slice(0, 12)}）を、${hours} 時間のうちに出してよいと署名した。\n` +
        `release.yml を自分で動かす（エージェントは動かさない）:\n\n` +
        `  gh workflow run release.yml --repo ${owner}/${name} --ref ${branch} -f task_id=${task} -f approval=${approval}\n`);
    } else if (group === "release" && cmd === "done") {
      const task = need(a, "task");
      const by = need(a, "by");
      const r = await db.query("update tasks set status = 'released' where id = $1 and status = 'merged' returning id", [task]);
      if ((r.rowCount ?? 0) === 0) throw new Error("merged のタスクだけ released にできる");
      await logEvent(db, task, by, "merged", "released", "released (recorded by hand)");
      print({ released: task });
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
