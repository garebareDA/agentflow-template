// メモリを意味で探す試験。TEST_AGENT_DATABASE_URL があり、DB に pgvector が入っているときだけ動く（GitHub の CI）。
import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { addMemory, approveMemory, embedPendingMemories, searchMemories } from "../taskdb/src/memory.js";

const url = process.env.TEST_AGENT_DATABASE_URL;

// 言葉ごとに軸を決めた、試験用の埋め込み
const AXES = ["テスト", "デザイン", "リリース"];
function fakeEmbedder(model: string) {
  return {
    model,
    calls: 0,
    async embed(texts: string[]) {
      this.calls++;
      return texts.map((t) => AXES.map((w) => (t.includes(w) ? 1 : 0.01)));
    },
  };
}

test("メモリの意味検索: 埋め込みを付け、近い順に選び、足りない分は全文検索で補う", { skip: !url }, async (t) => {
  const db = new pg.Pool({ connectionString: url });
  try {
    const ext = await db.query("select 1 from pg_extension where extname = 'vector'");
    if (!ext.rowCount) { t.skip("pgvector がない DB"); return; }
    const scope = `repo:vec-${Date.now()}`;
    const ids: Record<string, string> = {};
    for (const [k, body] of [["test", "テストは日本語で書く"], ["design", "デザインは余白を広めにする"],
                             ["release", "リリースの前に変更履歴を書く"]] as const) {
      const m = await addMemory(db, { scope, kind: "convention", body, createdBy: "builder" });
      await approveMemory(db, m.id, "reviewer");
      ids[k] = m.id;
    }
    const e = fakeEmbedder("fake:v1");
    // 32 件ずつ付けるので、ほかの試験のメモリがあっても、何度か回せば全部に付く
    while (await embedPendingMemories(db, e, 32)) { /* 付け終わるまで */ }
    assert.equal(await embedPendingMemories(db, e, 32), 0);

    const [q] = await e.embed(["デザインの決まり"]);
    const found = await searchMemories(db, { scopes: [scope], limit: 2, embedding: { vector: q!, model: e.model } });
    assert.equal(found[0]!.id, ids.design);
    assert.equal(found.length, 2);

    // 違うモデルの埋め込みとは比べず、全文検索（ここでは新しい順）で選ぶ
    const other = await searchMemories(db, { scopes: [scope], limit: 3, embedding: { vector: [1, 0], model: "fake:v2" } });
    assert.equal(other.length, 3);

    // モデルを変えると、埋め込みを付け直す
    const e2 = fakeEmbedder("fake:v2");
    while (await embedPendingMemories(db, e2, 32)) { /* 付け直す */ }
    const r = await db.query("select count(*)::int as n from memories where scope = $1 and embedding_model = 'fake:v2'", [scope]);
    assert.equal(r.rows[0].n, 3);
  } finally {
    await db.end();
  }
});
