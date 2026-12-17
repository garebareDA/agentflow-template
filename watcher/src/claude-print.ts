// PC の Claude Code を `claude -p --output-format json` で動かしたときの答えから、JSON を取り出す。
// 答えの中身は材料で、形を確かめてから使う。

/** claude -p --output-format json の出力から、答えの JSON を取り出す。 */
export function extractJson(stdout: string): unknown {
  const last = stdout.trim().split("\n").filter(Boolean).at(-1) ?? "";
  const outer = JSON.parse(last || "{}") as { result?: unknown; is_error?: boolean };
  if (outer.is_error) throw new Error(`Claude Code がエラーを返した: ${String(outer.result ?? "").slice(0, 200)}`);
  const text = String(outer.result ?? "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("Claude Code の答えに JSON がない");
  return JSON.parse(text.slice(start, end + 1));
}
