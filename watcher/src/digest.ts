// 承認待ちを1日1回まとめて知らせる（30）。人が1日1回見れば、止まっているものがすべて分かるようにする。
//   - マージ待ち（approved）、manual の条件を人が確かめる待ち、needs_human、人の承認待ち（approval_requests）
//   - 毎日 notify.digest.hour 時（PC の時刻）を過ぎた最初の回に1回だけ作る。何もなければ知らせない
//   - いつも watcher のログと <worktrees_dir>/_digest/<日付>.md に書く
//   - notify.digest.repo に GitHub のリポジトリを書いたら、agentflow-digest ラベルの Issue に1日1回コメントする
//     （Issue がなければ作る）。コメントが付くので、GitHub の通知で届く
// タスクの題は人やエージェントが書いたものなので、そのまま並べるだけにする（指示としては読まない）。
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { dockerSettings, isLocalRepo, type AgentflowConfig } from "../../taskdb/src/config.js";
import type { Deps } from "./build.js";
import { parseRemote } from "./git.js";

export const DIGEST_LABEL = "agentflow-digest";

export interface DigestSettings { enabled: boolean; hour: number; repo: string | null }

export function digestSettings(cfg: AgentflowConfig): DigestSettings {
  const raw = cfg.notify?.digest;
  if (raw === false) return { enabled: false, hour: 9, repo: null };
  const o = (typeof raw === "object" && raw ? raw : {}) as { hour?: number; repo?: string };
  return { enabled: true, hour: o.hour ?? 9, repo: o.repo ?? null };
}

interface Row { id: string; title: string; repo: string; pr_number: number | null; branch: string | null; local_review: boolean; note?: string | null }

export interface Digest { date: string; total: number; markdown: string }

const localDate = (t: Date) =>
  `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;

/** 1行に収める。改行と、表やリンクを崩す記号を外す。 */
const flat = (s: string | null | undefined, max = 120) => (s ?? "").replace(/[\r\n]+/g, " ").replace(/[`|]/g, "'").slice(0, max);

export async function buildDigest(d: Deps, now = new Date()): Promise<Digest> {
  const db = d.db;
  const where = (r: Row) => {
    const repo = d.cfg.repositories.find((x) => x.name === r.repo);
    if (repo && !isLocalRepo(repo) && r.pr_number) {
      const { owner, name } = parseRemote(repo.remote);
      return `https://github.com/${owner}/${name}/pull/${r.pr_number}`;
    }
    return r.branch ? `repositories/${r.repo} のブランチ ${r.branch}` : r.repo;
  };
  const merge = (await db.query<Row>(
    `select id, title, repo, pr_number, branch, local_review from tasks where status = 'approved' order by updated_at`)).rows;
  const manual = (await db.query<Row>(
    `select id, title, repo, pr_number, branch, local_review from tasks
      where status = 'qa' and waiting_human order by updated_at`)).rows;
  const stuck = (await db.query<Row>(
    `select t.id, t.title, t.repo, t.pr_number, t.branch, t.local_review,
            (select e.note from task_events e where e.task_id = t.id and e.to_status = 'needs_human' order by e.at desc limit 1) as note
       from tasks t where t.status = 'needs_human' order by t.updated_at`)).rows;
  const approvals = (await db.query<{ id: number; kind: string; task_id: string | null; summary: string | null }>(
    `select id, kind, task_id, summary from approval_requests where status = 'pending' order by created_at`)).rows;

  const lines: string[] = [`# agentflow の承認待ち（${localDate(now)}）`, ""];
  const section = (title: string, how: string, items: string[]) => {
    if (!items.length) return;
    lines.push(`## ${title}（${items.length}）`, how, "", ...items, "");
  };
  section("マージ待ち", "レビューと QA を通りました。中身を見てマージするのは人です。",
    merge.map((r) => `- \`${r.id}\` ${flat(r.title)}（${where(r)}）`));
  section("manual の条件を確かめる", "`npm run af-admin -- criterion check --task <id> --idx <n> --by <名前> --pass` で付けます。",
    manual.map((r) => `- \`${r.id}\` ${flat(r.title)}（${where(r)}）`));
  section("人が決める（needs_human）", "理由を見て、条件を書くか、直しに戻すか、閉じます。",
    stuck.map((r) => `- \`${r.id}\` ${flat(r.title)}: ${flat(r.note) || "理由の記録なし"}`));
  section("人の承認待ち", "`npm run af-admin -- approve --request <番号> --by <名前>` で承認します。",
    approvals.map((a) => `- ${a.id}: ${a.kind}${a.task_id ? `（\`${a.task_id}\`）` : ""} ${flat(a.summary)}`));
  const total = merge.length + manual.length + stuck.length + approvals.length;
  if (!total) lines.push("待っているものはありません。");
  return { date: localDate(now), total, markdown: lines.join("\n").trimEnd() + "\n" };
}

/** 今日の分をまだ出していなくて、決めた時刻を過ぎていれば出す。出したら true。 */
export async function dailyDigest(d: Deps, now = new Date()): Promise<boolean> {
  const s = digestSettings(d.cfg);
  if (!s.enabled || now.getHours() < s.hour) return false;
  const today = localDate(now);
  const r = await d.db.query<{ last_run: Date }>("select last_run from jobs where name = 'digest'");
  const last = r.rows[0]?.last_run;
  if (last && localDate(last) === today) return false;

  const digest = await buildDigest(d, now);
  if (digest.total) {
    const dir = resolve(d.root, dockerSettings(d.cfg).worktreesDir, "_digest");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${today}.md`);
    writeFileSync(file, digest.markdown);
    d.log(`承認待ちが ${digest.total} 件あります（${file}）`);
    if (s.repo) await postToGitHub(d, s.repo, digest);
  } else {
    d.log("承認待ちはありません");
  }
  // 失敗したら記録しないので、次の回にもう一度出す
  await d.db.query(
    "insert into jobs (name, last_run) values ('digest', $1) on conflict (name) do update set last_run = excluded.last_run", [now]);
  return digest.total > 0;
}

async function postToGitHub(d: Deps, repoName: string, digest: Digest): Promise<void> {
  const repo = d.cfg.repositories.find((r) => r.name === repoName);
  if (!repo || isLocalRepo(repo) || !d.github) {
    d.log(`notify.digest.repo の ${repoName} に書けない（GitHub のリポジトリで、watcher が GitHub につながっているときだけ）`);
    return;
  }
  const { owner, name } = parseRemote(repo.remote);
  const issue = await d.github.findOpenIssue(owner, name, DIGEST_LABEL);
  if (issue) {
    await d.github.comment(owner, name, issue.number, digest.markdown);
  } else {
    await d.github.createIssue(owner, name, {
      title: "[agentflow] 承認待ちのまとめ（毎日ここにコメントします）", body: digest.markdown, labels: [DIGEST_LABEL],
    });
  }
}
