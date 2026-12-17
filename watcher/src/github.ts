// GitHub の REST API。トークンはリポジトリごとの GitHub App の短命トークン（35）か、
// 試すときだけの個人のトークン（GITHUB_TOKEN）。どちらもエージェントのコンテナには渡さない。
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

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

  openPr(owner: string, repo: string, p: { title: string; head: string; base: string; body: string }): Promise<PullRequest> {
    return this.request(owner, repo, "POST", `/repos/${owner}/${repo}/pulls`, { ...p, draft: false });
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
}
