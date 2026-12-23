#!/usr/bin/env node
// agentflow: エージェントと watcher が使う CLI（agent ロールの接続で動く）。
// 承認、設定の同期、テストの固定はできない。それは agentflow-admin（人用）の仕事。
import { createInterface } from "node:readline";
import { loadConfig } from "../src/config.js";
import { pool } from "../src/db.js";
import { addMemory, approveMemory, searchMemories } from "../src/memory.js";
import { claimNext, createTask, criterionKind, heartbeat, listTasks, transition, type Status } from "../src/tasks.js";
import { args, need, print } from "../src/args.js";
import { formatStatuses, isProblem, strayRepos, syncRepos } from "../src/repos.js";
import { deleteBranches, prunableBranches } from "../src/branches.js";
import { closeReview, listReviewPrs, openReview } from "../src/review-prs.js";

const HELP = `agentflow <command>

  task create --repo <名前> --title <題> [--criterion "<条件>"]... [--priority 1-3] [--due YYYY-MM-DD] [--parent <id>] [--exec local|cloud] [--ready]
                                                 --ready を付けると、作ってすぐ ready にする（受け入れ条件が要る）
  task list [--status <状態>]
  task claim --as <役名> [--repo <名前>]
  task claim --me <GitHub ID> --id <タスク>       人が担当として持つ
  task heartbeat --id <タスク> --version <n> --as <役名>
  task move --id <タスク> --version <n> --to <状態> --as <役名> [--note <メモ>]
  mem search [--query <語>] --scope <範囲>... [--limit n] [--task <id>]
  mem add --scope <範囲> --kind decision|convention|lesson|fact --body <文> --as <役名> [--task <id>]
  mem approve --id <メモリ> --as <役名>          書いた役とは別の役が承認する（global と external は人）
  repos sync [--name <名前>]...                  agentflow.yml の repositories を repositories/ にそろえる
                                                 GitHub のものはなければ clone、あれば fetch する（人が PC で動かす。DB は使わない）
  repos list                                     repositories/ の様子を見るだけ（clone も fetch もしない）
  repos prune-branches [--name <名前>]... [--yes]  手元だけのリポジトリに残った、merged か released のタスクのブランチを消す
                                                 （agent/<タスク>/try-<n> と agentflow/tests/<タスク>。確かめてから消す）
  review list                                    自分がレビューを頼まれている PR の一覧（gh のログインで読む。JSON）
  review open --repo <名前> --pr <番号>          その PR を .worktrees/_review/<名前>/pr-<番号> に取り出す（コードは動かさない）
  review close --repo <名前> --pr <番号>         取り出したものを片付ける（手を入れた跡があれば消さない）
`;

