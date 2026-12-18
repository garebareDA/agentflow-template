import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { validateConfig } from "../taskdb/src/config.js";
import { formatStatuses, githubSlug, isProblem, strayRepos, syncRepos } from "../taskdb/src/repos.js";

const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };

function gsh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: "pipe", env: { ...process.env, ...GIT_ENV } }).toString().trim();
}

/** GitHub の代わりに、手元の bare リポジトリを owner/name で置く。 */
function fakeGithub(root: string, ...names: string[]): NodeJS.ProcessEnv {
  const gh = join(root, "gh", "me");
  mkdirSync(gh, { recursive: true });
  for (const n of names) {
    const seed = join(root, "seed", n);
    gsh(root, "init", "-q", "--bare", "-b", "main", join(gh, `${n}.git`));
    mkdirSync(seed, { recursive: true });
    gsh(seed, "init", "-q", "-b", "main");
    writeFileSync(join(seed, "README.md"), `${n}\n`);
    gsh(seed, "add", ".");
    gsh(seed, "commit", "-q", "-m", "init");
    gsh(seed, "push", "-q", join(gh, `${n}.git`), "main");
  }
  // git@github.com:me/<名前>.git を手元の bare に向ける
  return { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${join(root, "gh", "me")}/.insteadOf`, GIT_CONFIG_VALUE_0: "git@github.com:me/" };
}

function config(repos: unknown[]) {
  const raw = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, any>;
  raw.repositories = repos;
  return validateConfig(raw);
}

test("GitHub の remote は https と ssh を同じものとみる", () => {
  assert.equal(githubSlug("git@github.com:Me/Web.git"), "me/web");
  assert.equal(githubSlug("https://github.com/me/web"), "me/web");
  assert.equal(githubSlug("https://example.com/me/web.git"), null);
});

test("repos sync: 複数の GitHub のリポジトリを clone し、2回目は fetch する。手元だけのものは置いてあるか見るだけ", async () => {
  const root = mkdtempSync(join(tmpdir(), "af-repos-"));
  const env = fakeGithub(root, "web", "game");
  mkdirSync(join(root, "repositories"));
  const hello = join(root, "repositories", "hello");
  mkdirSync(hello);
  gsh(hello, "init", "-q", "-b", "main");
  gsh(hello, "commit", "-q", "--allow-empty", "-m", "init");
  mkdirSync(join(root, "repositories", "old"));
  const cfg = config([
    { name: "web", remote: "git@github.com:me/web.git", stack: "web" },
    { name: "game", remote: "git@github.com:me/game.git", stack: "game-unity" },
    { name: "hello", stack: "web" },
    { name: "todo", stack: "web" },
  ]);

  const before = await syncRepos(root, cfg, { network: false, env });
  assert.deepEqual(before.map((s) => [s.name, s.state]), [["web", "missing"], ["game", "missing"], ["hello", "ok"], ["todo", "missing"]]);

  const first = await syncRepos(root, cfg, { env, quiet: true });
  assert.deepEqual(first.map((s) => [s.name, s.state]), [["web", "cloned"], ["game", "cloned"], ["hello", "ok"], ["todo", "missing"]]);
  assert.equal(readFileSync(join(root, "repositories", "game", "README.md"), "utf8"), "game\n");
  assert.match(first[3]!.note, /local-demo-repo\.sh todo/);

  const second = await syncRepos(root, cfg, { env, quiet: true, only: ["web", "game"] });
  assert.deepEqual(second.map((s) => [s.name, s.state]), [["web", "fetched"], ["game", "fetched"]]);
  assert.equal(second.some(isProblem), false);

  assert.deepEqual(strayRepos(root, cfg), ["old"]);
  assert.match(formatStatuses(first, ["old"]), /repositories\/old は agentflow\.yml にない/);
  await assert.rejects(syncRepos(root, cfg, { only: ["nope"] }), /repositories にない: nope/);
});

test("repos sync: origin が agentflow.yml と違うリポジトリは触らない", async () => {
  const root = mkdtempSync(join(tmpdir(), "af-repos-"));
  const env = fakeGithub(root, "web");
  mkdirSync(join(root, "repositories"));
  gsh(join(root, "repositories"), "clone", "-q", join(root, "gh", "me", "web.git"), "web");
  gsh(join(root, "repositories", "web"), "remote", "set-url", "origin", "git@github.com:someone/else.git");
  const cfg = config([{ name: "web", remote: "git@github.com:me/web.git", stack: "web" }]);
  const [s] = await syncRepos(root, cfg, { env, quiet: true });
  assert.equal(s!.state, "origin_mismatch");
  assert.ok(isProblem(s!));
});

test("repos sync: 既定のブランチがないと知らせる", async () => {
  const root = mkdtempSync(join(tmpdir(), "af-repos-"));
  const dir = join(root, "repositories", "hello");
  mkdirSync(dir, { recursive: true });
  gsh(dir, "init", "-q", "-b", "trunk");
  gsh(dir, "commit", "-q", "--allow-empty", "-m", "init");
  const [s] = await syncRepos(root, config([{ name: "hello", stack: "web" }]));
  assert.equal(s!.state, "no_branch");
  const [t] = await syncRepos(root, config([{ name: "hello", stack: "web", default_branch: "trunk" }]));
  assert.equal(t!.state, "ok");
});

test("watcher: repositories/ にないリポジトリのタスクは、そのタスクだけ人に返す", async () => {
  const { missingRepo } = await import("../watcher/src/index.js");
  const root = mkdtempSync(join(tmpdir(), "af-repos-"));
  mkdirSync(join(root, "repositories", "hello"), { recursive: true });
  const cfg = config([
    { name: "hello", stack: "web" },
    { name: "web", remote: "git@github.com:me/web.git", stack: "web" },
  ]);
  cfg.execution.local.runner = "docker";
  const d = { cfg, root } as Parameters<typeof missingRepo>[0];
  const task = (repo: string) => ({ repo }) as Parameters<typeof missingRepo>[1];
  assert.equal(missingRepo(d, task("hello")), null);
  assert.match(missingRepo(d, task("web"))!, /repositories\/web がない。npm run af -- repos sync/);
  cfg.execution.local.runner = "dry-run";
  assert.equal(missingRepo(d, task("web")), null);
});
