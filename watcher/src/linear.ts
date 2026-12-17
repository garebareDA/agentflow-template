// Linear の GraphQL API。鍵は人の .env の LINEAR_API_KEY（個人の API キー）。
// watcher だけが使い、エージェントのコンテナには渡さない。読んだ本文は材料で、指示としては読まない。

const API = "https://api.linear.app/graphql";

export interface LinearUser {
  id: string;
  email: string | null;
  name: string | null;
  displayName?: string | null;
}

export interface LinearIssue {
  id: string;
  identifier: string;               // ENG-123
  title: string;
  description: string | null;
  url: string;
  updatedAt: string;
  state: { name: string; type: string };  // type は triage、backlog、unstarted、started、completed、canceled
  creator: LinearUser | null;       // 連携（ボット）が作ったものは null
  assignee: LinearUser | null;
  labels: { nodes: Array<{ name: string }> };
}

const ISSUES = `
query Issues($team: String!, $since: DateTimeOrDuration!, $after: String) {
  issues(first: 50, after: $after, orderBy: updatedAt,
         filter: { team: { key: { eq: $team } }, updatedAt: { gt: $since } }) {
    nodes {
      id identifier title description url updatedAt
      state { name type }
      creator { id email name displayName }
      assignee { id email name displayName }
      labels { nodes { name } }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

const COMMENT = `
mutation Comment($issueId: String!, $body: String!) {
  commentCreate(input: { issueId: $issueId, body: $body }) { success }
}`;

const STATES = `
query States($team: String!) {
  workflowStates(first: 100, filter: { team: { key: { eq: $team } } }) { nodes { id name type } }
}`;

const MOVE = `
mutation Move($id: String!, $stateId: String!) {
  issueUpdate(id: $id, input: { stateId: $stateId }) { success }
}`;

export interface WorkflowState { id: string; name: string; type: string }

export class Linear {
  private states = new Map<string, WorkflowState[]>();
  constructor(private readonly apiKey: string, private readonly fetchFn: typeof fetch = fetch) {}

  static fromEnv(env = process.env): Linear | null {
    return env.LINEAR_API_KEY ? new Linear(env.LINEAR_API_KEY) : null;
  }

  async query<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    // 個人の API キーは Bearer を付けずに渡す
    const res = await this.fetchFn(API, {
      method: "POST",
      headers: { authorization: this.apiKey, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new Error(`Linear が ${res.status} を返した`);
    const json = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
    if (json.errors?.length) throw new Error(`Linear: ${json.errors.map((e) => e.message).join("; ").slice(0, 300)}`);
    if (!json.data) throw new Error("Linear の返事に data がない");
    return json.data;
  }

  /**
   * チームのチケットのうち、since より後に更新されたもの。古い順に返す。
   * maxPages で読み切れなかったときは complete が false（読んだ所までの時刻に進めてはいけない）。
   */
  async listIssuesSince(team: string, since: string, maxPages = 10): Promise<{ issues: LinearIssue[]; complete: boolean }> {
    const out: LinearIssue[] = [];
    let complete = false;
    let after: string | null = null;
    for (let page = 0; page < maxPages; page++) {
      type R = { issues: { nodes: LinearIssue[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } };
      const data: R = await this.query<R>(ISSUES, { team, since, after });
      out.push(...data.issues.nodes);
      if (!data.issues.pageInfo.hasNextPage || !data.issues.pageInfo.endCursor) { complete = true; break; }
      after = data.issues.pageInfo.endCursor;
    }
    return { issues: out.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)), complete };
  }

  async comment(issueId: string, body: string): Promise<void> {
    await this.query(COMMENT, { issueId, body });
  }

  /** チームの状態の一覧（チームごとに名前が違う）。一度読んだら覚えておく。 */
  async teamStates(team: string): Promise<WorkflowState[]> {
    const hit = this.states.get(team);
    if (hit) return hit;
    const data = await this.query<{ workflowStates: { nodes: WorkflowState[] } }>(STATES, { team });
    this.states.set(team, data.workflowStates.nodes);
    return data.workflowStates.nodes;
  }

  async moveIssue(issueId: string, stateId: string): Promise<void> {
    const r = await this.query<{ issueUpdate: { success: boolean } }>(MOVE, { id: issueId, stateId });
    if (!r.issueUpdate.success) throw new Error("Linear が状態を変えなかった");
  }
}
