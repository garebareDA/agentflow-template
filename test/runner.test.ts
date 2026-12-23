import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkChanges, guardProblems, matches } from "../watcher/src/guard.js";
import { commitsAhead, diffStat, ensureWorktree, isDirty, parseRemote } from "../watcher/src/git.js";
import { appJwt } from "../watcher/src/github.js";
import { dockerArgs, gitCommonDir, parseClaudeOutput, readReport, writeJobFiles, type Job } from "../watcher/src/runner.js";
import { judgeRun, workRepo } from "../watcher/src/build.js";
import { validateConfig } from "../taskdb/src/config.js";
import { parse } from "yaml";

const protectedPaths = [".github/workflows/", "AGENTS.md", "tests/acceptance/", "docs/product.md"];
const deps = ["package.json", "package-lock.json", "Packages/manifest.json"];

test("守るパスと依存ファイルに当たる", () => {
  assert.ok(matches(".github/workflows/ci.yml", protectedPaths));
  assert.ok(matches("tests/acceptance/login.test.ts", protectedPaths));
  assert.ok(matches("AGENTS.md", protectedPaths));
  assert.ok(!matches("src/AGENTS.md.bak", protectedPaths));
  assert.ok(matches("apps/web/package.json", deps));
  assert.ok(!matches("src/app.ts", [...protectedPaths, ...deps]));
});

test("差分の確かめ", () => {
  const g = checkChanges(["src/a.ts", "package.json"], 500, { protectedPaths, dependencyFiles: deps, maxDiffLines: 400 });
  assert.deepEqual(g.dependencyHits, ["package.json"]);
  assert.ok(g.tooLarge);
  assert.equal(guardProblems(g, 400).length, 2);
  const ok = checkChanges(["src/a.ts"], 10, { protectedPaths, dependencyFiles: deps, maxDiffLines: 400 });
  assert.equal(guardProblems(ok, 400).length, 0);
});

test("remote を読む", () => {
  assert.deepEqual(parseRemote("git@github.com:me/my-web.git"), { owner: "me", name: "my-web", https: "https://github.com/me/my-web.git" });
  assert.equal(parseRemote("https://github.com/me/game").name, "game");
  assert.throws(() => parseRemote("https://example.com/x/y"));
});

const job: Job = {
  taskId: "t_1", runId: 7, role: "builder", prompt: "p", worktree: "/w/t", gitCommonDir: "/r/.git",
  outDir: "/o", timeoutMinutes: 10,
};
const opts = {
  image: "agentflow-agent:latest", network: "limited" as const, internalNetwork: "agentflow-agents",
  proxyUrl: "http://agentflow-egress:3128", agentflowDir: "/tpl", memory: "4g", cpus: "2", heartbeatMs: 1000,
};

test("docker の引数に秘密の値を出さない", () => {
  const args = dockerArgs(job, opts, "n", { CLAUDE_CODE_OAUTH_TOKEN: "secret-value", GITHUB_TOKEN: "gh-secret" });
  const joined = args.join(" ");
  assert.ok(!joined.includes("secret-value"));
  assert.ok(!joined.includes("gh-secret"));
  assert.ok(!joined.includes("GITHUB_TOKEN"));        // GitHub のトークンは渡さない
  assert.ok(!joined.includes("DATABASE_URL"));        // DB の接続も渡さない
  assert.ok(args.includes("CLAUDE_CODE_OAUTH_TOKEN"));
  assert.ok(joined.includes("--network agentflow-agents"));
  assert.ok(joined.includes("--cap-drop ALL"));
  assert.ok(joined.includes("/tpl/.claude:/agentflow/.claude:ro"));   // agent-rules.md はこの中
  assert.ok(!joined.includes("AGENTS.md"));                          // テンプレートの AGENTS.md（人と AI の決まり）は渡さない
});

test("tools_image は /tools にだけ重ね、書かなければ付けない", () => {
  const args = dockerArgs({ ...job, toolsImage: "wii-mruby" }, opts, "n", {});
  assert.equal(args[args.indexOf("--mount") + 1], "type=image,source=wii-mruby,destination=/tools");
  assert.equal(args.at(-1), "agentflow-agent:latest");   // 動かす image は変わらない
  assert.ok(!dockerArgs(job, opts, "n", {}).includes("--mount"));
});

