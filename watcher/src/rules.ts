// 改善ループと GitHub の取り込みの判断。DB や GitHub に触らない、純粋な関数だけを置く。
import type { CheckRun } from "./github.js";

export type CiState = "none" | "pending" | "success" | "failure";

/** PR の先頭のチェックをまとめる。agentflow 自身の通知用のチェックは見ない。 */
export function ciState(runs: CheckRun[]): { state: CiState; failures: string[] } {
  if (runs.length === 0) return { state: "none", failures: [] };
  if (runs.some((r) => r.status !== "completed")) return { state: "pending", failures: [] };
  const bad = runs.filter((r) => !["success", "neutral", "skipped"].includes(r.conclusion ?? ""));
  return {
    state: bad.length ? "failure" : "success",
    failures: bad.map((r) => {
      const detail = [r.output?.title, r.output?.summary].filter(Boolean).join(": ").slice(0, 1500);
      return `CI の「${r.name}」が ${r.conclusion} で失敗した${detail ? `。${detail}` : ""}`;
    }),
  };
}

export type ReviewNext = "qa" | "fix" | "needs_human";

/**
 * レビュアーの結果から次を決める。不合格か、人の指摘が残る限り直しに戻し、回数を使い切ったら人に渡す。
 * 合格に付いた items は直さなくてよいメモなので、止める理由にしない（直すものがなく needs_human で止まるのを防ぐ）。
 */
export function reviewDecision(p: {
  verdict: "approve" | "request_changes" | undefined; openHumanItems: number;
  improveRound: number; maxRounds: number;
}): ReviewNext {
  const clean = p.verdict === "approve" && p.openHumanItems === 0;
  if (clean) return "qa";
  if (p.improveRound + 1 >= p.maxRounds) return "needs_human";
  return "fix";
}

/** QA の結果。manual 以外がすべて通り、manual が残れば人の確認を待つ。 */
export function qaDecision(criteria: Array<{ idx: number; kind: string; passed: boolean | null }>, failed: number[]):
  "fix" | "wait_manual" | "approved" {
  if (failed.length > 0) return "fix";
  const auto = criteria.filter((c) => c.kind !== "manual");
  if (auto.some((c) => c.passed !== true)) return "fix";
  if (criteria.some((c) => c.kind === "manual" && c.passed !== true)) return "wait_manual";
  return "approved";
}

// 人のレビューでも、作業にせず人に戻す話題（review_response の決まり）
const SENSITIVE = [
  /マージ|merge/i, /リリース|release|deploy|デプロイ/i, /秘密|secret|token|トークン|password|パスワード|api[ _-]?key/i,
  /権限|permission/i, /AGENTS\.md|agentflow\.yml|\.github\/workflows|\.claude\//i,
];

export function classifyHumanComment(body: string): "work" | "needs_human" {
  return SENSITIVE.some((re) => re.test(body)) ? "needs_human" : "work";
}

/** Issue の本文のチェックリストを受け入れ条件として読む。 */
export function parseChecklist(body: string | null, max = 20): string[] {
  if (!body) return [];
  const out: string[] = [];
  for (const line of body.split("\n")) {
    const m = /^\s*[-*]\s+\[[ xX]\]\s+(.+?)\s*$/.exec(line);
    if (m && m[1]) out.push(m[1].slice(0, 500));
    if (out.length >= max) break;
  }
  return out;
}

export function isBot(login: string | undefined | null, botLogins: string[], type?: string): boolean {
  if (!login) return true;
  return type === "Bot" || login.endsWith("[bot]") || botLogins.includes(login);
}

/** マージした人が、許可した人の GitHub ID かどうか（32）。 */
export function auditMerge(mergedBy: string | null | undefined, humans: string[], botLogins: string[]):
  "ok" | "bot" | "unknown_human" | "unknown" {
  if (!mergedBy) return "unknown";
  if (isBot(mergedBy, botLogins)) return "bot";
  return humans.includes(mergedBy) ? "ok" : "unknown_human";
}
