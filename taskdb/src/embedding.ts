// メモリの意味検索に使う埋め込み（memory.search: semantic のときだけ）。
// 埋め込みを作るのは PC の上の watcher と CLI で、エージェントのコンテナではない。
//   - ollama: PC で動かす Ollama（人が入れてモデルを取ってくる）。文は PC の外に出ない
//   - openai: OpenAI 互換の API（/embeddings）。文はその API に送られる。キーは .env に書き、設定には変数の名前だけ
// 埋め込みを作れないときは、全文検索で探す（止めない）。
import type { AgentflowConfig } from "./config.js";

export interface Embedder {
  /** どのモデルで作ったか。DB に一緒に残し、違うモデルの埋め込みとは比べない */
  model: string;
  embed(texts: string[]): Promise<number[][]>;
}

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const MAX_DIMS = 4096;
const TIMEOUT_MS = 60_000;

/** 答えの埋め込みを確かめる。数の並びで、長さがそろっていて、頼んだ数だけあること。 */
export function checkVectors(v: unknown, n: number): number[][] {
  if (!Array.isArray(v) || v.length !== n) throw new Error(`埋め込みの数が合わない（${n} 件を頼んだ）`);
  const dims = Array.isArray(v[0]) ? v[0].length : 0;
  if (dims < 1 || dims > MAX_DIMS) throw new Error(`埋め込みの次元が不正: ${dims}`);
  for (const x of v) {
    if (!Array.isArray(x) || x.length !== dims || !x.every((y) => typeof y === "number" && Number.isFinite(y))) {
      throw new Error("埋め込みが数の並びになっていない");
    }
  }
  return v as number[][];
}

export class HttpEmbedder implements Embedder {
  readonly model: string;
  constructor(
    private readonly provider: "ollama" | "openai", private readonly url: string, private readonly name: string,
    private readonly key: string | null, private readonly fetchFn: Fetch = fetch as unknown as Fetch,
  ) {
    this.model = `${provider}:${name}`;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (!texts.length) return [];
    const base = this.url.replace(/\/+$/, "");
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.key) headers.authorization = `Bearer ${this.key}`;
    const target = this.provider === "ollama" ? `${base}/api/embed` : `${base}/embeddings`;
    const res = await this.fetchFn(target, {
      method: "POST", headers, body: JSON.stringify({ model: this.name, input: texts }), signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`埋め込みの API が ${res.status} を返した`);
    const j = (await res.json()) as { embeddings?: unknown; data?: Array<{ embedding?: unknown; index?: number }> };
    if (this.provider === "ollama") return checkVectors(j.embeddings, texts.length);
    const data = Array.isArray(j.data) ? [...j.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)) : null;
    return checkVectors(data?.map((d) => d.embedding), texts.length);
  }
}

/** 設定から埋め込みを作るものを決める。semantic でなければ null。 */
export function makeEmbedder(cfg: AgentflowConfig, env: NodeJS.ProcessEnv = process.env, fetchFn?: Fetch): Embedder | null {
  const e = cfg.memory.embedding;
  if (cfg.memory.search !== "semantic" || !e) return null;
  const key = e.api_key_env ? env[e.api_key_env] ?? null : null;
  return new HttpEmbedder(e.provider, e.url, e.model, key, fetchFn);
}

/** 探す文を埋め込みにする。作れなければ undefined（全文検索で探す）。 */
export async function queryEmbedding(
  embedder: Embedder | null, text: string, log: (s: string) => void = () => {},
): Promise<{ vector: number[]; model: string } | undefined> {
  if (!embedder || !text.trim()) return undefined;
  try {
    const [vector] = await embedder.embed([text.slice(0, 8000)]);
    return vector ? { vector, model: embedder.model } : undefined;
  } catch (e) {
    log(`埋め込みを作れないので、全文検索で探す（${e instanceof Error ? e.message : e}）`);
    return undefined;
  }
}