async function main(): Promise<void> {
  const a = args(process.argv.slice(2));
  const [group, cmd] = a._;
  if (!group || a.flags.help) return void process.stdout.write(HELP);
  const cfg = loadConfig();
  if (group === "repos" && (cmd === "sync" || cmd === "list")) {
    // DB を使わないので、接続情報がなくても動く
    const root = process.env.AGENTFLOW_ROOT ?? ".";
    const list = await syncRepos(root, cfg, { network: cmd === "sync", only: a.list("name") });
    process.stdout.write(`${formatStatuses(list, strayRepos(root, cfg))}\n`);
    if (list.some(isProblem)) process.exitCode = 1;
    return;
  }
  if (group === "review") {
    // DB は使わず、GitHub にも書かない。人が PC で動かす
    const root = process.env.AGENTFLOW_ROOT ?? ".";
    if (cmd === "list") return print(await listReviewPrs(root, cfg));
    if (cmd !== "open" && cmd !== "close") throw new Error("review は list、open、close のどれか");
    const repo = need(a, "repo");
    const pr = Number(need(a, "pr"));
    return print(cmd === "open" ? await openReview(root, cfg, repo, pr) : { removed: await closeReview(root, cfg, repo, pr) });
  }
  const db = pool("agent");
  try {
    if (group === "repos" && cmd === "prune-branches") {
      const root = process.env.AGENTFLOW_ROOT ?? ".";
      const list = await prunableBranches(db, root, cfg, a.list("name"));
      if (!list.length) return void process.stdout.write("消すブランチはない\n");
      for (const p of list) process.stdout.write(`${p.repo}: ${p.branch}（${p.task} は ${p.status}）\n`);
      let ok = a.flags.yes === true;
      if (!ok) {
        if (!process.stdin.isTTY) throw new Error("確かめられないので消さない。消すなら --yes を付ける");
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const ans = await new Promise<string>((res) => rl.question(`${list.length} 本を repositories/ の人のリポジトリから消す？ [y/N] `, res));
        rl.close();
        ok = /^y$/i.test(ans.trim());
      }
      if (!ok) return void process.stdout.write("消さなかった\n");
      await deleteBranches(list);
      return void process.stdout.write(`消した: ${list.length} 本\n`);
    }
    if (group === "task" && cmd === "create") {
      const criteria = a.list("criterion").map((body) => ({ kind: criterionKind(body), body }));
      const repo = need(a, "repo");
      if (!cfg.repositories.some((r) => r.name === repo)) throw new Error(`agentflow.yml の repositories に ${repo} がない`);
      const actor = a.str("as") ?? "cli";
      const t = await createTask(db, {
        title: need(a, "title"), repo, priority: a.num("priority"), dueOn: a.str("due"),
        parentTask: a.str("parent"), execMode: a.str("exec") as "local" | "cloud" | undefined, criteria,
        source: "cli",
      }, actor, cfg.trigger_policy.max_task_depth);
      print(a.flags.ready === true ? await transition(db, t.id, t.version, "ready", actor, "created ready") : t);
    } else if (group === "task" && cmd === "list") {
      print(await listTasks(db, a.str("status")));
    } else if (group === "task" && cmd === "claim" && a.str("me")) {
      const me = need(a, "me");
      const r = await db.query(
        `update tasks set assignee = $2, assignee_type = 'human', lease_until = null
          where id = $1 and status in ('proposed', 'ready', 'in_progress') returning id, assignee, status`,
        [need(a, "id"), me]);
      print(r.rows[0] ?? "そのタスクは人の担当にできない");
    } else if (group === "task" && cmd === "claim") {
      print(await claimNext(db, need(a, "as"), cfg.claim.lease_minutes, a.str("repo")));
    } else if (group === "task" && cmd === "heartbeat") {
      const v = await heartbeat(db, need(a, "id"), Number(need(a, "version")), need(a, "as"), cfg.claim.lease_minutes);
      if (v === null) {
        process.stderr.write("リースを延ばせなかった。作業をその場で止めること。\n");
        process.exitCode = 3;
      } else print({ version: v });
    } else if (group === "task" && cmd === "move") {
      const to = need(a, "to") as Status;
      if (to === "closed") throw new Error("閉じるのは人だけ（npm run af-admin -- task close）");
      if (to === "merged" || to === "released") throw new Error("merged と released は人の操作を watcher が記録するときだけ");
      print(await transition(db, need(a, "id"), Number(need(a, "version")), to, need(a, "as"), a.str("note")));
    } else if (group === "mem" && cmd === "search") {
      print(await searchMemories(db, {
        query: a.str("query"), scopes: a.list("scope"), limit: a.num("limit") ?? 20, taskId: a.str("task"),
        agent: a.str("as"),
      }));
    } else if (group === "mem" && cmd === "add") {
      print(await addMemory(db, {
        scope: need(a, "scope"), kind: need(a, "kind") as "lesson", body: need(a, "body"),
        createdBy: need(a, "as"), sourceTask: a.str("task"),
      }));
    } else if (group === "mem" && cmd === "approve") {
      await approveMemory(db, need(a, "id"), need(a, "as"));
      print({ approved: a.str("id") });
    } else {
      process.stdout.write(HELP);
      process.exitCode = 2;
    }
  } finally {
    await db.end();
  }
}

main().catch((e: unknown) => {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
});
