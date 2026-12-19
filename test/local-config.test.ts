import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, overlayLocal } from "../taskdb/src/config.js";

function dir(local?: string) {
  const d = mkdtempSync(join(tmpdir(), "af-local-cfg-"));
  copyFileSync("agentflow.yml", join(d, "agentflow.yml"));
  if (local !== undefined) writeFileSync(join(d, "agentflow.local.yml"), local);
  return join(d, "agentflow.yml");
}

const withEnv = <T>(fn: () => T): T => {
  const saved = process.env.AGENTFLOW_LOCAL_CONFIG;
  delete process.env.AGENTFLOW_LOCAL_CONFIG;
  try { return fn(); } finally { if (saved !== undefined) process.env.AGENTFLOW_LOCAL_CONFIG = saved; }
};

test("PC だけの設定: agentflow.local.yml を重ね、repositories は足す", () => withEnv(() => {
  const cfg = loadConfig(dir([
    "repositories:",
    "  - { name: hello, stack: web }",
    "execution:",
    "  local: { runner: docker, docker: { memory: 8g } }",
    "  repos: { hello: local }",
    "notify: { via: [desktop] }",
  ].join("\n")));
  assert.deepEqual(cfg.repositories.map((r) => r.name), ["hello"]);
  assert.equal(cfg.execution.local.runner, "docker");
  assert.equal(cfg.execution.local.docker?.memory, "8g");
  assert.equal(cfg.execution.local.docker?.image, "agentflow-agent:latest");   // 重ねていないものは残る
  assert.equal(cfg.execution.local.network, "limited");
  assert.deepEqual(cfg.notify.via, ["desktop"]);
  assert.ok(cfg.notify.digest);                                                  // notify の残りも残る
}));

test("PC だけの設定: なければ共有の設定だけ。読まないこともできる", () => withEnv(() => {
  assert.equal(loadConfig(dir()).execution.local.runner, "dry-run");
  const p = dir("execution:\n  local: { runner: docker }\n");
  assert.equal(loadConfig(p, { local: false }).execution.local.runner, "dry-run");
  process.env.AGENTFLOW_LOCAL_CONFIG = "";
  assert.equal(loadConfig(p).execution.local.runner, "dry-run");
}));

test("PC だけの設定: DB の決まりにかかわるキーは重ねられない", () => {
  const base = { repositories: [], merge: { by: "human" } };
  assert.throws(() => overlayLocal(base, { protected_paths: [] }), /書けないキー: protected_paths/);
  assert.throws(() => overlayLocal(base, { merge: { by: "agent" } }), /merge/);
  assert.throws(() => overlayLocal(base, { execution: { default: "cloud" } }), /execution\.default/);
  assert.throws(() => overlayLocal(base, { triggers: [] }), /triggers/);
  assert.throws(() => overlayLocal(base, { repositories: { name: "x" } }), /一覧にする/);
});

test("PC だけの設定: 重ねた後も確かめる（名前の重なりなど）", () => withEnv(() => {
  const p = dir("repositories:\n  - { name: hello, stack: web }\n  - { name: Hello, stack: web }\n");
  assert.throws(() => loadConfig(p));
}));
