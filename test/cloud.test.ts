// cloud のランナー。本物のサーバーと Docker は使わず、docker と claude を差し替えて、
// bundle を送ってコミットを受け取るまでを、本物の runner/run-agent.sh で確かめる。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { validateConfig } from "../taskdb/src/config.js";
import { CloudRunner, cloudCreateArgs, makeCloud, takeCommits, type CloudOptions } from "../watcher/src/cloud.js";
import type { Job } from "../watcher/src/runner.js";

const RUN_AGENT = resolve("runner/run-agent.sh");
// Nix の試験の箱には /usr/bin/env がないので、bash の場所を直に書く
const BASH = execFileSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).trim();

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd, encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  }).trim();
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "af-cloud-repo-"));
  sh(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "a\n");
  sh(dir, "add", "a.txt");
  sh(dir, "commit", "-qm", "first");
  return dir;
}

/** docker の代わり。コンテナの中身は root/<名前> に置き、start で run-agent.sh を動かす。 */
function fakeDocker(): { bin: string; log: string; root: string } {
  const dir = mkdtempSync(join(tmpdir(), "af-cloud-bin-"));
  const root = join(dir, "containers");
  const log = join(dir, "docker.log");
  mkdirSync(root);
  writeFileSync(join(dir, "claude"), `#!${BASH}
set -e
case "\${FAKE_CLAUDE:-commit}" in
  commit) echo "from cloud" > cloud.txt; git add cloud.txt; git commit -qm "cloud の変更" ;;
  dirty) echo "x" > dirty.txt ;;
  none) ;;
esac
echo '{"status":"done","summary":"できた"}' > "$AGENTFLOW_OUT/result.json"
echo '{"type":"result","total_cost_usd":0.25,"is_error":false}'
`);
  writeFileSync(join(dir, "docker"), `#!${BASH}
set -e
echo "$*" >> "${log}"
[ "$1" = "--host" ] && shift 2
cmd=$1; shift
case "$cmd" in
  create)
    name=""; while [ $# -gt 0 ]; do if [ "$1" = "--name" ]; then name=$2; fi; shift; done
    mkdir -p "${root}/$name"; echo "id-$name" ;;
  cp)
    [ "$1" = "-a" ] && shift
    src=$1; dst=$2
    if [[ "$dst" == *:/ ]]; then cp -a "$src" "${root}/\${dst%%:*}/"
    else n=\${src%%:*}; p=\${src#*:}; cp -a "${root}/$n$p" "$dst"; fi ;;
  start)
    n=$2; c="${root}/$n"; mkdir -p "$c/home"
    HOME="$c/home" PATH="${dir}:$PATH" AGENTFLOW_BUNDLE=1 AGENTFLOW_IN="$c/in" AGENTFLOW_OUT="$c/out" \\
      AGENTFLOW_WORK="$c/work" AGENTFLOW_DIR="$c/agentflow" \\
      GIT_AUTHOR_NAME=bot GIT_AUTHOR_EMAIL=bot@x GIT_COMMITTER_NAME=bot GIT_COMMITTER_EMAIL=bot@x \\
      bash "${RUN_AGENT}" ;;
  rm) rm -rf "${root}/\${@: -1}" ;;
  kill|version|image|network) exit "\${FAKE_DOCKER_FAIL:-0}" ;;
esac
`);
  chmodSync(join(dir, "claude"), 0o755);
  chmodSync(join(dir, "docker"), 0o755);
  return { bin: join(dir, "docker"), log, root };
}

function options(docker: string): CloudOptions {
  return {
    host: "ssh://agent@server.example", image: "agentflow-agent:latest", network: "limited",
    internalNetwork: "agentflow-agents", proxyUrl: "http://agentflow-egress:3128", agentflowDir: resolve("."),
    memory: "4g", cpus: "2", heartbeatMs: 60_000, docker, maxParallel: 1, maxMinutes: 30,
  };
}

function job(worktree: string, taskId = "t_cloud"): Job {
  return {
    taskId, runId: 1, role: "builder", prompt: "ファイルを足す", worktree, gitCommonDir: join(worktree, ".git"),
    outDir: mkdtempSync(join(tmpdir(), "af-cloud-out-")), timeoutMinutes: 60,
  };
}

