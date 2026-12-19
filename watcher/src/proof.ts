// proof の条件（Lean の証明）を、QA のエージェントより前に watcher が機械で確かめる。
//   - 仕様はテストを書く役が書き、人が固定したもの（置き場所は acceptance.ts。ハッシュは QA の前に確かめる）
//   - 仕様は定理 acceptance_<番号> を述べ、最後に `#print axioms acceptance_<番号>` を置く
//   - 書く役はリポジトリの Lean のコードに証明を書く。仕様がそれを使って定理を閉じる
//   - ネットワークなしのコンテナで proof.build（既定 lake build）と `lake env lean <仕様>` を動かし、
//     コンパイルが通り、使った axiom が proof.allowed_axioms に収まっていれば通す。sorry は sorryAx として出るので通らない
// エージェントの判断は使わない。通らなければ指摘にして書く役に戻す。
import { proofSettings, type RepoConfig } from "../../taskdb/src/config.js";
import { dockerSettings } from "../../taskdb/src/config.js";
import type { Task } from "../../taskdb/src/tasks.js";
import type { Deps } from "./build.js";
import { git } from "./git.js";
import type { CiRunner, CiStepResult } from "./local-ci.js";
import { imageForRepo } from "./preflight.js";
import { okTestPath } from "./testwrite.js";

const TAIL = 1500;

export const theoremName = (idx: number) => `acceptance_${idx}`;

/** 仕様のファイルのパスとして受け付けるか: .lean で、シェルに渡しても困らない文字だけ（置き場所は acceptance.ts）。 */
export function okProofPath(p: string): boolean {
  return okTestPath(p) && p.endsWith(".lean") && /^[A-Za-z0-9_./-]+$/.test(p);
}

/** テストを書く役が書いた仕様の形を確かめる。返すのは人に見せる問題。 */
export function checkProofSpec(text: string, idx: number): string[] {
  const name = theoremName(idx);
  const problems: string[] = [];
  if (!new RegExp(`\\btheorem\\s+${name}\\b`).test(text)) problems.push(`#${idx} の仕様に theorem ${name} がない`);
  if (!new RegExp(`^\\s*#print\\s+axioms\\s+${name}\\s*$`, "m").test(text)) problems.push(`#${idx} の仕様に「#print axioms ${name}」の行がない`);
  if (/\bsorry\b|\badmit\b/.test(stripComments(text))) problems.push(`#${idx} の仕様に sorry か admit がある（証明は書く役がリポジトリのコードに書く）`);
  if (/^\s*axiom\s/m.test(stripComments(text))) problems.push(`#${idx} の仕様で axiom を足している`);
  return problems;
}

/** Lean のコメント（-- と /- -/）を取り除く。入れ子のブロックコメントにも対応する。 */
export function stripComments(text: string): string {
  let out = "";
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.startsWith("/-", i)) { depth++; i++; continue; }
    if (depth > 0 && text.startsWith("-/", i)) { depth--; i++; continue; }
    if (depth > 0) continue;
    if (text.startsWith("--", i)) {
      const nl = text.indexOf("\n", i);
      if (nl < 0) break;
      i = nl - 1;
      continue;
    }
    out += text[i];
  }
  return out;
}

/**
 * `#print axioms` の出力から、その定理が使った axiom を読む。
 * 見つからなければ null（コンパイルが途中で止まったなど）。
 */
export function parseAxioms(output: string, idx: number): string[] | null {
  const name = theoremName(idx);
  const q = `'(?:[A-Za-z0-9_.]*\\.)?${name}'`;
  if (new RegExp(`${q} does not depend on any axioms`).test(output)) return [];
  const m = new RegExp(`${q} depends on axioms: \\[([^\\]]*)\\]`, "s").exec(output);
  if (!m) return null;
  return m[1]!.split(",").map((s) => s.trim()).filter(Boolean);
}

/** 1つの条件の結果を決める。通らなければ理由を返す。 */
export function judgeProof(r: Pick<CiStepResult, "exitCode" | "timedOut" | "log">, idx: number, path: string,
  allowed: string[], minutes: number): string | null {
  const tail = r.log.trim().slice(-TAIL);
  if (r.timedOut) return `proof #${idx}（${path}）の確認が ${minutes} 分で終わらなかった`;
  if (r.exitCode !== 0 || /(^|\n)[^\n]*:\d+:\d+: error/.test(r.log)) {
    return `proof #${idx}（${path}）がコンパイルできない（終了コード ${r.exitCode}）。出力の最後:\n${tail}`;
  }
  const axioms = parseAxioms(r.log, idx);
  if (axioms === null) return `proof #${idx}（${path}）の「#print axioms ${theoremName(idx)}」の出力が見つからない。出力の最後:\n${tail}`;
  if (axioms.includes("sorryAx")) return `proof #${idx} の証明に sorry が残っている（${theoremName(idx)} が sorryAx を使う）`;
  const extra = axioms.filter((a) => !allowed.includes(a));
  if (extra.length) return `proof #${idx} の証明が、許していない axiom を使っている: ${extra.join(", ")}（使ってよいのは ${allowed.join(", ") || "なし"}）`;
  return null;
}

