// repositories/ に置くプロダクトのリポジトリを、agentflow.yml の一覧にそろえる（repos sync）。
//   - remote のあるリポジトリ: なければ clone し、あれば fetch する（人の git の認証を使う）
//   - remote のないリポジトリ: 手元だけで回すので、人が置く。なければそう伝える
//   - 一覧にないフォルダは消さず、watcher が見ないことだけ伝える
// DB は使わない。人が PC で動かす（npm run af -- repos sync）。
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { isLocalRepo, type AgentflowConfig, type RepoConfig } from "./config.js";

const exec = promisify(execFile);
// 人のリポジトリで git を動かすときの守り（watcher/src/git.ts と同じ）
const HARDEN = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];

export type RepoState =
  | "ok"              // そろっている
  | "cloned"          // いま clone した
  | "fetched"         // いま fetch した
  | "missing"         // フォルダがない
  | "not_git"         // フォルダはあるが git のリポジトリではない
  | "origin_mismatch" // origin が agentflow.yml の remote と違う
  | "no_branch"       // 既定のブランチがない
  | "error";          // git が失敗した

export interface RepoStatus {
  name: string;
  dir: string;        // テンプレートからの相対パス（repositories/<名前>）
  local: boolean;     // remote のない、手元だけのリポジトリ
  state: RepoState;
  note: string;
}

const PROBLEMS: ReadonlySet<RepoState> = new Set(["missing", "not_git", "origin_mismatch", "no_branch", "error"]);
export const isProblem = (s: RepoStatus): boolean => PROBLEMS.has(s.state);

export function repoPath(root: string, name: string): string {
  return resolve(root, "repositories", name);
}

