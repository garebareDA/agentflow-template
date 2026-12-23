// watcher の GitHub のトークンの選び方（.env の設定 → gh のログイン）
import assert from "node:assert/strict";
import { test } from "node:test";
import { findTokens, GhLogin, StaticToken } from "../watcher/src/github.js";

test("GITHUB_TOKEN があれば、gh には聞かない", async () => {
  let asked = 0;
  const t = await findTokens({ GITHUB_TOKEN: "pat" }, new GhLogin(async () => { asked++; return "gh"; }));
  assert.ok(t instanceof StaticToken);
  assert.equal(await t.token(), "pat");
  assert.equal(asked, 0);
});

test(".env に設定がなければ（空でも）gh のログインを使う", async () => {
  const t = await findTokens({ GITHUB_TOKEN: "" }, new GhLogin(async () => "gh-token\n"));
  assert.ok(t instanceof GhLogin);
  assert.equal(await t.token(), "gh-token");
});

test("gh がないか、ログインしていなければ null", async () => {
  assert.equal(await findTokens({}, new GhLogin(async () => { throw new Error("ENOENT"); })), null);
  assert.equal(await findTokens({}, new GhLogin(async () => "\n")), null);
});

test("gh のトークンは10分覚え、過ぎたら聞き直す", async () => {
  let now = 0;
  let n = 0;
  const gh = new GhLogin(async () => `t${++n}`, () => now);
  assert.equal(await gh.token(), "t1");
  now = 9 * 60_000;
  assert.equal(await gh.token(), "t1");
  now = 11 * 60_000;
  assert.equal(await gh.token(), "t2");
});

test("gh の失敗の中身（トークンが混ざるかもしれない）をエラーに載せない", async () => {
  const gh = new GhLogin(async () => { throw new Error("secret-value"); });
  await assert.rejects(gh.token(), (e: Error) => !e.message.includes("secret-value") && e.message.includes("gh auth login"));
});