// 証明の確かめ方そのものを崩せる書き方。足した行にあれば、コンパイルの前に指摘にする
const FORBIDDEN: Array<[RegExp, string]> = [
  [/^\s*(?:private\s+|protected\s+)?axiom\s/, "axiom を足している"],
  [/@\[[^\]]*\b(?:implemented_by|extern)\b/, "implemented_by か extern で実装を差し替えている"],
  [/^\s*(?:(?:private|protected|noncomputable|partial)\s+)*unsafe\s/, "unsafe を使っている"],
  [/\b(?:elab|elab_rules|command_elab|term_elab)\b/, "エラボレーター（elab）を足している"],
  [/^\s*(?:(?:local|scoped)\s+)?(?:macro|macro_rules|syntax|notation|infix[lr]?|prefix|postfix)\b/, "構文やマクロを足している"],
  [/\bset_option\s+debug\./, "debug のオプションを変えている"],
  [/\bsorry\b|\badmit\b/, "sorry か admit がある"],
  [/\bnative_decide\b|\bofReduceBool\b/, "native_decide を使っている（コンパイラを信じる axiom が要る）"],
];

/**
 * 元のブランチからの差分で、.lean のファイルに足した行を見て、確かめ方を崩せる書き方を探す。
 * 行の中身はコメントを除いて見る。返すのは指摘の文。
 */
export function forbiddenLean(diff: string): string[] {
  const out: string[] = [];
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) { file = line.replace(/^\+\+\+ (b\/)?/, ""); continue; }
    if (!file.endsWith(".lean") || !line.startsWith("+") || line.startsWith("+++")) continue;
    const code = stripComments(line.slice(1));
    for (const [re, why] of FORBIDDEN) {
      if (re.test(code)) { out.push(`${file}: ${why}（${code.trim().slice(0, 120)}）`); break; }
    }
  }
  return [...new Set(out)].slice(0, 20);
}

export interface ProofRow { idx: number; kind: string; test_path: string | null }

export type ProofOutcome =
  | { state: "none" }
  | { state: "unavailable"; why: string }
  | { state: "checked"; passed: number[]; failures: Array<{ idx: number | null; reason: string }> };

/** QA の前に proof の条件をすべて確かめる。proof の条件がなければ何もしない。 */
export async function checkProofs(
  d: Deps & { ci?: CiRunner | null }, task: Task, repo: RepoConfig, wtPath: string, rows: ProofRow[],
  isStillOurs: () => Promise<boolean>,
): Promise<ProofOutcome> {
  const proofs = rows.filter((r) => r.kind === "proof");
  if (!proofs.length) return { state: "none" };
  if (!d.ci) return { state: "unavailable", why: "proof の条件は docker のランナーのときだけ確かめられる（execution.local.runner: docker）" };
  const missing = proofs.filter((r) => !r.test_path || !okProofPath(r.test_path));
  if (missing.length) {
    return { state: "unavailable", why: `仕様のファイルが固定されていない proof の条件がある: ${missing.map((r) => `#${r.idx}`).join(", ")}` };
  }

  const p = proofSettings(d.cfg);
  const ds = dockerSettings(d.cfg);
  const failures: Array<{ idx: number | null; reason: string }> = [];

  if (task.base_sha) {
    const diff = await git(wtPath, ["diff", "--no-color", "--unified=0", task.base_sha, "HEAD", "--", "*.lean"]);
    for (const f of forbiddenLean(diff)) failures.push({ idx: null, reason: `proof の確かめ方を崩せる書き方がある: ${f}` });
    if (failures.length) return { state: "checked", passed: [], failures };
  }

  // proof.image を書かなければ、リポジトリの lean-toolchain に合う image（preflight.ts）
  const image = d.cfg.proof?.image ?? imageForRepo(repo.name) ?? p.image;
  const base = { worktree: wtPath, image, network: "none" as const, timeoutMinutes: p.timeoutMinutes, memory: ds.memory, cpus: ds.cpus };
  const stop = () => { throw new Error("proof の確認の途中で担当が外れたので止めた"); };
  const built = await d.ci.step({ ...base, name: `agentflow-proof-${task.id}-build`, command: p.build }, isStillOurs);
  if (built.stopped) stop();
  if (built.timedOut || built.exitCode !== 0) {
    const tail = built.log.trim().slice(-TAIL);
    const why = built.timedOut ? `${p.timeoutMinutes} 分で終わらなかった` : `終了コード ${built.exitCode} で失敗した`;
    return { state: "checked", passed: [], failures: [{ idx: null, reason: `proof の前の「${p.build}」が${why}。出力の最後:\n${tail}` }] };
  }

  const passed: number[] = [];
  for (const r of proofs) {
    const res = await d.ci.step({ ...base, name: `agentflow-proof-${task.id}-${r.idx}`, command: `lake env lean '${r.test_path}'` }, isStillOurs);
    if (res.stopped) stop();
    const why = judgeProof(res, r.idx, r.test_path!, p.allowedAxioms, p.timeoutMinutes);
    if (why) failures.push({ idx: r.idx, reason: why });
    else passed.push(r.idx);
  }
  d.log(`${task.id}: proof の確認: 通った ${passed.length} 件、通らない ${failures.length} 件`);
  return { state: "checked", passed, failures };
}
