// 毎日の確認（32）: マージは人だけがする決まりが守られているかを GitHub から確かめる。
//   - 許可した人以外（ボットを含む）がマージした PR
//   - PR を通らずに既定のブランチへ直接入ったコミット
// 見つけたら agentflow-alert ラベルの Issue で知らせる。同じものは一度だけ。
import { isLocalRepo, type RepoConfig } from "../../taskdb/src/config.js";
import type { Deps } from "./build.js";
import { parseRemote } from "./git.js";
import { auditMerge } from "./rules.js";
import { raiseAlert } from "./sync.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** 前回から間隔が過ぎていれば、どこから確かめるかを返す。まだなら null。 */
export async function due(db: Deps["db"], job: string, everyMs: number, now = new Date()): Promise<Date | null> {
  const r = await db.query<{ last_run: Date }>("select last_run from jobs where name = $1", [job]);
  const last = r.rows[0]?.last_run ?? null;
  if (last && now.getTime() - last.getTime() < everyMs) return null;
  return last ?? new Date(now.getTime() - everyMs);
}

/** 終わった印。失敗した回は付けないので、次の回が同じ範囲からやり直す。 */
export async function markDone(db: Deps["db"], job: string, at: Date): Promise<void> {
  await db.query(
    "insert into jobs (name, last_run) values ($1, $2) on conflict (name) do update set last_run = excluded.last_run",
    [job, at]);
}

export async function auditRepo(d: Deps, repo: RepoConfig, since: Date): Promise<number> {
  const gh = d.github!;
  const { owner, name } = parseRemote(repo.remote);
  const humans = d.cfg.review_response.allowed_reviewers;
  const bots = d.cfg.watcher.bot_logins;
  let raised = 0;

  for (const pr of await gh.listClosedPrs(owner, name)) {
    if (!pr.merged_at || new Date(pr.merged_at) < since) continue;
    // 一覧には merged_by がないので1件ずつ読む
    const full = await gh.getPr(owner, name, pr.number);
    const by = full.merged_by?.login ?? null;
    const v = auditMerge(by, humans, bots);
    if (v === "ok") continue;
    const who = v === "bot" ? "ボット" : v === "unknown_human" ? "許可していない人" : "不明な誰か";
    if (await raiseAlert(d, repo, `merge:${repo.name}#${pr.number}`, "unexpected_merge",
      `PR #${pr.number} を ${who}（${by ?? "不明"}）がマージしました。マージは人だけがする決まりです。ブランチ保護の設定と、ボットの権限を確かめてください。\n\n${full.html_url}`)) raised++;
  }

  const branch = repo.default_branch ?? "main";
  for (const c of await gh.listCommitsSince(owner, name, branch, since.toISOString())) {
    const prs = await gh.pullsForCommit(owner, name, c.sha);
    if (prs.length) continue;
    const who = c.author?.login ?? c.commit.author.name;
    if (await raiseAlert(d, repo, `push:${repo.name}:${c.sha}`, "direct_push",
      `${branch} に PR を通らないコミット ${c.sha.slice(0, 7)}（${who}）が入りました。人が直接 push したものなら問題ありません。\n\n> ${c.commit.message.split("\n")[0]!.slice(0, 200)}`)) raised++;
  }
  return raised;
}

/** 1日1回だけ動く。merge.audit_bot_merges が daily のとき。 */
export async function dailyAudit(d: Deps, now = new Date()): Promise<void> {
  if (!d.github || d.cfg.merge.audit_bot_merges !== "daily") return;
  const since = await due(d.db, "audit_merges", DAY_MS, now);
  if (!since) return;
  let ok = true;
  for (const repo of d.cfg.repositories.filter((r) => r.watch !== false && !isLocalRepo(r))) {
    try {
      const n = await auditRepo(d, repo, since);
      d.log(`${repo.name}: マージの確認を終えた（警告 ${n} 件）`);
    } catch (e) {
      ok = false;
      d.log(`${repo.name}: マージを確かめられない（${e instanceof Error ? e.message : e}）`);
    }
  }
  if (ok) await markDone(d.db, "audit_merges", now);
}
