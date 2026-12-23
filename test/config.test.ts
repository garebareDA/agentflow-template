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

test("comment_from は GitHub ID の一覧だけ。全員やボットは書けない", () => {
  const c = base();
  c.review_response.comment_from = ["some-friend"];
  assert.doesNotThrow(() => validateConfig(c));
  for (const bad of ["all", ["*"], ["helper[bot]"], [""], [1]]) {
    c.review_response.comment_from = bad;
    assert.throws(() => validateConfig(c), /comment_from/);
  }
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

test("planner.enabled は真偽値", () => {
  const raw = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, any>;
  raw.planner = { enabled: "yes" };
  assert.throws(() => validateConfig(raw), /planner\.enabled/);
  raw.planner = { enabled: true };
  assert.equal(validateConfig(raw).planner?.enabled, true);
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

const repoNames = (c: any) => { c.repositories = [{ name: "hello", stack: "web" }]; return c; };

test("schedule と file_change のトリガーを確かめる", () => {
  const ok = repoNames(base());
  ok.triggers.push(
    { type: "schedule", name: "weekly", cron: "0 9 * * 1", repo: "hello", title: "依存の更新", criteria: ["テストが通る"] },
    { type: "file_change", name: "product", paths: ["docs/product.md"], repo: "hello", title: "方針の変更を見直す" },
  );
  assert.doesNotThrow(() => validateConfig(ok));

  const bad = (t: Record<string, unknown>, re: RegExp) => {
    const c = repoNames(base());
    c.triggers.push(t);
    assert.throws(() => validateConfig(c), re);
  };
  bad({ type: "schedule", name: "w", cron: "0 9 * *", repo: "hello", title: "x" }, /cron/);
  bad({ type: "schedule", name: "w", cron: "0 9 * * 1", repo: "nope", title: "x" }, /repo/);
  bad({ type: "schedule", cron: "0 9 * * 1", repo: "hello", title: "x" }, /name/);
  bad({ type: "schedule", name: "w", cron: "0 9 * * 1", repo: "hello" }, /title/);
  bad({ type: "file_change", name: "f", paths: ["../x"], repo: "hello", title: "x" }, /paths/);
  bad({ type: "file_change", name: "f", paths: [":(top)x"], repo: "hello", title: "x" }, /paths/);
  bad({ type: "file_change", name: "f", paths: [], repo: "hello", title: "x" }, /paths/);
  bad({ type: "file_change", name: "f", paths: ["a"], repo: "hello", title: "x", criteria: "書いた" }, /criteria/);

  const dup = repoNames(base());
  dup.triggers.push(
    { type: "schedule", name: "same", cron: "0 9 * * 1", repo: "hello", title: "x" },
    { type: "file_change", name: "same", paths: ["a"], repo: "hello", title: "y" },
  );
  assert.throws(() => validateConfig(dup), /重なって/);
});

test("手元だけのときの CI は remote のないリポジトリに、コマンドの一覧で書く", () => {
  const ok = base();
  ok.repositories = [{ name: "hello", stack: "web", ci: { install: "npm ci", commands: ["npm test"], timeout_minutes: 10 } }];
  assert.equal(validateConfig(ok).repositories[0]!.ci!.commands[0], "npm test");
  const remote = base();
  remote.repositories = [{ name: "w", stack: "web", remote: "git@github.com:a/w.git", ci: { commands: ["npm test"] } }];
  assert.throws(() => validateConfig(remote), /remote のないリポジトリだけ/);
  const empty = base();
  empty.repositories = [{ name: "hello", stack: "web", ci: { commands: [] } }];
  assert.throws(() => validateConfig(empty), /commands/);
  const long = base();
  long.repositories = [{ name: "hello", stack: "web", ci: { commands: ["npm test"], timeout_minutes: 999 } }];
  assert.throws(() => validateConfig(long), /timeout_minutes/);
});

test("複数のリポジトリ: 名前は重ねない（大文字と小文字だけの違いも）", () => {
  const c = base();
  c.repositories = [{ name: "web", stack: "web" }, { name: "game", stack: "game-unity" }];
  assert.doesNotThrow(() => validateConfig(c));
  c.repositories = [{ name: "web", stack: "web" }, { name: "Web", remote: "git@github.com:me/web.git", stack: "web" }];
  assert.throws(() => validateConfig(c), /name が重なっている: web と Web/);
});

test("複数のリポジトリ: execution.repos と github_issue の repos は一覧にある名前だけ", () => {
  const c = base();
  c.repositories = [
    { name: "web", remote: "git@github.com:me/web.git", stack: "web" },
    { name: "hello", stack: "web" },
  ];
  c.execution.repos = { web: "cloud", hello: "local" };
  c.triggers = [{ type: "github_issue", repos: ["web"] }];
  assert.doesNotThrow(() => validateConfig(c));
  c.execution.repos = { wbe: "cloud" };
  assert.throws(() => validateConfig(c), /execution\.repos の wbe が repositories にない/);
  c.execution.repos = {};
  c.triggers = [{ type: "github_issue", repos: ["game"] }];
  assert.throws(() => validateConfig(c), /github_issue の repos は repositories にある名前にする: game/);
  c.triggers = [{ type: "github_issue", repos: ["hello"] }];
  assert.throws(() => validateConfig(c), /手元だけのリポジトリは書けない/);
});

test("default_branch はブランチの名前", () => {
  const c = base();
  c.repositories = [{ name: "web", stack: "web", default_branch: "develop" }];
  assert.doesNotThrow(() => validateConfig(c));
  c.repositories = [{ name: "web", stack: "web", default_branch: "--upload-pack=x" }];
  assert.throws(() => validateConfig(c), /default_branch/);
});
