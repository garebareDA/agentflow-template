// PC の通知で人を呼ぶ（notify.via に desktop を書いたとき）。
//   - タスクが approved か needs_human になった、承認待ちが増えた、動かす前の確かめで止まった、のときに出す
//   - Mac は osascript、Linux は notify-send。どちらもなければ何もしない
//   - 文はコマンドの引数で渡し、スクリプトの中に埋め込まない（タスクの題などを指示として読ませない）
import { spawn } from "node:child_process";
import type pg from "pg";
import type { AgentflowConfig } from "../../taskdb/src/config.js";

export type Notifier = (title: string, body: string) => void;

export function desktopEnabled(cfg: AgentflowConfig): boolean {
  return (cfg.notify?.via ?? []).includes("desktop");
}

/** osascript か notify-send に渡す引数。文は argv で渡す。 */
export function desktopCommand(platform: NodeJS.Platform, title: string, body: string): [string, string[]] | null {
  const t = title.slice(0, 100);
  const b = body.replace(/\s+/g, " ").slice(0, 300);
  if (platform === "darwin") {
    return ["osascript", ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", t, b]];
  }
  if (platform === "linux") return ["notify-send", ["--app-name=agentflow", t, b]];
  return null;
}

export const systemNotifier: Notifier = (title, body) => {
  const cmd = desktopCommand(process.platform, title, body);
  if (!cmd) return;
  try {
    const child = spawn(cmd[0], cmd[1], { stdio: "ignore" });
    child.on("error", () => undefined);
  } catch {
    // 通知が出せなくても止めない
  }
};

interface Seen { at: Date | null; requests: number; preflight: string }

/** 周回ごとに、前の周回から後の出来事を通知にする。始めの周回は今の時刻から数える（昔の分は出さない）。 */
export class DesktopWatch {
  private seen: Seen = { at: null, requests: 0, preflight: "" };
  constructor(private readonly notify: Notifier = systemNotifier) {}

  async check(db: pg.Pool, blocking: string[]): Promise<number> {
    let sent = 0;
    const now = (await db.query<{ now: Date }>("select now() as now")).rows[0]!.now;
    const since = this.seen.at;
    this.seen.at = now;

    const pre = blocking.join("\n");
    if (pre && pre !== this.seen.preflight) {
      this.notify("agentflow: 止まっている", blocking[0]!);
      sent++;
    }
    this.seen.preflight = pre;

    if (!since) {
      this.seen.requests = await this.maxRequest(db);
      return sent;
    }
    const ev = await db.query<{ task_id: string; to_status: string; title: string; note: string | null }>(
      `select e.task_id, e.to_status, t.title, e.note from task_events e join tasks t on t.id = e.task_id
        where e.at > $1 and e.at <= $2 and e.to_status in ('approved', 'needs_human') order by e.at`, [since, now]);
    for (const e of ev.rows.slice(0, 5)) {
      const what = e.to_status === "approved" ? "approved: 中身を見てマージしてください" : `人の判断待ち: ${e.note ?? ""}`;
      this.notify(`agentflow: ${e.title}`, `${e.task_id} ${what}`);
      sent++;
    }
    if (ev.rows.length > 5) { this.notify("agentflow", `ほか ${ev.rows.length - 5} 件。agentflow-admin queue で見る`); sent++; }

    const req = await db.query<{ id: string; kind: string; summary: string }>(
      "select id, kind, summary from approval_requests where id > $1 and status = 'pending' order by id", [this.seen.requests]);
    if (req.rows.length) {
      const first = req.rows[0]!;
      this.notify("agentflow: 承認待ち", req.rows.length === 1
        ? `${first.kind}: ${first.summary}`
        : `${req.rows.length} 件（${[...new Set(req.rows.map((r) => r.kind))].join(", ")}）。agentflow-admin queue で見る`);
      sent++;
      this.seen.requests = Number(req.rows[req.rows.length - 1]!.id);
    }
    return sent;
  }

  private async maxRequest(db: pg.Pool): Promise<number> {
    const r = await db.query<{ m: string | null }>("select max(id) as m from approval_requests");
    return Number(r.rows[0]?.m ?? 0);
  }
}
