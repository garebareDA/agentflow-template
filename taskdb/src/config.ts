// agentflow.yml を読み、値を確かめる。
// マージだけは設定で変えられない（merge.by は human しか受け付けない）。
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { parseCron } from "./cron.js";

export type ExecMode = "local" | "cloud";

export interface RepoConfig {
  name: string;
  remote?: string;           // 書かないと、手元だけで回す（push も PR もしない）
  /** すでに clone してある場所（絶対パスか ~/）。書くと repos sync が repositories/<名前> にシンボリックリンクを作る */
  path?: string;
  stack: string;
  watch?: boolean;
  default_branch?: string;   // 既定は main
  /** エージェントのコンテナの /tools に、読み取り専用で重ねる image（コンパイラなど）。PC の Docker にあるものだけ */
  tools_image?: string;
  /** QA のしかた。browser なら、コンテナの QA の後に PC の Chrome（Claude in Chrome）でも確かめる（Web アプリ向け） */
  qa?: {
    mode?: "container" | "browser";
    start?: string;          // 開発用サーバーを起こすコマンド（コンテナの中で動かす）
    port?: number;           // サーバーが聞くポート。PC の 127.0.0.1 の同じポートだけに見せる
    path?: string;           // 最初に開くパス
  };
  /** 手元だけのときの CI（remote のないリポジトリだけ）。コンテナの中で、ネットワークなしに順に動かす */
  ci?: {
    commands: string[];      // 例: ["npm test"]。どれかが失敗したら、指摘として書いた役に戻す
    install?: string;        // 依存パッケージを入れるコマンド。パッケージの置き場だけに出られるネットワークで動かす
    image?: string;          // 既定は execution.local.docker.image
    timeout_minutes?: number; // コマンド1つの上限（既定 20）
  };
}

