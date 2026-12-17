// DB への接続。エージェント用と人用で接続情報を分ける（27）。
import pg from "pg";

export type DbRole = "agent" | "human";

/** 役ごとの接続先を環境変数から読む。人用の接続情報はエージェントの環境に置かない。 */
export function connectionString(role: DbRole): string {
  const name = role === "agent" ? "AGENT_DATABASE_URL" : "HUMAN_DATABASE_URL";
  const url = process.env[name];
  if (!url) throw new Error(`${name} が設定されていない（.env.example を参照）`);
  return url;
}

export function pool(role: DbRole): pg.Pool {
  return new pg.Pool({ connectionString: connectionString(role), max: 4 });
}

export async function withTx<T>(p: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await p.connect();
  try {
    await c.query("begin");
    const out = await fn(c);
    await c.query("commit");
    return out;
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
}
