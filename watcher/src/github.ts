// GitHub の REST API。トークンはリポジトリごとの GitHub App の短命トークン（35）か、
// 試すときだけの個人のトークン（GITHUB_TOKEN か、PC の gh のログイン）。どれもエージェントのコンテナには渡さない。
import { execFile } from "node:child_process";
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";

const API = "https://api.github.com";

export interface TokenSource {
  token(owner: string, repo: string): Promise<string>;
}

/** 試すとき用。fine-grained の個人トークンを、製品のリポジトリだけに絞って使う。 */
export class StaticToken implements TokenSource {
  constructor(private readonly value: string) {}
  async token(): Promise<string> {
    return this.value;
  }
}

async function ghAuthToken(): Promise<string> {
  const { stdout } = await promisify(execFile)("gh", ["auth", "token", "--hostname", "github.com"], { timeout: 15_000 });
  return stdout;
}

/**
 * PC の gh のログインを使う。トークンはファイルに書かず、10分ごとに gh に聞き直す。
 * 人の全リポジトリに効くので、絞りたいときは GitHub App にする（35）。
 */
export class GhLogin implements TokenSource {
  private hit: { token: string; until: number } | null = null;
  constructor(
    private readonly read: () => Promise<string> = ghAuthToken,
    private readonly now: () => number = Date.now,
  ) {}

  async token(): Promise<string> {
    if (this.hit && this.hit.until > this.now()) return this.hit.token;
    // gh の出力や元のエラーは、トークンが混ざるかもしれないので載せない
    const token = (await this.read().catch(() => "")).trim();
    if (!token) throw new Error("gh からトークンを取れない（gh auth login がまだか、gh がない）");
    this.hit = { token, until: this.now() + 10 * 60 * 1000 };
    return token;
  }
}

/** .env の設定（GitHub App、GITHUB_TOKEN の順）を使い、なければ gh のログインを使う。gh も使えなければ null。 */
export async function findTokens(env = process.env, gh: TokenSource = new GhLogin()): Promise<TokenSource | null> {
  const set = AppTokens.fromEnv(env);
  if (set) return set;
  return gh.token("", "").then(() => gh, () => null);
}

function b64url(x: Buffer | string): string {
  return Buffer.from(x).toString("base64url");
}

/** GitHub App の JWT（RS256、10分）。 */
export function appJwt(appId: string, privateKeyPem: string, now = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
  const sign = createSign("RSA-SHA256");
  sign.update(`${header}.${payload}`);
  return `${header}.${payload}.${b64url(sign.sign(privateKeyPem))}`;
}

/**
 * リポジトリごとに、そのリポジトリだけに効く1時間のトークンを作る。
 * 切れる5分前に作り直す。
 */
export class AppTokens implements TokenSource {
  private cache = new Map<string, { token: string; expires: number }>();
  constructor(
    private readonly appId: string,
    private readonly privateKey: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  static fromEnv(env = process.env): TokenSource | null {
    if (env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY_PATH) {
      return new AppTokens(env.GITHUB_APP_ID, readFileSync(env.GITHUB_APP_PRIVATE_KEY_PATH, "utf8"));
    }
    if (env.GITHUB_TOKEN) return new StaticToken(env.GITHUB_TOKEN);
    return null;
  }

  async token(owner: string, repo: string): Promise<string> {
    const key = `${owner}/${repo}`;
    const hit = this.cache.get(key);
    if (hit && hit.expires - Date.now() > 5 * 60 * 1000) return hit.token;
    const jwt = appJwt(this.appId, this.privateKey);
    const headers = { authorization: `Bearer ${jwt}`, accept: "application/vnd.github+json" };
    const inst = await this.fetchFn(`${API}/repos/${owner}/${repo}/installation`, { headers });
    if (!inst.ok) throw new Error(`GitHub App が ${key} に入っていない（${inst.status}）`);
    const { id } = (await inst.json()) as { id: number };
    const res = await this.fetchFn(`${API}/app/installations/${id}/access_tokens`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        repositories: [repo],
        // マージに要る権限は contents:write と同じだが、watcher にはマージの処理がない。
        // マージは毎日の確認（32）でも見張る
        permissions: { contents: "write", pull_requests: "write", issues: "write", checks: "read", metadata: "read" },
      }),
    });
    if (!res.ok) throw new Error(`${key} のトークンを作れない（${res.status}）`);
    const body = (await res.json()) as { token: string; expires_at: string };
    this.cache.set(key, { token: body.token, expires: Date.parse(body.expires_at) });
    return body.token;
  }
}

export interface User { login: string; type?: string }

export interface Issue {
  number: number;
  title: string;
  body: string | null;
  user: User;
  labels: Array<{ name: string }>;
  assignees: User[];
  pull_request?: unknown;
  created_at: string;
  updated_at: string;
  state: "open" | "closed";
}

export interface Review { id: number; user: User; state: string; body: string | null; submitted_at: string }
export interface ReviewComment { id: number; user: User; body: string; path?: string; line?: number | null; created_at: string }
export interface CheckRun { name: string; status: string; conclusion: string | null; output?: { title?: string | null; summary?: string | null } }
export interface Commit { sha: string; author: User | null; commit: { message: string; author: { name: string; date: string } } }

export interface PullRequest {
  number: number;
  state: "open" | "closed";
  merged: boolean;
  merged_at: string | null;
  merged_by: { login: string } | null;
  user: { login: string };
  head: { ref: string; sha: string };
  base: { ref: string };
  html_url: string;
  node_id?: string;
  draft?: boolean;
  mergeable_state?: string;
  updated_at?: string;
}