export interface AgentflowConfig {
  repositories: RepoConfig[];
  claim: {
    enabled: boolean;
    lease_minutes: number;
    heartbeat_minutes: number;
    max_parallel_tasks: number;
    humans: { sync_github_assignees: boolean; stale_days: number };
  };
  acceptance: {
    required: boolean;
    formats: string[];
    keep_original: boolean;
    vague_needs_human: boolean;
    agent_added_required: boolean;
    tests_must_fail_on_main: boolean;
    /** test の条件があるタスクは、ビルダーの前にテストを書く役を動かす（既定は true） */
    test_writer?: boolean;
  };
  qa: {
    enabled: boolean;
    checks: string[];
    e2e: boolean;
    /** Chrome の QA で PC の Claude Code を動かすときの設定（書かなければ既定値） */
    browser?: {
      claude?: string;
      model?: string;
      timeout_seconds?: number;
      ready_seconds?: number;
      image?: string;
      forward_image?: string;
      outside_network?: string;
    };
  };
  review: { separate_reviewer: boolean; min_approvals: number; reviewer_model: string };
  improve: { enabled: boolean; max_rounds: number; fix: string[]; refactor_scope: string };
  review_response: {
    enabled: boolean;
    allowed_reviewers: string[];
    /** コメントだけを読む人の GitHub ID。呼びかけ（@agent）を含むものだけ読む。マージしてよい人には入らない */
    comment_from?: string[];
    max_rounds_per_pr: number;
    reply_on_github: boolean;
    resolve_threads: boolean;
  };
  merge: {
    by: "human"; notify_when: string; max_diff_lines: number; audit_bot_merges: string;
    /** 改善ループ（CI、レビュー、QA、直し）が終わって approved になるまで、PR をドラフトにしておく（既定 true） */
    draft_until_approved?: boolean;
  };
  protected_paths: string[];
  dependencies: { require_human: boolean; install_scripts: boolean; files: string[] };
  database: { agent_role: string; human_role: string };
  memory: {
    enabled: boolean;
    require_approval: boolean;
    global_requires_human: boolean;
    external_source_auto_activate: boolean;
    scopes: string[];
    search: "fulltext";      // mem search と mem_search の探し方。タスクに使うメモリは、エージェントが一覧から選んで読む
    max_tokens_per_task: number;
    expire_days: number | null;
  };
  gates: Record<string, string>;
  approvals: { digest: string; human_required: string[] };
  limits: {
    enabled: boolean;
    max_attempts: number;
    max_runs_per_task: number;
    daily_max_runs: number;
    max_cost_usd_per_task: number | null;
    daily_budget_usd: number | null;
  };
  notify: {
    via: string[];
    /** 承認待ちを1日1回まとめる。false で止める。hour は PC の時刻（既定 9）、repo は GitHub に出すときのリポジトリ */
    digest?: false | { hour?: number; repo?: string };
  };
  /** Linear を MCP 経由で読むときの Claude Code の設定（linear_issue トリガーを使うときだけ。書かなければ既定値） */
  linear?: {
    claude?: string;            // Claude Code のコマンド（既定 claude）
    read_server?: string;       // 読み取り専用の Linear MCP の名前（既定 linear-readonly）
    write_server?: string;      // 書ける Linear MCP の名前（既定 linear）
    write_tools?: string[];     // 書くときに使わせる道具
    model?: string;
    timeout_seconds?: number;
  };
  triggers: Array<{ type: string; [k: string]: unknown }>;
  trigger_policy: {
    allowed_actors: string[];
    ignore_actors: string[];
    max_task_depth: number;
    max_tasks_per_hour: number;
  };
  execution: {
    default: ExecMode;
    repos: Record<string, ExecMode>;
    cloud: {
      provider?: "docker-host";   // cloud のランナー。人が用意したサーバーの Docker で動かす（README）
      docker_host?: string;       // ssh://user@host
      image?: string;             // サーバーのイメージ（書かなければ local.docker.image と同じ名前）
      environment: string;
      network: string;
      require_branch_protection: boolean;
      allow_bundle_upload: boolean;
      auto_fix: boolean;
      max_parallel_sessions: number;
      max_session_minutes: number;
    };
    local: {
      network: "limited" | "none";
      runner: "dry-run" | "docker";
      max_run_minutes?: number;
      worktrees_dir?: string;
      docker?: {
        image?: string;
        internal_network?: string;
        proxy_url?: string;
        packages_network?: string;    // 手元の CI で依存パッケージを入れるときのネットワーク
        packages_proxy_url?: string;  // その出口（パッケージの置き場だけ通す）
        memory?: string;
        cpus?: string;
      };
    };
  };
  watcher: { poll_seconds: number; bot_logins: string[] };
  /** 受け入れ条件のないタスクを、プランナーが条件つきの小さなタスクに分ける（書かなければ動かない） */
  planner?: { enabled?: boolean };
  /** DB の控え（pg_dump）。watcher が every_hours ごとに dir に取り、新しい keep 個を残す（書かなければ既定値） */
  backup?: {
    enabled?: boolean;
    dir?: string;               // 既定は ~/Library/Application Support/agentflow/backups/<フォルダ名>（Mac）
    keep?: number;              // 残す数（既定 7）
    every_hours?: number;       // 何時間ごとに取るか（既定 24）
  };
  /** proof の条件（Lean の証明）を QA の前に確かめるときの設定（書かなければ既定値） */
  proof?: {
    build?: string;             // 先に動かすコマンド（既定 lake build）
    allowed_axioms?: string[];  // 証明に使ってよい axiom（既定は Lean の標準の3つ）
    image?: string;             // 既定は execution.local.docker.image（Lean を入れて作ったもの）
    timeout_minutes?: number;   // コマンド1つの上限（既定 20）
  };
}

export class ConfigError extends Error {}

const TRIGGER_TYPES = new Set([
  "task_created",
  "github_issue",
  "issue_comment",
  "linear_issue",
  "pr_review",
  "file_change",
  "schedule",
]);

