// git の操作。タスクごとに worktree を作り、ブランチを分ける。
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// watcher が PC の上で git を動かすときの守り。エージェントは worktree と、その元の .git を
// 書けるので、そこに置かれたフックや fsmonitor、.git ファイルの差し替えで PC の上のコマンドを
// 動かされないようにする。
//   - フックと fsmonitor はいつも切る
//   - タスクの worktree では、.git ファイルを読まず、watcher が作ったときの場所を環境変数で渡す
//   - 元の .git の config と hooks は、コンテナに読み取り専用で渡す（runner.ts）
const HARDEN = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
const worktrees = new Map<string, { gitDir: string; commonDir: string }>();

/**
 * watcher が作った worktree を覚える。以後その場所の git は、この .git の場所だけを使う。
 * .git ファイルが元の .git の worktrees/ の下以外を指していたら使わない（差し替えられている）。
 */
export function registerWorktree(path: string, commonDir: string): void {
  const dotgit = readFileSync(join(path, ".git"), "utf8").trim();
  const m = /^gitdir:\s*(.+)$/.exec(dotgit);
  const gitDir = m ? resolve(path, m[1]!) : "";
  if (!m || dirname(gitDir) !== resolve(commonDir, "worktrees") || !existsSync(gitDir)) {
    throw new Error(`${path} の .git が、watcher の作った場所を指していない`);
  }
  worktrees.set(resolve(path), { gitDir, commonDir: resolve(commonDir) });
}

/** watcher が覚えている、worktree の元の .git。コンテナに渡すのはこれだけ（.git ファイルは読み直さない）。 */
export function commonDirOf(path: string): string {
  const wt = worktrees.get(resolve(path));
  if (!wt) throw new Error(`${path} は watcher が用意した worktree ではない`);
  return wt.commonDir;
}

export function gitEnvFor(cwd: string): NodeJS.ProcessEnv {
  const wt = worktrees.get(resolve(cwd));
  if (!wt) return {};
  return { GIT_DIR: wt.gitDir, GIT_COMMON_DIR: wt.commonDir, GIT_WORK_TREE: resolve(cwd) };
}

export async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await run("git", [...HARDEN, ...args], {
    cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...gitEnvFor(cwd), ...env }, maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.trim();
}

/** 終了コードで答える git（merge-base --is-ancestor など）。 */
export async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  try {
    await git(cwd, args);
    return true;
  } catch (e) {
    if ((e as { code?: unknown }).code === 1) return false;
    throw e;
  }
}

export interface Worktree {
  path: string;
  branch: string;
  baseSha: string;
}

/**
 * タスク用の worktree を用意する。新しい試行なら origin の既定ブランチから枝分かれし、
 * 改善ループでは既にある PR のブランチをそのまま使う。
 */
export async function ensureWorktree(opts: {
  repoDir: string; worktreesDir: string; repo: string; taskId: string;
  branch: string; baseBranch: string; existingBranch?: boolean; fetch?: boolean;
}): Promise<Worktree> {
  const repoDir = resolve(opts.repoDir);
  const path = resolve(opts.worktreesDir, opts.repo, opts.branch.replaceAll("/", "__"));
  if (opts.fetch !== false) await git(repoDir, ["fetch", "--quiet", "origin"]);
  const base = `origin/${opts.baseBranch}`;
  const baseSha = await git(repoDir, ["rev-parse", base]);
  if (!existsSync(path)) {
    mkdirSync(resolve(opts.worktreesDir, opts.repo), { recursive: true });
    await git(repoDir, ["worktree", "prune"]);
    if (opts.existingBranch) {
      // 改善ループ: リモートのブランチを手元に持ってくる
      await git(repoDir, ["fetch", "--quiet", "origin", `+refs/heads/${opts.branch}:refs/remotes/origin/${opts.branch}`]);
      await git(repoDir, ["worktree", "add", "-B", opts.branch, path, `origin/${opts.branch}`]);
    } else {
      await git(repoDir, ["worktree", "add", "-B", opts.branch, path, base]);
    }
  }
  registerWorktree(path, join(repoDir, ".git"));
  return { path, branch: opts.branch, baseSha };
}

