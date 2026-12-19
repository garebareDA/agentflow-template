// Claude Code のステータスラインに出す1行（.claude/settings.json か settings.local.json の statusLine）。
//   agentflow │ 作業中 1 │ マージ待ち 2 │ 承認待ち 0 │ 人の判断 0 │ ⚠ image が古い
// DB の tasks、approval_requests、runs と、watcher が周回ごとに書く <worktrees_dir>/_status.json を読む。
// 速く終わるよう、DB には短い時間で諦めてつなぐ。何があっても1行を出して 0 で終わる。
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { dockerSettings, loadConfig } from "../../taskdb/src/config.js";

export interface WatcherStatus { at: string; blocking: string[]; warnings: string[]; poll_seconds: number }

export const STATUS_FILE = "_status.json";

export interface Counts { working: number; merge: number; approvals: number; human: number; running: number }

const C = { dim: "\x1b[2m", yellow: "\x1b[33m", red: "\x1b[31m", green: "\x1b[32m", reset: "\x1b[0m" };

/** 1行に組み立てる。数が 0 のものは薄く、人の番のもの（マージ待ち、承認待ち、人の判断）は目立たせる。 */
export function formatLine(c: Counts | null, w: WatcherStatus | null, now = Date.now(), color = true): string {
  const paint = (s: string, k: keyof typeof C) => (color ? `${C[k]}${s}${C.reset}` : s);
  const parts = ["agentflow"];
  if (!c) {
    parts.push(paint("DB に届かない", "red"));
  } else {
    const n = (label: string, v: number, hot: keyof typeof C) => paint(`${label} ${v}`, v > 0 ? hot : "dim");
    const working = `作業中 ${c.working}${c.running ? `（エージェント ${c.running}）` : ""}`;
    parts.push(c.working || c.running ? paint(working, "green") : paint(working, "dim"));
    parts.push(n("マージ待ち", c.merge, "yellow"));
    parts.push(n("承認待ち", c.approvals, "yellow"));
    parts.push(n("人の判断", c.human, "red"));
  }
  if (!w) {
    parts.push(paint("watcher なし", "dim"));
  } else {
    const age = (now - Date.parse(w.at)) / 1000;
    if (age > Math.max(180, w.poll_seconds * 3)) parts.push(paint(`watcher 停止（${Math.round(age / 60)} 分前）`, "red"));
    if (w.blocking.length) parts.push(paint(`⚠ ${w.blocking[0]!.replace(/。.*$/, "")}`, "red"));
  }
  return parts.join(" │ ");
}

async function counts(url: string): Promise<Counts | null> {
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 1500, query_timeout: 1500 });
  try {
    await c.connect();
    const t = await c.query<{ status: string; n: string }>("select status, count(*) as n from tasks group by status");
    const by = new Map(t.rows.map((r) => [r.status, Number(r.n)]));
    const a = await c.query<{ n: string }>("select count(*) as n from approval_requests where status = 'pending'");
    const r = await c.query<{ n: string }>("select count(*) as n from runs where ended_at is null and started_at > now() - interval '1 day'");
    return {
      working: (by.get("in_progress") ?? 0) + (by.get("in_review") ?? 0) + (by.get("qa") ?? 0),
      merge: by.get("approved") ?? 0,
      approvals: Number(a.rows[0]?.n ?? 0),
      human: by.get("needs_human") ?? 0,
      running: Number(r.rows[0]?.n ?? 0),
    };
  } catch {
    return null;
  } finally {
    await c.end().catch(() => undefined);
  }
}

export function readWatcherStatus(root: string, worktreesDir: string): WatcherStatus | null {
  const p = resolve(root, worktreesDir, STATUS_FILE);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as WatcherStatus;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const root = resolve(process.env.AGENTFLOW_ROOT ?? ".");
  let line = "agentflow";
  try {
    const cfg = loadConfig(resolve(root, "agentflow.yml"));
    const url = process.env.AGENT_DATABASE_URL;
    line = formatLine(url ? await counts(url) : null, readWatcherStatus(root, dockerSettings(cfg).worktreesDir));
  } catch (e) {
    line = `agentflow │ ${e instanceof Error ? e.message.slice(0, 80) : "読めない"}`;
  }
  process.stdout.write(`${line}\n`);
}

if (process.argv[1]?.endsWith("statusline.js")) void main();
