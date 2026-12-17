import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { ConfigError, execModeFor, validateConfig } from "../taskdb/src/config.js";

const base = () => parse(readFileSync("agentflow.yml", "utf8"));

test("同梱の agentflow.yml は通る", () => {
  assert.doesNotThrow(() => validateConfig(base()));
});

test("merge.by を human 以外にはできない", () => {
  const c = base();
  c.merge.by = "agent";
  assert.throws(() => validateConfig(c), ConfigError);
});

test("守るパスから agentflow.yml を外せない", () => {
  const c = base();
  c.protected_paths = c.protected_paths.filter((p: string) => p !== "agentflow.yml");
  assert.throws(() => validateConfig(c), /protected_paths/);
});

test("インストール時のスクリプトは止めたまま", () => {
  const c = base();
  c.dependencies.install_scripts = true;
  assert.throws(() => validateConfig(c), /install_scripts/);
});

test("cloud の network を full にできない", () => {
  const c = base();
  c.execution.cloud.network = "full";
  assert.throws(() => validateConfig(c), /full/);
});

test("作業場所はタスク、リポジトリ、既定値の順で決まる", () => {
  const c = validateConfig(base());
  c.execution.repos = { web: "cloud" };
  assert.equal(execModeFor(c, "web"), "cloud");
  assert.equal(execModeFor(c, "game"), "local");
  assert.equal(execModeFor(c, "web", "local"), "local");
});
