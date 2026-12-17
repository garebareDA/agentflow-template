import { test } from "node:test";
import assert from "node:assert/strict";
import { ciDockerArgs, type CiJob } from "../watcher/src/local-ci.js";

const job: CiJob = {
  name: "agentflow-ci-t-0", worktree: "/w/t", image: "agentflow-agent:latest", command: "npm test; echo $HOME",
  network: "none", timeoutMinutes: 5, memory: "4g", cpus: "2",
};

test("手元の CI: テストはネットワークなし、.git は読み取り専用、コマンドは sh の1つの引数", () => {
  const a = ciDockerArgs(job);
  assert.deepEqual(a.slice(a.indexOf("--network"), a.indexOf("--network") + 2), ["--network", "none"]);
  assert.ok(a.includes("/w/t/.git:/w/t/.git:ro"));
  assert.ok(a.includes("--read-only") && a.includes("ALL"));
  assert.deepEqual(a.slice(-5), ["--entrypoint", "sh", "agentflow-agent:latest", "-c", "npm test; echo $HOME"]);
  assert.ok(!a.some((x) => x.includes("PROXY")));
  assert.ok(a.includes("npm_config_ignore_scripts=true"));
});

test("手元の CI: 依存パッケージを入れるときだけ、置き場の出口を通す", () => {
  const a = ciDockerArgs({ ...job, network: { network: "agentflow-packages", proxyUrl: "http://agentflow-packages:3128" } });
  assert.deepEqual(a.slice(a.indexOf("--network"), a.indexOf("--network") + 2), ["--network", "agentflow-packages"]);
  assert.ok(a.includes("HTTPS_PROXY=http://agentflow-packages:3128"));
  assert.ok(!a.includes("none"));
});
