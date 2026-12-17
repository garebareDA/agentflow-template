import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { ConfigError, execModeFor, isLocalRepo, validateConfig } from "../taskdb/src/config.js";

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

test("remote のないリポジトリは手元だけで回す。GitHub 以外の remote は受け付けない", () => {
  const c = base();
  c.repositories = [{ name: "hello", stack: "web" }, { name: "web", remote: "git@github.com:me/web.git", stack: "web" }];
  const cfg = validateConfig(c);
  assert.equal(isLocalRepo(cfg.repositories[0]!), true);
  assert.equal(isLocalRepo(cfg.repositories[1]!), false);
  c.repositories = [{ name: "x", remote: "https://example.com/me/x.git", stack: "web" }];
  assert.throws(() => validateConfig(c), /remote は GitHub/);
});

test("notify.digest を確かめる", () => {
  const off = base();
  off.notify.digest = false;
  assert.doesNotThrow(() => validateConfig(off));
  const badHour = base();
  badHour.notify.digest = { hour: 24 };
  assert.throws(() => validateConfig(badHour), /hour/);
  const localRepo = base();
  localRepo.repositories = [{ name: "hello", stack: "web" }];
  localRepo.notify.digest = { repo: "hello" };
  assert.throws(() => validateConfig(localRepo), /GitHub のリポジトリ/);
});