test("tools_image に、マウントの指定を足せる名前は書けない", () => {
  const base = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, unknown>;
  const cfg = (tools_image: unknown) => ({ ...base, repositories: [{ name: "x", stack: "common", tools_image }] });
  assert.equal(validateConfig(cfg("ghcr.io/me/tools:1.2")).repositories[0]!.tools_image, "ghcr.io/me/tools:1.2");
  for (const bad of ["a,destination=/agentflow", "a b", "-x", "", 1]) assert.throws(() => validateConfig(cfg(bad)), /tools_image/);
});

test("元の .git の config と hooks は読み取り専用で渡す", () => {
  const joined = dockerArgs(job, opts, "n", {}).join(" ");
  assert.ok(joined.includes("/r/.git:/r/.git:rw"));
  assert.ok(joined.includes("/r/.git/config:/r/.git/config:ro"));
  assert.ok(joined.includes("/r/.git/hooks:/r/.git/hooks:ro"));
});

test("network none では出口を付けない", () => {
  const args = dockerArgs(job, { ...opts, network: "none" }, "n", {});
  assert.ok(args.join(" ").includes("--network none"));
  assert.ok(!args.join(" ").includes("HTTPS_PROXY"));
});

test("claude の出力から費用を読む", () => {
  const out = 'noise\n{"type":"result","total_cost_usd":0.42,"is_error":false,"result":"ok"}\n';
  assert.deepEqual(parseClaudeOutput(out), { costUsd: 0.42, isError: false });
  assert.deepEqual(parseClaudeOutput("not json"), { costUsd: null, isError: false });
});

test("報告を読む。形が違えば null", () => {
  const dir = mkdtempSync(join(tmpdir(), "af-out-"));
  assert.equal(readReport(dir), null);
  writeFileSync(join(dir, "result.json"), JSON.stringify({ status: "merge-it-now", summary: "x" }));
  assert.equal(readReport(dir), null);
  writeFileSync(join(dir, "result.json"), JSON.stringify({
    status: "done", summary: "x".repeat(10_000), verdict: "approve", items: [{ body: "a", line: "3" }], passed: [0, "1"],
  }));
  const r = readReport(dir)!;
  assert.equal(r.summary.length, 4000);
  assert.equal(r.items![0]!.line, undefined);
  assert.deepEqual(r.passed, [0]);
});

test("実行の結果の判断", () => {
  const base = { exitCode: 0, timedOut: false, stopped: false, costUsd: 0, log: "" };
  assert.equal(judgeRun({ ...base, stopped: true, report: null }).next, "stop");
  assert.equal(judgeRun({ ...base, timedOut: true, report: null }).next, "retry");
  assert.equal(judgeRun({ ...base, report: null }).next, "retry");
  assert.equal(judgeRun({ ...base, report: { status: "needs_human", summary: "", question: "色は?" } }).note, "色は?");
  assert.equal(judgeRun({ ...base, report: { status: "done", summary: "済" } }).next, "check");
  assert.equal(judgeRun({ ...base, exitCode: 1, report: { status: "done", summary: "" } }).next, "retry");
});

test("GitHub App の JWT は鍵で確かめられる", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwt = appJwt("123", privateKey.export({ type: "pkcs1", format: "pem" }).toString(), 1_700_000_000);
  const [h, p, s] = jwt.split(".");
  const v = createVerify("RSA-SHA256");
  v.update(`${h}.${p}`);
  assert.ok(v.verify(publicKey, Buffer.from(s!, "base64url")));
  const payload = JSON.parse(Buffer.from(p!, "base64url").toString()) as { iss: string; exp: number; iat: number };
  assert.equal(payload.iss, "123");
  assert.ok(payload.exp - payload.iat <= 600);
});

