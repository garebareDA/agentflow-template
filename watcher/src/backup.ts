// DB の控え（pg_dump -Fc）。watcher の周回ごとに見て、前の控えから backup.every_hours たっていたら取る。
//   - DB のコンテナの中の pg_dump を、docker compose exec で動かす（表、権限、トリガー、関数がまとめて入る）
//   - 控えは PC の中（backup.dir）に日付つきで置き、新しい backup.keep 個を残す
//   - 中にはタスクの題や指摘などが入る（.env の値は入らない）。PC の外には出さない
//   - 戻すのは人だけ（scripts/db-restore.sh）
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { AgentflowConfig } from "../../taskdb/src/config.js";
import { expandHome } from "../../taskdb/src/repos.js";

const FILE = /^agentflow-(\d{8}-\d{6})\.dump$/;

export function backupSettings(cfg: Pick<AgentflowConfig, "backup">, root: string) {
  const b = cfg.backup ?? {};
  const base = process.platform === "darwin"
    ? join(homedir(), "Library", "Application Support", "agentflow", "backups")
    : join(homedir(), ".local", "share", "agentflow", "backups");
  return {
    enabled: b.enabled !== false,
    dir: b.dir ? expandHome(b.dir) : join(base, basename(resolve(root))),
    keep: b.keep ?? 7,
    everyHours: b.every_hours ?? 24,
  };
}

const stamp = (d: Date) => {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

/** 控えの一覧（新しい順）。 */
export function listBackups(dir: string): Array<{ file: string; path: string; at: number; bytes: number }> {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => FILE.test(f))
    .map((f) => { const p = join(dir, f); const s = statSync(p); return { file: f, path: p, at: s.mtimeMs, bytes: s.size }; })
    .sort((a, b) => b.file.localeCompare(a.file));
}

/** 取る時期か。前の控えがないか、every_hours たった。 */
export function backupDue(dir: string, everyHours: number, now = Date.now()): boolean {
  const last = listBackups(dir)[0];
  return !last || now - last.at >= everyHours * 3600_000;
}

/** 新しい keep 個を残して消す。消したファイルの名前。 */
export function pruneBackups(dir: string, keep: number): string[] {
  const old = listBackups(dir).slice(keep);
  for (const b of old) rmSync(b.path, { force: true });
  return old.map((b) => b.file);
}

export type Dumper = (root: string, out: string) => Promise<void>;

/** docker compose exec で、DB のコンテナの中の pg_dump を動かし、out に書く。 */
export const composeDump: Dumper = (root, out) => new Promise((ok, ng) => {
  const file = createWriteStream(out, { mode: 0o600 });
  const p = spawn("docker", ["compose", "exec", "-T", "db", "pg_dump", "-U", "postgres", "-d", "agentflow", "-Fc"],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  p.stdout.pipe(file);
  p.stderr.on("data", (b: Buffer) => { err = (err + b.toString()).slice(-2000); });
  p.on("error", ng);
  p.on("close", (code) => file.close(() => (code === 0 ? ok() : ng(new Error(err.trim() || `pg_dump が終了コード ${code} で失敗した`)))));
});

/** 控えを1つ取る。途中のファイルは .part に書き、終わってから名前を付ける。 */
export async function takeBackup(root: string, cfg: Pick<AgentflowConfig, "backup">, dump: Dumper = composeDump, now = new Date()):
  Promise<{ path: string; bytes: number; pruned: string[] }> {
  const s = backupSettings(cfg, root);
  mkdirSync(s.dir, { recursive: true, mode: 0o700 });
  const path = join(s.dir, `agentflow-${stamp(now)}.dump`);
  const part = `${path}.part`;
  try {
    await dump(root, part);
    if (statSync(part).size === 0) throw new Error("控えが空だった");
    renameSync(part, path);
  } catch (e) {
    rmSync(part, { force: true });
    throw e;
  }
  return { path, bytes: statSync(path).size, pruned: pruneBackups(s.dir, s.keep) };
}

/** watcher の周回から。取る時期なら取る。 */
export async function backupIfDue(d: { cfg: AgentflowConfig; root: string; log: (s: string) => void }, dump: Dumper = composeDump): Promise<boolean> {
  const s = backupSettings(d.cfg, d.root);
  if (!s.enabled || !backupDue(s.dir, s.everyHours)) return false;
  const r = await takeBackup(d.root, d.cfg, dump);
  d.log(`DB の控えを取った: ${r.path}（${Math.round(r.bytes / 1024)} KB）${r.pruned.length ? `。古いもの ${r.pruned.length} 件を消した` : ""}`);
  return true;
}
