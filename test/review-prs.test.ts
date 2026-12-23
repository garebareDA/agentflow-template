import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { validateConfig } from "../taskdb/src/config.js";
import { closeReview, listReviewPrs, openReview } from "../taskdb/src/review-prs.js";

const ID = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const gsh = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, stdio: "pipe", env: { ...process.env, ...ID } }).toString().trim();

/** GitHub の代わりの bare リポジトリに、PR #7 を refs/pull/7/head として置く。 */
function setup() {
  const root = mkdtempSync(join(tmpdir(), "af-review-"));
  const bare = join(root, "gh", "me", "web.git");
  const seed = join(root, "seed");
  mkdirSync(join(root, "gh", "me"), { recursive: true });
  mkdirSync(seed);
  gsh(root, "init", "-q", "--bare", "-b", "main", bare);
  gsh(seed, "init", "-q", "-b", "main");
  const commit = (text: string) => {
    writeFileSync(join(seed, "a.txt"), text);
    gsh(seed, "add", ".");
    gsh(seed, "commit", "-q", "-m", text);
  };
  commit("main");
  gsh(seed, "push", "-q", bare, "main");
  mkdirSync(join(root, "repositories"));
  gsh(root, "clone", "-q", bare, join(root, "repositories", "web"));
  const pushPr = (text: string) => { commit(text); gsh(seed, "push", "-q", "-f", bare, "HEAD:refs/pull/7/head"); };
  pushPr("pr 1");
  const raw = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, any>;
  raw.repositories = [{ name: "web", remote: "git@github.com:me/web.git", stack: "web" }, { name: "hello", stack: "web" }];
  const env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${join(root, "gh", "me")}/.insteadOf`, GIT_CONFIG_VALUE_0: "git@github.com:me/" };
  return { root, cfg: validateConfig(raw), env, pushPr };
}

const row = (slug: string, number: number) => ({
  number, title: `題 ${number}`, repository: { name: "x", nameWithOwner: slug }, author: { login: "bob" },
  updatedAt: "2026-01-01T00:00:00Z", isDraft: false, url: `https://github.com/${slug}/pull/${number}`,
});

test("review list: repositories にあるものだけ名前を付ける（大文字と小文字は区別しない）", async () => {
  const { root, cfg } = setup();
  let asked: string[] = [];
  const gh = async (a: string[]) => { asked = a; return JSON.stringify([row("Me/Web", 7), row("other/api", 3)]); };
  const list = await listReviewPrs(root, cfg, { gh });
  assert.ok(asked.includes("--review-requested=@me"));
  assert.deepEqual(list.map((p) => [p.slug, p.number, p.repo, p.worktree]), [["Me/Web", 7, "web", null], ["other/api", 3, null, null]]);
});

test("review open: 取り出し、PR が進めばそろえ、手を入れた跡があれば触らない。人のリポジトリは変えない", async () => {
  const { root, cfg, env, pushPr } = setup();
  const human = join(root, "repositories", "web");
  const before = gsh(human, "for-each-ref");
  const a = await openReview(root, cfg, "web", 7, { env });
  assert.equal(a.state, "created");
  assert.equal(readFileSync(join(a.path, "a.txt"), "utf8"), "pr 1");
  assert.equal(gsh(a.path, "diff", "--name-only", `${a.base}...HEAD`), "a.txt");
  const gh = async () => JSON.stringify([row("me/web", 7)]);
  assert.equal((await listReviewPrs(root, cfg, { gh }))[0]!.worktree, a.path);
  assert.equal((await openReview(root, cfg, "web", 7, { env })).state, "same");

  pushPr("pr 2");
  assert.equal((await openReview(root, cfg, "web", 7, { env })).state, "updated");
  assert.equal(readFileSync(join(a.path, "a.txt"), "utf8"), "pr 2");

  writeFileSync(join(a.path, "memo.txt"), "x");
  pushPr("pr 3");
  await assert.rejects(openReview(root, cfg, "web", 7, { env }), /手を入れた跡/);
  await assert.rejects(closeReview(root, cfg, "web", 7, { env }), /手を入れた跡/);
  assert.ok(existsSync(join(a.path, "memo.txt")));

  assert.equal(gsh(human, "for-each-ref"), before);
  assert.equal(gsh(human, "worktree", "list").split("\n").length, 1);
});

test("review close: 片付けた後に、もう一度取り出せる。取り出すときにフックを動かさない", async () => {
  const { root, cfg, env } = setup();
  const a = await openReview(root, cfg, "web", 7, { env });
  assert.equal(await closeReview(root, cfg, "web", 7, { env }), a.path);
  assert.ok(!existsSync(a.path));
  writeFileSync(join(root, ".worktrees", "_review", "_mirror", "web", ".git", "hooks", "post-checkout"),
    `#!/bin/sh\ntouch '${root}/ran'\n`, { mode: 0o755 });
  assert.equal((await openReview(root, cfg, "web", 7, { env })).state, "created");
  assert.ok(!existsSync(join(root, "ran")));
});

test("review open: 一覧にないリポジトリ、GitHub でないもの、変な番号は止める", async () => {
  const { root, cfg, env } = setup();
  await assert.rejects(openReview(root, cfg, "nope", 7, { env }), /repositories に nope がない/);
  await assert.rejects(openReview(root, cfg, "hello", 7, { env }), /GitHub のリポジトリではない/);
  await assert.rejects(openReview(root, cfg, "web", Number("../x"), { env }), /PR の番号/);
});
