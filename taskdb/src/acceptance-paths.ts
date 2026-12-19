// リポジトリの外に置く受け入れテストと Lean の仕様のパス（watcher/src/acceptance.ts）。
// worktree の中では .agentflow/acceptance/…、テンプレートの中では .acceptance/<タスク>/… に置く。
import { resolve } from "node:path";

/** worktree の中で、リポジトリの外に置くテストを書く場所（git に入れない）。 */
export const OUTSIDE_DIR = ".agentflow/acceptance/";
const STORE = ".acceptance";

export const isOutsidePath = (p: string) => p.startsWith(OUTSIDE_DIR);

/** テンプレートの中の、タスクごとの置き場所。 */
export const storeDir = (root: string, taskId: string) => resolve(root, STORE, taskId);
export const storeBase = (root: string) => resolve(root, STORE);

/** 置き場所の中のファイルのパス。worktree の中のパス（.agentflow/acceptance/…）から決める。 */
export function storePath(root: string, taskId: string, testPath: string): string {
  if (!isOutsidePath(testPath)) throw new Error(`${testPath} はリポジトリの外に置くテストではない`);
  const dir = storeDir(root, taskId);
  const p = resolve(dir, testPath.slice(OUTSIDE_DIR.length));
  if (!p.startsWith(dir + "/")) throw new Error(`${testPath} が置き場所の外を指している`);
  return p;
}