/** GitHub の remote を owner/name（小文字）にそろえる。https と ssh の書き方の違いを同じものとして扱う。 */
export function githubSlug(url: string): string | null {
  const m = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

async function gitOut(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await exec("git", [...HARDEN, ...args], { cwd, env: { ...process.env, ...env } });
  return stdout.trim();
}

/** clone と fetch。ssh の鍵のパスフレーズなどを人が打てるよう、端末をそのまま渡す。 */
function gitLive(cwd: string, args: string[], env?: NodeJS.ProcessEnv, quiet = false): Promise<void> {
  return new Promise((ok, ng) => {
    const p = spawn("git", [...HARDEN, ...args], {
      cwd, env: { ...process.env, ...env }, stdio: quiet ? ["ignore", "ignore", "pipe"] : "inherit",
    });
    let err = "";
    p.stderr?.on("data", (b: Buffer) => { err += b.toString(); });
    p.on("error", ng);
    p.on("close", (code) => code === 0 ? ok() : ng(new Error(err.trim().split("\n").pop() || `git ${args[0]} が終了コード ${code} で失敗した`)));
  });
}

function isGitRepo(dir: string): boolean {
  return existsSync(join(dir, ".git"));
}

async function hasBranch(dir: string, branch: string): Promise<boolean> {
  try {
    await gitOut(dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

async function originUrl(dir: string): Promise<string | null> {
  // remote get-url は insteadOf を展開するので、書かれたままの値を読む
  try {
    return await gitOut(dir, ["config", "--get", "remote.origin.url"]);
  } catch {
    return null;
  }
}

export interface SyncOptions {
  /** false なら clone も fetch もせず、今の様子だけを見る（repos list と watcher の起動時） */
  network?: boolean;
  /** 書いたら、この名前のリポジトリだけ */
  only?: string[];
  /** git に渡す環境変数（試験で insteadOf を足す） */
  env?: NodeJS.ProcessEnv;
  /** clone と fetch の出力を出さない */
  quiet?: boolean;
}

/** 1つのリポジトリをそろえる。 */
export async function syncRepo(root: string, repo: RepoConfig, opts: SyncOptions = {}): Promise<RepoStatus> {
  const dir = repoPath(root, repo.name);
  const rel = join("repositories", repo.name);
  const local = isLocalRepo(repo);
  const branch = repo.default_branch ?? "main";
  const st = (state: RepoState, note: string): RepoStatus => ({ name: repo.name, dir: rel, local, state, note });
  const network = opts.network !== false;
  try {
    if (!existsSync(dir)) {
      if (local) {
        return st("missing", `手元だけのリポジトリ。${rel} に git のリポジトリを置く（試しなら scripts/local-demo-repo.sh ${repo.name}）`);
      }
      if (!network) return st("missing", "npm run af -- repos sync で clone する");
      await gitLive(resolve(root), ["clone", "--quiet", "--", repo.remote!, dir], opts.env, opts.quiet);
      if (!(await hasBranch(dir, branch))) return st("no_branch", `clone したが ${branch} がない（default_branch を書く）`);
      return st("cloned", `${repo.remote} から clone した`);
    }
    if (!statSync(dir).isDirectory() || !isGitRepo(dir)) return st("not_git", `${rel} が git のリポジトリではない`);
    if (!local) {
      const origin = await originUrl(dir);
      if (!origin) return st("origin_mismatch", `origin がない（git -C ${rel} remote add origin ${repo.remote}）`);
      if (githubSlug(origin) !== githubSlug(repo.remote!)) {
        return st("origin_mismatch", `origin が ${origin} で、agentflow.yml の ${repo.remote} と違う`);
      }
      if (network) await gitLive(dir, ["fetch", "--quiet", "--prune", "origin"], opts.env, opts.quiet);
      // GitHub のリポジトリは origin の既定ブランチから枝分かれする
      try {
        await gitOut(dir, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]);
      } catch {
        return st("no_branch", `origin/${branch} がない（default_branch を書くか、fetch する）`);
      }
      return network ? st("fetched", "fetch した") : st("ok", "そろっている");
    }
    if (!(await hasBranch(dir, branch))) return st("no_branch", `${branch} がない（default_branch を書く）`);
    return st("ok", "そろっている（手元だけ）");
  } catch (e) {
    return st("error", e instanceof Error ? e.message : String(e));
  }
}

/** agentflow.yml の一覧を順にそろえる。1つが失敗しても残りは続ける。 */
export async function syncRepos(root: string, cfg: AgentflowConfig, opts: SyncOptions = {}): Promise<RepoStatus[]> {
  const only = opts.only?.length ? new Set(opts.only) : null;
  if (only) {
    const names = new Set(cfg.repositories.map((r) => r.name));
    const unknown = [...only].filter((n) => !names.has(n));
    if (unknown.length) throw new Error(`agentflow.yml の repositories にない: ${unknown.join(", ")}`);
  }
  const out: RepoStatus[] = [];
  for (const repo of cfg.repositories) {
    if (only && !only.has(repo.name)) continue;
    out.push(await syncRepo(root, repo, opts));
  }
  return out;
}

/** repositories/ にあるが agentflow.yml にないフォルダ。消さずに知らせるだけ。 */
export function strayRepos(root: string, cfg: AgentflowConfig): string[] {
  const dir = resolve(root, "repositories");
  if (!existsSync(dir)) return [];
  const names = new Set(cfg.repositories.map((r) => r.name.toLowerCase()));
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !names.has(e.name.toLowerCase()))
    .map((e) => e.name)
    .sort();
}

/** 人に見せる一覧。 */
export function formatStatuses(list: RepoStatus[], strays: string[]): string {
  const mark = (s: RepoStatus) => (isProblem(s) ? "!!" : "ok");
  const rows = list.map((s) => `${mark(s)} ${s.name}（${s.local ? "手元だけ" : "GitHub"}）: ${s.note}`);
  if (!list.length) rows.push("agentflow.yml の repositories が空");
  for (const n of strays) rows.push(`-- repositories/${n} は agentflow.yml にないので、watcher は見ない`);
  return rows.join("\n");
}
