// git の操作。タスクごとに worktree を作り、ブランチを分ける。
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await run("git", args, {
    cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env }, maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.trim();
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
    if (opts.existingBranch) {
      // 改善ループ: リモートのブランチを手元に持ってくる
      await git(repoDir, ["fetch", "--quiet", "origin", `+refs/heads/${opts.branch}:refs/remotes/origin/${opts.branch}`]);
      await git(repoDir, ["worktree", "add", "-B", opts.branch, path, `origin/${opts.branch}`]);
    } else {
      await git(repoDir, ["worktree", "add", "-B", opts.branch, path, base]);
    }
  }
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
export function parseRemote(remote: string): { owner: string; name: string; https: string } {
  const m = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(remote);
  if (!m) throw new Error(`GitHub の remote として読めない: ${remote}`);
  return { owner: m[1]!, name: m[2]!, https: `https://github.com/${m[1]}/${m[2]}.git` };
}
