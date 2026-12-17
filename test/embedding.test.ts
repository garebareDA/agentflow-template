// メモリの意味検索の埋め込み（Ollama と OpenAI 互換の API）。本物の API には送らず、fetch を差し替える。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { validateConfig } from "../taskdb/src/config.js";
import { checkVectors, HttpEmbedder, makeEmbedder, queryEmbedding, type Fetch } from "../taskdb/src/embedding.js";
import { vectorLiteral } from "../taskdb/src/memory.js";

function fakeFetch(answer: unknown, calls: Array<{ url: string; headers: Record<string, string>; body: any }>, status = 200): Fetch {
  return async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { ok: status < 300, status, json: async () => answer };
  };
}

function cfgWith(memory: Record<string, unknown>) {
  const raw = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, any>;
  raw.memory = { ...raw.memory, ...memory };
  return validateConfig(raw);
}

test("埋め込み: Ollama は /api/embed、OpenAI 互換は /embeddings に送り、キーは環境変数から読む", async () => {
  const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  const o = new HttpEmbedder("ollama", "http://127.0.0.1:11434/", "nomic-embed-text", null,
    fakeFetch({ embeddings: [[1, 0], [0, 1]] }, calls));
  assert.deepEqual(await o.embed(["a", "b"]), [[1, 0], [0, 1]]);
  assert.equal(o.model, "ollama:nomic-embed-text");
  assert.equal(calls[0]!.url, "http://127.0.0.1:11434/api/embed");
  assert.deepEqual(calls[0]!.body, { model: "nomic-embed-text", input: ["a", "b"] });
  assert.equal(calls[0]!.headers.authorization, undefined);

  const cfg = cfgWith({ search: "semantic", embedding: {
    provider: "openai", url: "https://api.example.test/v1", model: "text-embedding-3-small", api_key_env: "EMBED_KEY" } });
  const calls2: typeof calls = [];
  // 答えの並びが入れ替わっていても index で戻す
  const e = makeEmbedder(cfg, { EMBED_KEY: "sk-test" },
    fakeFetch({ data: [{ index: 1, embedding: [0, 2] }, { index: 0, embedding: [3, 0] }] }, calls2))!;
  assert.deepEqual(await e.embed(["x", "y"]), [[3, 0], [0, 2]]);
  assert.equal(e.model, "openai:text-embedding-3-small");
  assert.equal(calls2[0]!.url, "https://api.example.test/v1/embeddings");
  assert.equal(calls2[0]!.headers.authorization, "Bearer sk-test");
});

test("埋め込み: 形のおかしい答えは使わず、探すときは全文検索に戻る", async () => {
  assert.throws(() => checkVectors([[1, 2], [3]], 2), /数の並び/);
  assert.throws(() => checkVectors([[1, "x"]], 1), /数の並び/);
  assert.throws(() => checkVectors([[1]], 2), /数が合わない/);
  assert.throws(() => checkVectors([[]], 1), /次元/);
  const bad = new HttpEmbedder("ollama", "http://127.0.0.1:11434", "m", null, fakeFetch({}, [], 500));
  const logs: string[] = [];
  assert.equal(await queryEmbedding(bad, "テスト", (s) => logs.push(s)), undefined);
  assert.match(logs[0]!, /全文検索/);
  assert.equal(await queryEmbedding(null, "テスト"), undefined);
  assert.equal(vectorLiteral([0.5, -1, Number.NaN]), "[0.5,-1,0]");
});

test("埋め込みの設定: 既定は全文検索、semantic には embedding が要り、キーの値は書けない", () => {
  assert.equal(makeEmbedder(cfgWith({})), null);
  assert.throws(() => cfgWith({ search: "semantic" }), /memory.embedding を書く/);
  assert.throws(() => cfgWith({ search: "semantic", embedding: { provider: "x", url: "http://h", model: "m" } }), /provider/);
  assert.throws(() => cfgWith({ search: "semantic", embedding: { provider: "ollama", url: "file:///etc", model: "m" } }), /url/);
  assert.throws(() => cfgWith({ search: "semantic", embedding: {
    provider: "openai", url: "https://h", model: "m", api_key_env: "sk-abc123" } }), /環境変数の名前/);
  assert.throws(() => cfgWith({ search: "vector" }), /fulltext か semantic/);
  const ok = cfgWith({ search: "semantic", embedding: { provider: "ollama", url: "http://127.0.0.1:11434", model: "nomic-embed-text" } });
  assert.equal(makeEmbedder(ok)!.model, "ollama:nomic-embed-text");
});