test("cloud: サーバーには PC のパスも秘密の値も渡さず、ssh の Docker に頼む", () => {
  const args = cloudCreateArgs(job("/home/me/wt"), options("docker"), "agentflow-t-1", { CLAUDE_CODE_OAUTH_TOKEN: "secret" });
  assert.equal(args[0], "create");
  assert.ok(!args.includes("-v"), "PC のパスをマウントしない");
  assert.ok(!args.join(" ").includes("/home/me/wt"));
  assert.ok(!args.join(" ").includes("secret"), "秘密は名前だけ");
  assert.ok(args.includes("CLAUDE_CODE_OAUTH_TOKEN"));
  assert.ok(args.includes("AGENTFLOW_BUNDLE=1"));
  assert.equal(args[args.indexOf("--network") + 1], "agentflow-agents");
  assert.equal(args.at(-1), "agentflow-agent:latest");
});

test("cloud: bundle を送り、サーバーで足したコミットを PC の worktree に取り込む", async () => {
  const wt = repo();
  const start = sh(wt, "rev-parse", "HEAD");
  const fake = fakeDocker();
  const r = await new CloudRunner(options(fake.bin)).run(job(wt), async () => true);
  assert.equal(r.exitCode, 0, r.log);
  assert.equal(r.report?.status, "done");
  assert.equal(r.costUsd, 0.25);
  assert.equal(readFileSync(join(wt, "cloud.txt"), "utf8"), "from cloud\n");
  assert.equal(sh(wt, "rev-parse", "HEAD~1"), start);
  assert.equal(sh(wt, "log", "-1", "--format=%an"), "bot");
  const calls = readFileSync(fake.log, "utf8");
  assert.match(calls, /^--host ssh:\/\/agent@server\.example create --name agentflow-t_cloud-1/m);
  assert.ok(calls.split("\n").filter(Boolean).every((l) => l.startsWith("--host ssh://agent@server.example ")), "どの呼び出しもサーバーに頼む");
  assert.ok(!/--host .*--host/.test(calls));
  assert.match(calls, /rm -f agentflow-t_cloud-1/);           // 終わったらサーバーのコンテナを消す
  assert.ok(!existsSync(join(fake.root, "agentflow-t_cloud-1")));
});

test("cloud: コミットしていない変更が残れば取り込まず、失敗として返す", async () => {
  const wt = repo();
  const start = sh(wt, "rev-parse", "HEAD");
  const fake = fakeDocker();
  process.env.FAKE_CLAUDE = "dirty";
  try {
    const r = await new CloudRunner(options(fake.bin)).run(job(wt, "t_dirty"), async () => true);
    assert.notEqual(r.exitCode, 0);
    assert.match(r.log, /コミットされていない/);
    assert.equal(sh(wt, "rev-parse", "HEAD"), start);
  } finally {
    delete process.env.FAKE_CLAUDE;
  }
});

test("cloud: 送ったコミットから続かない履歴と、途中で動いた worktree は取り込まない", async () => {
  const wt = repo();
  const start = sh(wt, "rev-parse", "HEAD");
  // 別の履歴の bundle
  const other = mkdtempSync(join(tmpdir(), "af-cloud-other-"));
  sh(other, "init", "-q", "-b", "main");
  writeFileSync(join(other, "b.txt"), "b\n");
  sh(other, "add", "b.txt");
  sh(other, "commit", "-qm", "other");
  sh(other, "update-ref", "refs/heads/result", "HEAD");
  const b = join(mkdtempSync(join(tmpdir(), "af-cloud-b-")), "result.bundle");
  sh(other, "bundle", "create", "-q", b, "result");
  assert.equal(await takeCommits(wt, b, start), "サーバーの履歴が、送ったコミットから続いていない");
  assert.equal(sh(wt, "rev-parse", "HEAD"), start);
  assert.equal(await takeCommits(wt, b, "0".repeat(40)), "実行中に PC の worktree が動いた");
  assert.equal(await takeCommits(wt, join(tmpdir(), "no-such.bundle"), start), null);
});

test("cloud の設定: 送ってよいと書いたときだけ、ssh のサーバーで動かす", () => {
  const raw = () => {
    const r = parse(readFileSync("agentflow.yml", "utf8")) as Record<string, any>;
    r.execution.local.runner = "docker";
    return r;
  };
  const base = raw();
  assert.equal(makeCloud(validateConfig(base), "."), null);    // provider を書かなければ使わない
  const c = raw();
  c.execution.cloud = { ...c.execution.cloud, provider: "docker-host", docker_host: "ssh://agent@server.example" };
  assert.throws(() => validateConfig(c), /allow_bundle_upload: true/);
  c.execution.cloud.allow_bundle_upload = true;
  assert.ok(makeCloud(validateConfig(c), "."));
  c.execution.cloud.docker_host = "tcp://server.example:2375";
  assert.throws(() => validateConfig(c), /ssh:\/\//);
  c.execution.cloud.docker_host = "ssh://agent@server.example";
  c.execution.local.runner = "dry-run";
  assert.throws(() => validateConfig(c), /local.runner も docker/);
});