export class GitHub {
  constructor(
    private readonly tokens: TokenSource,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async request<T>(owner: string, repo: string, method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.tokens.token(owner, repo);
    const res = await this.fetchFn(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`GitHub ${method} ${path}: ${res.status} ${await res.text()}`);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  tokenFor(owner: string, repo: string): Promise<string> {
    return this.tokens.token(owner, repo);
  }

  async findOpenPr(owner: string, repo: string, branch: string): Promise<PullRequest | null> {
    const list = await this.request<PullRequest[]>(owner, repo, "GET",
      `/repos/${owner}/${repo}/pulls?state=open&head=${owner}:${encodeURIComponent(branch)}`);
    return list[0] ?? null;
  }

  openPr(owner: string, repo: string, p: { title: string; head: string; base: string; body: string; draft?: boolean }): Promise<PullRequest> {
    return this.request(owner, repo, "POST", `/repos/${owner}/${repo}/pulls`, { ...p, draft: p.draft ?? false });
  }

  /** ドラフトとレビュー待ちの切り替え。REST にはないので GraphQL で書く。 */
  async setDraft(owner: string, repo: string, nodeId: string, draft: boolean): Promise<void> {
    const mutation = draft
      ? "mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { isDraft } } }"
      : "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }";
    const r = await this.request<{ errors?: Array<{ message: string }> }>(owner, repo, "POST", "/graphql",
      { query: mutation, variables: { id: nodeId } });
    if (r?.errors?.length) throw new Error(`GitHub GraphQL: ${r.errors.map((e) => e.message).join(" / ")}`);
  }

  getPr(owner: string, repo: string, n: number): Promise<PullRequest> {
    return this.request(owner, repo, "GET", `/repos/${owner}/${repo}/pulls/${n}`);
  }

  comment(owner: string, repo: string, n: number, body: string): Promise<unknown> {
    return this.request(owner, repo, "POST", `/repos/${owner}/${repo}/issues/${n}/comments`, { body });
  }

  addLabels(owner: string, repo: string, n: number, labels: string[]): Promise<unknown> {
    return this.request(owner, repo, "POST", `/repos/${owner}/${repo}/issues/${n}/labels`, { labels });
  }

  requestReviewers(owner: string, repo: string, n: number, reviewers: string[]): Promise<unknown> {
    return this.request(owner, repo, "POST", `/repos/${owner}/${repo}/pulls/${n}/requested_reviewers`, { reviewers });
  }

  async paged<T>(owner: string, repo: string, path: string, maxPages = 5): Promise<T[]> {
    const out: T[] = [];
    const sep = path.includes("?") ? "&" : "?";
    for (let page = 1; page <= maxPages; page++) {
      const items = await this.request<T[]>(owner, repo, "GET", `${path}${sep}per_page=100&page=${page}`);
      out.push(...items);
      if (items.length < 100) break;
    }
    return out;
  }

  listIssuesSince(owner: string, repo: string, since: string): Promise<Issue[]> {
    return this.paged(owner, repo, `/repos/${owner}/${repo}/issues?state=all&sort=updated&direction=asc&since=${encodeURIComponent(since)}`);
  }

  getIssue(owner: string, repo: string, n: number): Promise<Issue> {
    return this.request(owner, repo, "GET", `/repos/${owner}/${repo}/issues/${n}`);
  }

  createIssue(owner: string, repo: string, p: { title: string; body: string; labels?: string[] }): Promise<{ number: number; html_url: string }> {
    return this.request(owner, repo, "POST", `/repos/${owner}/${repo}/issues`, p);
  }

  /** そのラベルが付いた開いている Issue のうち、いちばん新しいもの（PR は除く）。 */
  async findOpenIssue(owner: string, repo: string, label: string): Promise<{ number: number; html_url: string } | null> {
    const list = await this.request<Array<Issue & { html_url: string }>>(owner, repo, "GET",
      `/repos/${owner}/${repo}/issues?state=open&labels=${encodeURIComponent(label)}&sort=created&direction=desc&per_page=20`);
    const i = list.find((x) => !x.pull_request);
    return i ? { number: i.number, html_url: i.html_url } : null;
  }

  listReviews(owner: string, repo: string, n: number): Promise<Review[]> {
    return this.paged(owner, repo, `/repos/${owner}/${repo}/pulls/${n}/reviews`);
  }

  listReviewComments(owner: string, repo: string, n: number): Promise<ReviewComment[]> {
    return this.paged(owner, repo, `/repos/${owner}/${repo}/pulls/${n}/comments`);
  }

  listIssueComments(owner: string, repo: string, n: number): Promise<ReviewComment[]> {
    return this.paged(owner, repo, `/repos/${owner}/${repo}/issues/${n}/comments`);
  }

  async checkRuns(owner: string, repo: string, sha: string): Promise<CheckRun[]> {
    const r = await this.request<{ check_runs: CheckRun[] }>(owner, repo, "GET",
      `/repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100`);
    return r.check_runs;
  }

  listClosedPrs(owner: string, repo: string): Promise<PullRequest[]> {
    return this.request(owner, repo, "GET", `/repos/${owner}/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=50`);
  }

  listCommitsSince(owner: string, repo: string, branch: string, since: string): Promise<Commit[]> {
    return this.paged(owner, repo, `/repos/${owner}/${repo}/commits?sha=${encodeURIComponent(branch)}&since=${encodeURIComponent(since)}`);
  }

  pullsForCommit(owner: string, repo: string, sha: string): Promise<PullRequest[]> {
    return this.request(owner, repo, "GET", `/repos/${owner}/${repo}/commits/${sha}/pulls`);
  }

  closePr(owner: string, repo: string, n: number): Promise<unknown> {
    return this.request(owner, repo, "PATCH", `/repos/${owner}/${repo}/pulls/${n}`, { state: "closed" });
  }
}