function sh(cwd: string, ...args: string[]) {
  execFileSync("git", args, { cwd, stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
}

test("worktree を作り、差分を数える", async () => {
  const root = mkdtempSync(join(tmpdir(), "af-git-"));
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  const repo = join(root, "repositories", "web");
  sh(root, "init", "-q", "--bare", "-b", "main", origin);
  sh(root, "init", "-q", "-b", "main", seed);
  writeFileSync(join(seed, "README.md"), "hi\n");
  sh(seed, "add", ".");
  sh(seed, "commit", "-q", "-m", "init");
  sh(seed, "push", "-q", origin, "main");
  mkdirSync(join(root, "repositories"));
  sh(root, "clone", "-q", origin, repo);

  const wt = await ensureWorktree({ repoDir: repo, worktreesDir: join(root, ".worktrees"), repo: "web",
    taskId: "t_1", branch: "agent/t_1/try-1", baseBranch: "main" });
  assert.match(wt.path, /agent__t_1__try-1$/);
  assert.equal(gitCommonDir(wt.path), join(repo, ".git"));
  assert.equal(await commitsAhead(wt.path, wt.baseSha), 0);

  writeFileSync(join(wt.path, "a.ts"), "export const a = 1;\nexport const b = 2;\n");
  assert.ok(await isDirty(wt.path));
  sh(wt.path, "add", ".");
  sh(wt.path, "commit", "-q", "-m", "a");
  assert.equal(await commitsAhead(wt.path, wt.baseSha), 1);
  assert.deepEqual(await diffStat(wt.path, wt.baseSha), { files: ["a.ts"], lines: 2 });

  // 2回目は同じ worktree をそのまま使う
  const again = await ensureWorktree({ repoDir: repo, worktreesDir: join(root, ".worktrees"), repo: "web",
    taskId: "t_1", branch: "agent/t_1/try-1", baseBranch: "main" });
  assert.equal(again.path, wt.path);
});

test("結果に書いたメモリとタスクの提案を読む（形の違うものは捨てる）", () => {
  const dir = mkdtempSync(join(tmpdir(), "af-report-"));
  writeFileSync(join(dir, "result.json"), JSON.stringify({
    status: "done", summary: "x",
    memories: [
      { kind: "lesson", scope: "repo", body: "a".repeat(2000) },
      { kind: "rule", scope: "repo", body: "kind が違う" },
      { kind: "fact", scope: "global", body: "global は書けない" },
      ...Array.from({ length: 8 }, (_, i) => ({ kind: "fact", scope: "task", body: `m${i}` })),
    ],
    tasks: [
      { title: "条件なし", criteria: [] },
      { title: "直す", criteria: ["通る", 3, ""], why: "壊れている" },
    ],
    memory_rejects: ["m_1", 2],
  }));
  const r = readReport(dir)!;
  assert.equal(r.memories!.length, 5);
  assert.equal(r.memories![0]!.body.length, 1000);
  assert.ok(r.memories!.every((m) => m.scope !== ("global" as string)));
  assert.deepEqual(r.tasks, [{ title: "直す", criteria: ["通る"], why: "壊れている" }]);
  assert.deepEqual(r.memory_rejects, ["m_1"]);
});

test("GitHub のリポジトリ: 前の版が人のリポジトリから作った worktree は、写しに移るときに片付ける", async () => {
  const root = mkdtempSync(join(tmpdir(), "af-legacy-"));
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  gsh(root, "init", "-q", "--bare", "-b", "main", origin);
  gsh(root, "init", "-q", "-b", "main", seed);
  writeFileSync(join(seed, "a.txt"), "a\n");
  gsh(seed, "add", ".");
  gsh(seed, "commit", "-q", "-m", "init");
  gsh(seed, "push", "-q", origin, "main");
  const human = join(root, "repositories", "web");
  mkdirSync(join(root, "repositories"));
  gsh(root, "clone", "-q", origin, human);
  const legacy = join(root, ".worktrees", "web", "agent__old__try-1");
  mkdirSync(join(root, ".worktrees", "web"), { recursive: true });
  gsh(human, "worktree", "add", "-q", "-b", "agent/old/try-1", legacy);
  const raw = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, any>;
  raw.repositories = [{ name: "web", remote: "git@github.com:me/web.git", stack: "web" }];

  const dir = await workRepo(root, validateConfig(raw), validateConfig(raw).repositories[0]!);
  assert.equal(dir, join(root, ".worktrees", "_mirror", "web"));
  assert.equal(existsSync(legacy), false);
  assert.equal(gsh(human, "worktree", "list").split("\n").length, 1);
  assert.equal(gsh(dir, "remote", "get-url", "origin"), origin);
  assert.ok(gsh(dir, "rev-parse", "origin/main"));
});

function gsh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).toString().trim();
}

test("/out に置くファイルは名前だけ。読んだメモリの id は形を確かめる", () => {
  const dir = mkdtempSync(join(tmpdir(), "af-files-"));
  writeJobFiles(dir, { "memories.md": "本文" });
  assert.equal(readFileSync(join(dir, "memories.md"), "utf8"), "本文");
  assert.throws(() => writeJobFiles(dir, { "../x.md": "x" }), /置けない/);
  assert.throws(() => writeJobFiles(dir, { "prompt.md": "x" }), /置けない/);
  writeFileSync(join(dir, "result.json"), JSON.stringify({ status: "done", summary: "s", memories_read: ["m_1", 3, "../x", "m_2"] }));
  assert.deepEqual(readReport(dir)!.memories_read, ["m_1", "m_2"]);
});