/** base から変わったファイルの一覧と、足した行と消した行の合計。 */
export async function diffStat(worktree: string, baseSha: string): Promise<{ files: string[]; lines: number }> {
  const out = await git(worktree, ["diff", "--numstat", `${baseSha}...HEAD`]);
  const files: string[] = [];
  let lines = 0;
  for (const row of out.split("\n").filter(Boolean)) {
    const [add, del, file] = row.split("\t");
    if (!file) continue;
    files.push(file.includes(" => ") ? file.split(" => ").pop()!.replace(/[{}]/g, "") : file);
    lines += (Number(add) || 0) + (Number(del) || 0);
  }
  return { files, lines };
}

export async function commitsAhead(worktree: string, baseSha: string): Promise<number> {
  return Number(await git(worktree, ["rev-list", "--count", `${baseSha}..HEAD`]));
}

/** コミットされていない変更があるか（エージェントがコミットし忘れたとき）。 */
export async function isDirty(worktree: string): Promise<boolean> {
  return (await git(worktree, ["status", "--porcelain"])).length > 0;
}

export async function headSha(worktree: string): Promise<string> {
  return git(worktree, ["rev-parse", "HEAD"]);
}

/**
 * タスクのブランチだけを push する。トークンはコマンドラインに出さず、ヘッダーで渡す。
 * エージェントのコンテナはトークンを持たない（35）。
 */
export async function pushBranch(worktree: string, remoteUrl: string, branch: string, token: string): Promise<void> {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  await git(worktree, [
    "-c", `http.extraheader=AUTHORIZATION: basic ${basic}`,
    "push", "--quiet", remoteUrl, `HEAD:refs/heads/${branch}`,
  ], { GIT_CONFIG_NOSYSTEM: "1" });
}

/** 手元だけで回すとき: タスクのブランチを、人のリポジトリ（repositories/<名前>）に置く。トークンは使わない。 */
export async function pushLocal(worktree: string, humanRepo: string, branch: string): Promise<void> {
  await git(worktree, ["push", "--quiet", resolve(humanRepo), `HEAD:refs/heads/${branch}`], { GIT_CONFIG_NOSYSTEM: "1" });
}

/**
 * 作業用の写し。worktree はここから作り、エージェントには写しの .git だけを渡す。
 * 人のリポジトリ（repositories/<名前>）はコンテナに渡さないので、エージェントは人の main やブランチ、設定を動かせない。
 * 手元だけのときは origin が人のリポジトリ。GitHub と一緒のときは origin を GitHub（人のリポジトリと同じ URL）にする。
 */
export async function ensureMirror(humanRepo: string, mirrorDir: string, originUrl?: string): Promise<string> {
  const dir = resolve(mirrorDir);
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(resolve(dir, ".."), { recursive: true });
    // 人のリポジトリから写す（ネットワークを使わない）。GitHub のときは、この後 origin を付け替える
    await git(resolve(mirrorDir, ".."), ["clone", "--quiet", "--no-checkout", resolve(humanRepo), dir]);
  }
  if (originUrl && (await git(dir, ["remote", "get-url", "origin"])) !== originUrl) {
    await git(dir, ["remote", "set-url", "origin", originUrl]);
    await git(dir, ["fetch", "--quiet", "--prune", "origin"]);
  }
  return dir;
}

/** worktree の .git ファイルが、commonDir の worktrees/ の下を指しているか（読むだけで、git は動かさない）。 */
export function pointsInto(path: string, commonDir: string): boolean {
  try {
    const m = /^gitdir:\s*(.+)$/.exec(readFileSync(join(path, ".git"), "utf8").trim());
    return !!m && dirname(resolve(path, m[1]!)) === resolve(commonDir, "worktrees");
  } catch {
    return false;
  }
}

export async function removeWorktree(repoDir: string, path: string): Promise<void> {
  await git(resolve(repoDir), ["worktree", "remove", "--force", path]);
}

/** worktreesDir/<repo>/ の下にある worktree の場所の一覧。 */
export function listWorktreeDirs(worktreesDir: string, repo: string): string[] {
  const dir = resolve(worktreesDir, repo);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map((n) => join(dir, n));
}

/** git の remote から owner と name を読む（https と ssh の両方）。 */
export function parseRemote(remote: string | undefined): { owner: string; name: string; https: string } {
  if (!remote) throw new Error("remote がない（手元だけで回すリポジトリ）");
  const m = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(remote);
  if (!m) throw new Error(`GitHub の remote として読めない: ${remote}`);
  return { owner: m[1]!, name: m[2]!, https: `https://github.com/${m[1]}/${m[2]}.git` };
}