/** 設定の中身を確かめる。問題があれば ConfigError を投げる。 */
export function validateConfig(raw: unknown): AgentflowConfig {
  if (typeof raw !== "object" || raw === null) throw new ConfigError("agentflow.yml が空か、形が違う");
  const c = raw as AgentflowConfig;
  const problems: string[] = [];

  if (c.acceptance?.test_writer !== undefined && typeof c.acceptance.test_writer !== "boolean") {
    problems.push("acceptance.test_writer は true か false");
  }
  if (c.merge?.draft_until_approved !== undefined && typeof c.merge.draft_until_approved !== "boolean") {
    problems.push("merge.draft_until_approved は true か false");
  }
  const from = (raw as { review_response?: { comment_from?: unknown } }).review_response?.comment_from;
  if (from !== undefined && (!Array.isArray(from) || from.some((x) => typeof x !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(x)))) {
    problems.push("review_response.comment_from は GitHub ID の一覧（全員という書き方はない）");
  }
  if (c.planner !== undefined && c.planner !== null && (typeof c.planner !== "object" ||
      (c.planner.enabled !== undefined && typeof c.planner.enabled !== "boolean"))) {
    problems.push("planner.enabled は true か false");
  }
  if (c.proof !== undefined && c.proof !== null) {
    const pf = c.proof as Record<string, unknown>;
    if (typeof pf !== "object") problems.push("proof は build、allowed_axioms などを並べる");
    else {
      if (pf.build !== undefined && (typeof pf.build !== "string" || !pf.build.trim())) problems.push("proof.build はコマンドの文");
      if (pf.allowed_axioms !== undefined && (!Array.isArray(pf.allowed_axioms) ||
          !pf.allowed_axioms.every((x) => typeof x === "string" && /^[A-Za-z_][A-Za-z0-9_.']*$/.test(x)))) {
        problems.push("proof.allowed_axioms は axiom の名前の一覧（例: [propext, Classical.choice, Quot.sound]）");
      }
      if (pf.allowed_axioms && (pf.allowed_axioms as string[]).includes("sorryAx")) problems.push("proof.allowed_axioms に sorryAx は入れられない");
      if (pf.timeout_minutes !== undefined && (!Number.isInteger(pf.timeout_minutes) || (pf.timeout_minutes as number) < 1)) {
        problems.push("proof.timeout_minutes は 1 以上の整数");
      }
    }
  }
  for (const v of c.notify?.via ?? []) {
    if (!["github", "desktop"].includes(v)) problems.push(`notify.via は github か desktop: ${v}`);
  }
  if (c.backup !== undefined && c.backup !== null) {
    const b = c.backup as Record<string, unknown>;
    if (b.enabled !== undefined && typeof b.enabled !== "boolean") problems.push("backup.enabled は true か false");
    if (b.dir !== undefined && (typeof b.dir !== "string" || !/^(\/|~\/)/.test(b.dir))) problems.push("backup.dir は絶対パスか ~/ で始まるパス");
    if (b.keep !== undefined && (!Number.isInteger(b.keep) || (b.keep as number) < 1)) problems.push("backup.keep は 1 以上の整数");
    if (b.every_hours !== undefined && (typeof b.every_hours !== "number" || (b.every_hours as number) < 1)) problems.push("backup.every_hours は 1 以上");
  }
  if (c.merge?.by !== "human") problems.push("merge.by は human しか受け付けない（エージェントはマージしない）");
  if (!Array.isArray(c.repositories)) problems.push("repositories は一覧にする（空でもよい）");
  for (const r of c.repositories ?? []) {
    if (!r.name || !/^[a-z0-9][a-z0-9._-]*$/i.test(r.name)) problems.push(`repositories の name が不正: ${r.name}`);
    if (r.remote !== undefined && !/github\.com[:/][^/]+\/[^/]+/.test(r.remote)) {
      problems.push(`repositories.${r.name} の remote は GitHub のもの（手元だけで回すなら remote を書かない）`);
    }
    if (r.path !== undefined && (typeof r.path !== "string" || !/^(\/|~\/)/.test(r.path) || /[\n\0]/.test(r.path))) {
      problems.push(`repositories.${r.name}.path は絶対パスか ~/ で始まるパス`);
    }
    // docker の --mount の値に入るので、「,」などで別の指定を足せない名前だけにする
    if (r.tools_image !== undefined && (typeof r.tools_image !== "string" || !/^[a-z0-9][a-z0-9._\/:@-]*$/i.test(r.tools_image))) {
      problems.push(`repositories.${r.name}.tools_image は image の名前にする`);
    }
    if (r.qa !== undefined) {
      const q = r.qa as Record<string, unknown>;
      if (!["container", "browser", undefined].includes(q.mode as string | undefined)) problems.push(`repositories.${r.name}.qa.mode は container か browser`);
      if (q.mode === "browser") {
        if (typeof q.start !== "string" || !q.start.trim()) problems.push(`repositories.${r.name}.qa.start に開発用サーバーを起こすコマンドを書く`);
        if (!Number.isInteger(q.port) || (q.port as number) < 1024 || (q.port as number) > 65535) problems.push(`repositories.${r.name}.qa.port は 1024 から 65535 のポート`);
        if (q.path !== undefined && (typeof q.path !== "string" || !/^\/[^\s]*$/.test(q.path) || q.path.startsWith("//"))) problems.push(`repositories.${r.name}.qa.path は / で始まるパス`);
      }
    }
    if (r.default_branch !== undefined && (typeof r.default_branch !== "string" || !/^[A-Za-z0-9._/-]+$/.test(r.default_branch) || r.default_branch.startsWith("-"))) {
      problems.push(`repositories.${r.name}.default_branch はブランチの名前にする`);
    }
    if (r.ci !== undefined) problems.push(...ciProblems(r));
  }
  // repositories/<名前> と .worktrees/<名前> に置くので、名前は重ねない。Mac の既定は大文字と小文字を区別しないので、それも重なりとみる
  const seen = new Map<string, string>();
  for (const r of c.repositories ?? []) {
    if (typeof r.name !== "string") continue;
    const key = r.name.toLowerCase();
    const prev = seen.get(key);
    if (prev !== undefined) problems.push(`repositories の name が重なっている: ${prev} と ${r.name}（大文字と小文字だけの違いも重なる）`);
    else seen.set(key, r.name);
  }
  const repoNames = new Set((c.repositories ?? []).map((r) => r.name));
  const triggerNames = new Set<string>();
  for (const t of c.triggers ?? []) {
    if (!TRIGGER_TYPES.has(t.type)) problems.push(`知らないトリガー: ${t.type}`);
    if (t.type === "schedule" || t.type === "file_change") {
      const w = t.type;
      if (typeof t.name !== "string" || !/^[a-z0-9][a-z0-9_-]*$/i.test(t.name)) problems.push(`${w} の name は英数字、_、- の名前にする（何を覚えるかの鍵）`);
      else if (triggerNames.has(t.name)) problems.push(`schedule と file_change の name が重なっている: ${t.name}`);
      else triggerNames.add(t.name);
      if (!(c.repositories ?? []).some((r) => r.name === t.repo)) problems.push(`${w} の repo は repositories にある名前にする: ${String(t.repo)}`);
      if (typeof t.title !== "string" || !t.title.trim()) problems.push(`${w} の title にタスクの題を書く`);
      if (t.body !== undefined && typeof t.body !== "string") problems.push(`${w} の body は文にする`);
      if (t.criteria !== undefined && (!Array.isArray(t.criteria) || t.criteria.some((x) => typeof x !== "string" || !x.trim()))) problems.push(`${w} の criteria は受け入れ条件の文の一覧にする`);
      if (t.priority !== undefined && ![1, 2, 3].includes(t.priority as number)) problems.push(`${w} の priority は 1、2、3 のどれか`);
      if (t.skip_if_open !== undefined && typeof t.skip_if_open !== "boolean") problems.push(`${w} の skip_if_open は true か false`);
    }
    if (t.type === "schedule") {
      try { parseCron(String(t.cron ?? "")); } catch (e) { problems.push(`schedule の cron: ${e instanceof Error ? e.message : e}`); }
    }
    if (t.type === "file_change") {
      const ok = (x: unknown) => typeof x === "string" && x.length > 0 && !x.startsWith("/") && !x.startsWith(":") && !x.startsWith("-")
        && !x.split("/").includes("..");
      if (!Array.isArray(t.paths) || !t.paths.length || !t.paths.every(ok)) problems.push("file_change の paths は、リポジトリの中のパスの一覧にする（/ や .. や : で始めない）");
      if (t.branch !== undefined && (typeof t.branch !== "string" || !/^[A-Za-z0-9._/-]+$/.test(t.branch) || t.branch.startsWith("-"))) problems.push("file_change の branch はブランチの名前にする");
    }
    if (t.type === "github_issue" && t.repos !== undefined && t.repos !== "all") {
      if (!Array.isArray(t.repos) || !t.repos.length || t.repos.some((x) => typeof x !== "string")) problems.push("github_issue の repos は all か、repositories にある名前の一覧にする");
      else for (const x of t.repos as string[]) {
        const r = (c.repositories ?? []).find((y) => y.name === x);
        if (!r) problems.push(`github_issue の repos は repositories にある名前にする: ${x}`);
        else if (!r.remote) problems.push(`github_issue の repos に手元だけのリポジトリは書けない（remote がない）: ${x}`);
      }
    }
    if (t.type === "linear_issue") {
      const email = (x: unknown) => typeof x === "string" && /^[^@\s]+@[^@\s]+$/.test(x);
      if (typeof t.team !== "string" || !/^[A-Z0-9]+$/i.test(t.team)) problems.push("linear_issue の team は Linear のチームのキー（ENG など）");
      if (!(c.repositories ?? []).some((r) => r.name === t.repo)) problems.push(`linear_issue の repo は repositories にある名前にする: ${String(t.repo)}`);
      if (t.assignee !== undefined) problems.push("linear_issue の assignee は書かない（Linear の MCP にログインした自分に付いたチケットだけを取り込む）");
      if (t.poll_minutes !== undefined && (typeof t.poll_minutes !== "number" || t.poll_minutes < 0)) problems.push("linear_issue の poll_minutes は 0 以上の数");
      const pick = (t.pick ?? {}) as Record<string, unknown>;
      for (const k of ["states", "labels", "creators"]) {
        const v = pick[k];
        if (v !== undefined && (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x))) problems.push(`linear_issue の pick.${k} は文字の一覧にする`);
      }
      if (Array.isArray(pick.creators) && pick.creators.some((x) => !email(x))) problems.push("linear_issue の pick.creators はメールアドレスの一覧にする");
      const rc = t.review_comments as unknown;
      if (rc !== undefined && rc !== false) {
        const o = (rc ?? null) as Record<string, unknown> | null;
        if (!o || typeof o !== "object" || Array.isArray(o)) problems.push("linear_issue の review_comments は false か、from と mention の表にする");
        else {
          if (o.from !== undefined && (!Array.isArray(o.from) || o.from.some((x) => x !== "me" && !email(x)))) problems.push("linear_issue の review_comments.from は me かメールアドレスの一覧にする");
          if (o.mention !== undefined && (typeof o.mention !== "string" || o.mention.length > 50)) problems.push("linear_issue の review_comments.mention は短い文字にする（空なら呼びかけなしで読む）");
        }
      }
      const wb = (t.write_back ?? {}) as Record<string, unknown>;
      for (const [k, v] of Object.entries(wb)) {
        if (!["in_progress", "in_review", "done"].includes(k)) problems.push(`linear_issue の write_back に知らない段階: ${k}（in_progress、in_review、done）`);
        else if (typeof v !== "string" || !v) problems.push(`linear_issue の write_back.${k} は、チームの状態の名前にする`);
      }
    }
  }
  if (c.linear !== undefined) {
    const l = c.linear as Record<string, unknown>;
    const name = (x: unknown) => typeof x === "string" && /^[A-Za-z0-9_-]+$/.test(x);
    for (const k of ["read_server", "write_server"]) if (l[k] !== undefined && !name(l[k])) problems.push(`linear.${k} は MCP を足したときの名前（英数字、_、-）`);
    if (l.write_tools !== undefined && (!Array.isArray(l.write_tools) || !l.write_tools.every(name))) problems.push("linear.write_tools は道具の名前の一覧");
    if (l.read_server !== undefined && l.read_server === l.write_server) problems.push("linear.read_server と write_server は別の MCP にする（読む方は読み取り専用）");
    if (l.timeout_seconds !== undefined && (typeof l.timeout_seconds !== "number" || l.timeout_seconds <= 0)) problems.push("linear.timeout_seconds は正の数");
    if (l.claude !== undefined && (typeof l.claude !== "string" || !l.claude)) problems.push("linear.claude は Claude Code のコマンド");
  }
  const dg = c.notify?.digest as unknown;
  if (dg !== undefined && dg !== false) {
    if (typeof dg !== "object" || dg === null) problems.push("notify.digest は false か、hour と repo を書いた形にする");
    else {
      const o = dg as Record<string, unknown>;
      if (o.hour !== undefined && (!Number.isInteger(o.hour) || (o.hour as number) < 0 || (o.hour as number) > 23)) problems.push("notify.digest.hour は 0 から 23 の時");
      if (o.repo !== undefined) {
        const r = (c.repositories ?? []).find((x) => x.name === o.repo);
        if (!r || !r.remote) problems.push("notify.digest.repo は、repositories にある GitHub のリポジトリの名前にする");
      }
    }
  }
  const ports = (c.repositories ?? []).filter((r) => r.qa?.mode === "browser").map((r) => r.qa!.port);
  if (new Set(ports).size !== ports.length) problems.push("qa.mode: browser のリポジトリは、別々のポートにする");
  const qb = (c.qa?.browser ?? {}) as Record<string, unknown>;
  for (const k of ["timeout_seconds", "ready_seconds"]) {
    if (qb[k] !== undefined && (typeof qb[k] !== "number" || (qb[k] as number) <= 0)) problems.push(`qa.browser.${k} は正の数`);
  }
  if ((c.trigger_policy?.allowed_actors ?? []).length === 0) {
    problems.push("trigger_policy.allowed_actors に自分の GitHub ID を入れる");
  }
  for (const p of ["agentflow.yml", "AGENTS.md", ".claude/", "tests/acceptance/", "taskdb/migrations/", ".github/workflows/"]) {
    if (!(c.protected_paths ?? []).includes(p)) problems.push(`protected_paths に ${p} が要る`);
  }
  if (c.dependencies?.install_scripts !== false) problems.push("dependencies.install_scripts は false にする");
  if (c.limits?.enabled && (c.limits.max_attempts ?? 0) < 1) problems.push("limits.max_attempts は 1 以上");
  if (c.claim && c.claim.heartbeat_minutes >= c.claim.lease_minutes) {
    problems.push("claim.heartbeat_minutes は lease_minutes より短くする");
  }
  const modes = new Set(["local", "cloud"]);
  if (c.execution && !modes.has(c.execution.default)) problems.push("execution.default は local か cloud");
  for (const [repo, mode] of Object.entries(c.execution?.repos ?? {})) {
    if (!modes.has(mode)) problems.push(`execution.repos.${repo} は local か cloud`);
    if (!repoNames.has(repo)) problems.push(`execution.repos の ${repo} が repositories にない（名前を合わせる）`);
  }
  if (c.execution?.cloud?.network === "full") problems.push("execution.cloud.network を full にしない");
  if (c.execution?.local && !["limited", "none"].includes(c.execution.local.network)) {
    problems.push("execution.local.network は limited か none（34）");
  }
  if (c.execution?.local && !["dry-run", "docker"].includes(c.execution.local.runner)) {
    problems.push("execution.local.runner は dry-run か docker");
  }
  problems.push(...cloudProblems(c));
  if (c.memory && c.memory.search !== "fulltext") {
    problems.push("memory.search は fulltext だけ（意味で選ぶのは、エージェントがメモリの一覧を読んでする）");
  }
  if (c.execution?.cloud?.auto_fix) problems.push("execution.cloud.auto_fix は使わない（返信があなたの名前で付く）");
  if ((c.approvals?.human_required ?? []).includes("merge")) {
    // マージは承認の種類ではなく、常に人がする
    problems.push("approvals.human_required に merge は入れない（マージは常に人がする）");
  }

  if (problems.length > 0) throw new ConfigError(problems.map((p) => `- ${p}`).join("\n"));
  return c;
}

/**
 * その PC だけの設定（agentflow.local.yml。git に入れない）で重ねてよいところ。
 * PC ごとに違い、DB の決まりにかかわらないものだけ。repositories は足し、ほかは中身を重ねる（上書き）。
 * 守るパス、承認、マージ、トリガー、上限などは重ねられない（人のコミットからだけ、10）。
 */
export const LOCAL_KEYS: Record<string, readonly string[] | "all"> = {
  repositories: "all",
  execution: ["local", "repos", "cloud"],
  notify: ["via", "digest"],
  watcher: ["poll_seconds"],
  linear: "all",
  qa: ["browser"],
  backup: "all",
};

/** agentflow.yml の隣の agentflow.local.yml。AGENTFLOW_LOCAL_CONFIG で変えられ、空にすると読まない。 */
export function localConfigPath(path: string): string | null {
  const env = process.env.AGENTFLOW_LOCAL_CONFIG;
  if (env !== undefined) return env === "" ? null : env;
  return join(dirname(path), "agentflow.local.yml");
}

type Doc = Record<string, unknown>;
const isObj = (v: unknown): v is Doc => typeof v === "object" && v !== null && !Array.isArray(v);

/** 中まで重ねる。一覧と値は上書きする。 */
function deepMerge(base: unknown, top: unknown): unknown {
  if (!isObj(base) || !isObj(top)) return top;
  const out: Doc = { ...base };
  for (const [k, v] of Object.entries(top)) out[k] = deepMerge(base[k], v);
  return out;
}

/** 共有の設定に、その PC だけの設定を重ねる。重ねられないキーがあれば ConfigError。 */
export function overlayLocal(base: Doc, local: Doc): Doc {
  const bad: string[] = [];
  const out: Doc = { ...base };
  for (const [key, value] of Object.entries(local)) {
    const allowed = LOCAL_KEYS[key];
    if (!allowed) { bad.push(key); continue; }
    if (key === "repositories") {
      if (!Array.isArray(value)) { bad.push("repositories（一覧にする）"); continue; }
      out.repositories = [...((base.repositories as unknown[] | undefined) ?? []), ...value];
      continue;
    }
    if (allowed === "all") {
      out[key] = deepMerge(base[key], value);
      continue;
    }
    if (!isObj(value)) { bad.push(key); continue; }
    const merged: Doc = { ...((isObj(base[key]) ? base[key] : {}) as Doc) };
    for (const [sub, v] of Object.entries(value)) {
      if (!allowed.includes(sub)) { bad.push(`${key}.${sub}`); continue; }
      merged[sub] = deepMerge(merged[sub], v);
    }
    out[key] = merged;
  }
  if (bad.length) {
    throw new ConfigError(`agentflow.local.yml に書けないキー: ${bad.join(", ")}（書けるのは repositories、execution.local/repos/cloud、notify.via/digest、watcher.poll_seconds、linear、qa.browser、backup。ほかは agentflow.yml に書いて人がコミットする）`);
  }
  return out;
}

export function loadConfig(path = process.env.AGENTFLOW_CONFIG ?? "agentflow.yml", opts: { local?: boolean } = {}): AgentflowConfig {
  let doc = parse(readFileSync(path, "utf8")) as Doc;
  const localPath = opts.local === false ? null : localConfigPath(path);
  if (localPath && existsSync(localPath)) {
    const local = parse(readFileSync(localPath, "utf8")) as Doc | null;
    if (local !== null && !isObj(local)) throw new ConfigError("agentflow.local.yml が空か、形が違う");
    if (local) doc = overlayLocal(doc, local);
  }
  return validateConfig(doc);
}

function cloudProblems(c: AgentflowConfig): string[] {
  const cl = c.execution?.cloud as AgentflowConfig["execution"]["cloud"] | undefined;
  if (!cl || cl.provider === undefined || cl.provider === null) return [];
  const out: string[] = [];
  if (cl.provider !== "docker-host") out.push("execution.cloud.provider は docker-host");
  if (typeof cl.docker_host !== "string" || !/^ssh:\/\/[A-Za-z0-9._-]+@[A-Za-z0-9.-]+(:[0-9]{1,5})?$/.test(cl.docker_host)) {
    out.push("execution.cloud.docker_host は ssh://ユーザー@ホスト（鍵で入れるようにしておく）");
  }
  if (cl.image !== undefined && (typeof cl.image !== "string" || !/^[a-z0-9][a-z0-9._\/:@-]{0,200}$/.test(cl.image))) {
    out.push("execution.cloud.image はイメージの名前");
  }
  if (cl.allow_bundle_upload !== true) {
    out.push("cloud のランナーはリポジトリの中身（git の bundle）をサーバーに送る。送ってよければ execution.cloud.allow_bundle_upload: true");
  }
  if (c.execution?.local?.runner !== "docker") out.push("cloud のランナーを使うときは execution.local.runner も docker にする");
  if (!(cl.max_parallel_sessions >= 1)) out.push("execution.cloud.max_parallel_sessions は 1 以上");
  if (!(cl.max_session_minutes >= 1)) out.push("execution.cloud.max_session_minutes は 1 以上");
  return out;
}

function ciProblems(r: RepoConfig): string[] {
  const out: string[] = [];
  const c = r.ci as Record<string, unknown> | null;
  const w = `repositories.${r.name}.ci`;
  if (r.remote !== undefined) out.push(`${w} は remote のないリポジトリだけに書く（GitHub のリポジトリは GitHub の CI を見る）`);
  if (!c || typeof c !== "object") return [...out, `${w} は commands などを持つ表にする`];
  const str = (v: unknown) => typeof v === "string" && v.trim().length > 0 && v.length <= 2000;
  if (!Array.isArray(c.commands) || !c.commands.length || !c.commands.every(str)) out.push(`${w}.commands は動かすコマンドの一覧（1つ以上）`);
  if (c.install !== undefined && !str(c.install)) out.push(`${w}.install はコマンドの文`);
  if (c.image !== undefined && (typeof c.image !== "string" || !/^[a-z0-9][a-z0-9._/:@-]*$/i.test(c.image))) out.push(`${w}.image はイメージの名前`);
  if (c.timeout_minutes !== undefined && (!Number.isInteger(c.timeout_minutes) || (c.timeout_minutes as number) < 1 || (c.timeout_minutes as number) > 180)) {
    out.push(`${w}.timeout_minutes は 1 から 180 の整数`);
  }
  return out;
}

/** remote のないリポジトリは、手元だけで回す（GitHub を使わない）。 */
export function isLocalRepo(repo: RepoConfig): boolean {
  return !repo.remote;
}

/** タスクの作業場所を決める。タスクの指定、リポジトリの指定、既定値の順。 */
export function execModeFor(cfg: AgentflowConfig, repo: string, requested?: ExecMode | null): ExecMode {
  return requested ?? cfg.execution.repos[repo] ?? cfg.execution.default;
}

/** docker のランナーの既定値を埋める。 */
export function dockerSettings(cfg: AgentflowConfig) {
  const d = cfg.execution.local.docker ?? {};
  return {
    image: d.image ?? "agentflow-agent:latest",
    internalNetwork: d.internal_network ?? "agentflow-agents",
    proxyUrl: d.proxy_url ?? "http://agentflow-egress:3128",
    packagesNetwork: d.packages_network ?? "agentflow-packages",
    packagesProxyUrl: d.packages_proxy_url ?? "http://agentflow-packages:3128",
    memory: d.memory ?? "4g",
    cpus: d.cpus ?? "2",
    maxRunMinutes: cfg.execution.local.max_run_minutes ?? 60,
    worktreesDir: cfg.execution.local.worktrees_dir ?? ".worktrees",
  };
}

/** approved になるまで PR をドラフトにしておくか（書かなければ true）。 */
export const draftUntilApproved = (c: AgentflowConfig): boolean => c.merge.draft_until_approved !== false;

/** Lean の標準の axiom。sorry を使うと sorryAx が出るので通らない。 */
export const LEAN_STANDARD_AXIOMS = ["propext", "Classical.choice", "Quot.sound"];

/** proof の条件を確かめるときの設定。 */
export function proofSettings(cfg: AgentflowConfig) {
  const p = cfg.proof ?? {};
  return {
    build: p.build ?? "lake build",
    allowedAxioms: p.allowed_axioms ?? LEAN_STANDARD_AXIOMS,
    image: p.image ?? dockerSettings(cfg).image,
    timeoutMinutes: p.timeout_minutes ?? 20,
  };
}

/** テストを書く役を動かすか。書かなければ動かす。 */
export function testWriterEnabled(c: AgentflowConfig): boolean {
  return c.acceptance.test_writer !== false;
}
