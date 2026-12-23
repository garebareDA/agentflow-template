// レビューを頼まれている PR を GitHub から集め、レビュー用の worktree を用意する（agentflow review list / open / close）。
//   - 一覧は人の gh のログインで読む。GitHub には何も書かない
//   - worktree は <worktrees_dir>/_review/<名前>/pr-<番号>。元はレビュー用の写し（_review/_mirror/<名前>）なので、
//     人のリポジトリにも、エージェントに渡す写し（_mirror/<名前>）にも、PR のコミットやブランチは入らない
//   - 取り出すだけで、PR のコードは動かさない（フックも切る。依存パッケージの install は人が決める）
// DB は使わない。人が PC で動かす。
import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { dockerSettings, type AgentflowConfig, type RepoConfig } from "./config.js";
import { githubSlug, repoPath } from "./repos.js";

const exec = promisify(execFile);
// 人の PC で git を動かすときの守り（repos.ts と同じ）
const HARDEN = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];

export interface ReviewPr {
  slug: string;            // owner/name
  number: number;
  title: string;
  author: string;
  url: string;
  updatedAt: string;
  isDraft: boolean;
  repo: string | null;     // repositories にあれば、その名前
  worktree: string | null; // もう取り出してあれば、その場所
}

export interface Opened { path: string; sha: string; base: string; state: "created" | "updated" | "same" }

export interface ReviewOptions {
  /** git に渡す環境変数（試験で insteadOf を足す） */
  env?: NodeJS.ProcessEnv;
  /** gh の代わり（試験で差し替える） */
  gh?: (args: string[]) => Promise<string>;
}

async function runGh(args: string[]): Promise<string> {
  try {
    return (await exec("gh", args, { maxBuffer: 16 * 1024 * 1024, timeout: 30_000 })).stdout;
  } catch (e) {
    if ((e as { code?: unknown }).code === "ENOENT") throw new Error("gh がない（GitHub CLI を入れて gh auth login をする）");
    const msg = String((e as { stderr?: string }).stderr || (e as Error).message).trim().split("\n")[0];
    throw new Error(`gh で読めない: ${msg}`);
  }
}

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await exec("git", [...HARDEN, ...args], {
    cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env }, maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim();
}

const reviewDir = (root: string, cfg: AgentflowConfig) => resolve(root, dockerSettings(cfg).worktreesDir, "_review");
const mirrorPath = (root: string, cfg: AgentflowConfig, name: string) => join(reviewDir(root, cfg), "_mirror", name);
export const reviewPath = (root: string, cfg: AgentflowConfig, name: string, pr: number): string =>
  join(reviewDir(root, cfg), name, `pr-${pr}`);

/** レビューを頼まれている、開いている PR（自分のチームへの依頼も入る）。新しく動いたものから。 */
export async function listReviewPrs(root: string, cfg: AgentflowConfig, o: ReviewOptions = {}): Promise<ReviewPr[]> {
  const out = await (o.gh ?? runGh)(["search", "prs", "--review-requested=@me", "--state=open", "--sort=updated", "--limit=50",
    "--json", "number,title,repository,author,updatedAt,isDraft,url"]);
  const names = new Map<string, string>();
  for (const r of cfg.repositories) {
    const s = r.remote ? githubSlug(r.remote) : null;
    if (s) names.set(s, r.name);
  }
  return (JSON.parse(out) as Array<Record<string, any>>).map((p) => {
    const slug = String(p.repository.nameWithOwner);
    const number = Number(p.number);
    const repo = names.get(slug.toLowerCase()) ?? null;
    const path = repo ? reviewPath(root, cfg, repo, number) : null;
    return {
      slug, number, title: String(p.title), author: String(p.author?.login ?? ""), url: String(p.url),
      updatedAt: String(p.updatedAt), isDraft: p.isDraft === true, repo, worktree: path && existsSync(path) ? path : null,
    };
  });
}

function find(cfg: AgentflowConfig, name: string, pr: number): RepoConfig {
  if (!Number.isInteger(pr) || pr < 1) throw new Error("--pr には PR の番号を書く");
  const repo = cfg.repositories.find((r) => r.name === name);
  if (!repo) throw new Error(`repositories に ${name} がない（agentflow.local.yml に足して npm run af -- repos sync）`);
  if (!repo.remote || !githubSlug(repo.remote)) throw new Error(`${name} は GitHub のリポジトリではない`);
  return repo;
}

const isDirty = async (path: string, env?: NodeJS.ProcessEnv) => (await git(path, ["status", "--porcelain"], env)) !== "";

/** PR の先頭を worktree に取り出す。もうあれば新しい先頭にそろえる。手を入れた跡があれば触らない。 */
export async function openReview(root: string, cfg: AgentflowConfig, name: string, pr: number, o: ReviewOptions = {}): Promise<Opened> {
  const repo = find(cfg, name, pr);
  const human = repoPath(root, name);
  const mirror = mirrorPath(root, cfg, name);
  if (!existsSync(join(mirror, ".git"))) {
    if (!existsSync(join(human, ".git"))) throw new Error(`repositories/${name} がない（npm run af -- repos sync）`);
    mkdirSync(dirname(mirror), { recursive: true });
    await git(dirname(mirror), ["clone", "--quiet", "--no-checkout", human, mirror], o.env); // 手元から写すので速い
  }
  await git(mirror, ["remote", "set-url", "origin", repo.remote!], o.env);
  const ref = `refs/agentflow-review/${pr}`;
  await git(mirror, ["fetch", "--quiet", "origin", `+refs/pull/${pr}/head:${ref}`, "+refs/heads/*:refs/remotes/origin/*"], o.env);
  const sha = await git(mirror, ["rev-parse", ref], o.env);
  const path = reviewPath(root, cfg, name, pr);
  const done = (state: Opened["state"]): Opened => ({ path, sha, base: `origin/${repo.default_branch ?? "main"}`, state });
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    await git(mirror, ["worktree", "prune"], o.env);
    await git(mirror, ["worktree", "add", "--quiet", "--detach", path, sha], o.env);
    return done("created");
  }
  if ((await git(path, ["rev-parse", "HEAD"], o.env)) === sha) return done("same");
  if (await isDirty(path, o.env)) throw new Error(`${path} に手を入れた跡がある。PR は進んでいるが、消さないように触らなかった`);
  await git(path, ["checkout", "--quiet", "--detach", sha], o.env);
  return done("updated");
}

/** レビュー用の worktree を片付ける。手を入れた跡（git に入っていないファイルも）があれば消さない。 */
export async function closeReview(root: string, cfg: AgentflowConfig, name: string, pr: number, o: ReviewOptions = {}): Promise<string> {
  find(cfg, name, pr);
  const path = reviewPath(root, cfg, name, pr);
  if (!existsSync(path)) throw new Error(`${path} がない`);
  if (await isDirty(path, o.env)) throw new Error(`${path} に手を入れた跡がある。中を見てから自分で消す`);
  await git(mirrorPath(root, cfg, name), ["worktree", "remove", path], o.env);
  return path;
}
