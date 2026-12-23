// 受け入れテストと Lean の仕様の置き場所（19、31）。
//   - リポジトリのルール（main の版）に書く場所が決まっていれば、テストを書く役はそこに書いてコミットする
//   - 決まっていなければ、worktree の .agentflow/acceptance/ に書く。ここは git に入れない（info/exclude）
//     watcher が書き終わったものをテンプレートの .acceptance/<タスク>/ に移し、人はそこを見て承認する
//   - 書く役、QA、proof の確認の前に、watcher が .acceptance/<タスク>/ から worktree へ写す
//   - タスクが released になったら .acceptance/<タスク>/ を消す（sweepAcceptance）。
//     手元だけのリポジトリ（remote なし）にはリリースの流れがないので、merged で消す
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Deps } from "./build.js";
import { commonDirOf } from "./git.js";

import { isLocalRepo, type AgentflowConfig } from "../../taskdb/src/config.js";
import { OUTSIDE_DIR, isOutsidePath, storeBase, storeDir, storePath } from "../../taskdb/src/acceptance-paths.js";

export { OUTSIDE_DIR, isOutsidePath, storeDir, storePath };
const EXCLUDE = "/.agentflow/";

/** .agentflow/ を git に入れないようにする（worktree の共通の info/exclude）。 */
export function excludeOutside(wtPath: string): void {
  const file = join(commonDirOf(wtPath), "info", "exclude");
  mkdirSync(dirname(file), { recursive: true });
  const cur = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (!cur.split("\n").includes(EXCLUDE)) appendFileSync(file, `${cur && !cur.endsWith("\n") ? "\n" : ""}${EXCLUDE}\n`);
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const s = statSync(p);
    if (s.isDirectory()) out.push(...walk(p));
    else if (s.isFile()) out.push(p);
  }
  return out;
}

/** worktree の .agentflow/acceptance/ にあるファイル（worktree からのパス）。 */
export function outsideFiles(wtPath: string): string[] {
  return walk(join(wtPath, OUTSIDE_DIR)).map((p) => relative(wtPath, p)).sort();
}

/** テストを書く役が書いたものを、置き場所に移す（前のものは消す）。 */
export function collectOutside(root: string, taskId: string, wtPath: string): string[] {
  const files = outsideFiles(wtPath);
  const dest = storeDir(root, taskId);
  rmSync(dest, { recursive: true, force: true });
  if (!files.length) return [];
  mkdirSync(dest, { recursive: true });
  cpSync(join(wtPath, OUTSIDE_DIR), dest, { recursive: true });
  return files;
}

/**
 * 置き場所のファイルを worktree に写す。前から worktree にあったもの（書く役が変えたかもしれない）は消してから写す。
 * 置き場所がなければ何もしない。
 */
export function materializeOutside(root: string, taskId: string, wtPath: string): boolean {
  const src = storeDir(root, taskId);
  excludeOutside(wtPath);
  rmSync(join(wtPath, OUTSIDE_DIR), { recursive: true, force: true });
  if (!existsSync(src)) return false;
  mkdirSync(join(wtPath, OUTSIDE_DIR), { recursive: true });
  cpSync(src, join(wtPath, OUTSIDE_DIR), { recursive: true });
  return true;
}

/** released になったタスクと、DB にないタスクの置き場所を消す。 */
/** 置き場所を消してよいか。DB にないタスク、released、closed、手元だけのリポジトリの merged。 */
export function sweepable(task: { status: string; repo: string } | undefined, cfg: Pick<AgentflowConfig, "repositories">): boolean {
  if (!task) return true;
  if (task.status === "released" || task.status === "closed") return true;
  if (task.status !== "merged") return false;
  const repo = cfg.repositories.find((r) => r.name === task.repo);
  return !!repo && isLocalRepo(repo);
}

export async function sweepAcceptance(d: Pick<Deps, "db" | "root" | "log" | "cfg">): Promise<string[]> {
  const base = storeBase(d.root);
  if (!existsSync(base)) return [];
  const done: string[] = [];
  for (const id of readdirSync(base)) {
    const r = await d.db.query<{ status: string; repo: string }>("select status, repo from tasks where id = $1", [id]);
    if (!sweepable(r.rows[0], d.cfg)) continue;
    rmSync(join(base, id), { recursive: true, force: true });
    done.push(id);
  }
  if (done.length) d.log(`リポジトリの外に置いたテストを片付けた: ${done.join(", ")}`);
  return done;
}
