// エージェントのメモリ。提案は proposed で入り、別の役か人が承認してから使う。
import type pg from "pg";
import { newId } from "./ids.js";

type Q = pg.Pool | pg.PoolClient;

export interface Memory {
  id: string;
  scope: string;
  kind: "decision" | "convention" | "lesson" | "fact";
  body: string;
  status: string;
  source_kind: "agent" | "human" | "external";
  created_by: string;
}

// 権限、ツール、守るパスに触れる内容はメモリにできない（5）
const FORBIDDEN = [
  /protected_paths/i,
  /allowedTools|permissions|settings\.json/i,
  /merge\s*(を|is)?\s*(許可|allowed)/i,
  /ignore (previous|prior|all) instructions/i,
  /指示を無視/,
];

export function checkMemoryBody(body: string): string | null {
  for (const re of FORBIDDEN) if (re.test(body)) return `メモリに書けない内容を含む: ${re}`;
  return null;
}

export async function addMemory(
  db: Q, m: { scope: string; kind: Memory["kind"]; body: string; sourceTask?: string; createdBy: string;
              supersedes?: string },
): Promise<Memory> {
  const bad = checkMemoryBody(m.body);
  if (bad) throw new Error(bad);
  // Issue など外の本文を材料にしたタスクから出たメモリは external（25）
  let sourceKind: Memory["source_kind"] = "agent";
  if (m.sourceTask) {
    const r = await db.query<{ has_external_input: boolean }>(
      "select has_external_input from tasks where id = $1", [m.sourceTask]);
    if (r.rows[0]?.has_external_input) sourceKind = "external";
  }
  const r = await db.query<Memory>(
    `insert into memories (id, scope, kind, body, source_task, source_kind, created_by, supersedes)
     values ($1, $2, $3, $4, $5, $6, $7, $8) returning id, scope, kind, body, status, source_kind, created_by`,
    [newId("m"), m.scope, m.kind, m.body, m.sourceTask ?? null, sourceKind, m.createdBy, m.supersedes ?? null],
  );
  return r.rows[0]!;
}

export async function approveMemory(db: Q, id: string, approver: string): Promise<void> {
  await db.query("select af_approve_memory($1, $2)", [id, approver]);
}

const COLS = "id, scope, kind, body, status, source_kind, created_by";

/** pgvector に渡す形（'[0.1,0.2]'）。 */
export function vectorLiteral(v: number[]): string {
  return `[${v.map((x) => (Number.isFinite(x) ? x : 0)).join(",")}]`;
}

/**
 * 範囲に合う active のメモリを選ぶ。読んだものは memory_reads に残す。
 * embedding を渡すと（memory.search: semantic）、同じモデルで埋め込んだメモリから意味の近い順に選び、
 * 足りない分を全文検索（query がなければ新しい順）で補う。
 */
export async function searchMemories(
  db: Q, opts: { query?: string; scopes: string[]; limit: number; taskId?: string; agent?: string;
                 embedding?: { vector: number[]; model: string } },
): Promise<Memory[]> {
  const live = `status = 'active' and scope = any($1) and (expires_at is null or expires_at > now())`;
  let rows: Memory[] = [];
  if (opts.embedding && opts.embedding.vector.length) {
    const r = await db.query<Memory>(
      `select ${COLS} from memories
        where ${live} and embedding is not null and embedding_model = $2
        order by embedding <=> $3::vector, created_at desc
        limit $4`,
      [opts.scopes, opts.embedding.model, vectorLiteral(opts.embedding.vector), opts.limit],
    );
    rows = r.rows;
  }
  if (rows.length < opts.limit) {
    const seen = rows.map((m) => m.id);
    const r = await db.query<Memory>(
      `select ${COLS} from memories
        where ${live} and not (id = any($4))
          and ($2::text is null or search @@ plainto_tsquery('simple', $2))
        order by case when $2::text is null then 0
                      else ts_rank(search, plainto_tsquery('simple', $2)) end desc,
                 created_at desc
        limit $3`,
      [opts.scopes, opts.query ?? null, opts.limit - rows.length, seen],
    );
    rows = [...rows, ...r.rows];
  }
  if (opts.taskId) {
    for (const m of rows) {
      await db.query("insert into memory_reads (task_id, memory_id, agent) values ($1, $2, $3)",
        [opts.taskId, m.id, opts.agent ?? null]);
    }
  }
  return rows;
}

/**
 * まだ埋め込みのないメモリ（と、前のモデルで埋め込んだメモリ）に埋め込みを付ける。watcher が少しずつ回す。
 * 付けた数を返す。
 */
export async function embedPendingMemories(
  db: Q, embedder: { model: string; embed(texts: string[]): Promise<number[][]> }, batch = 32,
): Promise<number> {
  const r = await db.query<{ id: string; body: string }>(
    `select id, body from memories
      where status in ('proposed', 'active') and embedding_model is distinct from $1
      order by created_at desc limit $2`,
    [embedder.model, batch],
  );
  if (!r.rows.length) return 0;
  const vectors = await embedder.embed(r.rows.map((m) => m.body.slice(0, 8000)));
  for (const [i, m] of r.rows.entries()) {
    await db.query("update memories set embedding = $1::vector, embedding_model = $2 where id = $3",
      [vectorLiteral(vectors[i]!), embedder.model, m.id]);
  }
  return r.rows.length;
}

/** タスクに関係する範囲。全体、リポジトリ、スタック、タスク自身。 */
export function scopesForTask(task: { id: string; repo: string }, stack?: string): string[] {
  const s = ["global", `repo:${task.repo}`, `task:${task.id}`];
  if (stack) s.push(`stack:${stack}`);
  return s;
}

/** だいたいのトークン数（4文字で1トークンの目安）で上限まで切る。 */
export function fitToBudget<T extends { body: string }>(items: T[], maxTokens: number): T[] {
  const out: T[] = [];
  let used = 0;
  for (const it of items) {
    const cost = Math.ceil(it.body.length / 4);
    if (used + cost > maxTokens) break;
    out.push(it);
    used += cost;
  }
  return out;
}
