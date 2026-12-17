// エージェントの変更を push する前に確かめる。守るパスと依存パッケージのファイルは
// 変えられない（10、28）。差分が大きすぎるときは分けてもらう。

export interface GuardResult {
  protectedHits: string[];
  dependencyHits: string[];
  tooLarge: boolean;
}

/** パスが一覧のどれかに当たるか。末尾が / のものはその下すべて、ほかはファイル名の一致。 */
export function matches(path: string, patterns: string[]): boolean {
  const p = path.replace(/^\.\//, "");
  return patterns.some((pat) => {
    const q = pat.replace(/^\.\//, "");
    if (q.endsWith("/")) return p.startsWith(q);
    return p === q || p.endsWith(`/${q}`);
  });
}

export function checkChanges(
  files: string[], diffLines: number,
  opts: { protectedPaths: string[]; dependencyFiles: string[]; maxDiffLines: number },
): GuardResult {
  return {
    protectedHits: files.filter((f) => matches(f, opts.protectedPaths)),
    dependencyHits: files.filter((f) => matches(f, opts.dependencyFiles)),
    tooLarge: diffLines > opts.maxDiffLines,
  };
}

export function guardProblems(g: GuardResult, maxDiffLines: number): string[] {
  const out: string[] = [];
  if (g.protectedHits.length) out.push(`守るパスを変えている: ${g.protectedHits.join(", ")}`);
  if (g.dependencyHits.length) out.push(`依存パッケージのファイルを変えている（人の承認が要る）: ${g.dependencyHits.join(", ")}`);
  if (g.tooLarge) out.push(`差分が ${maxDiffLines} 行を超えている。タスクを分ける`);
  return out;
}
