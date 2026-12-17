import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { approvalText, generateReleaseKey, publicKeyOf, signApproval, verifyApproval } from "../taskdb/src/release.js";

const sha = "0123456789abcdef0123456789abcdef01234567";
const base = { repo: "me/web", task: "t_abc", sha, by: "me" };

function keys() {
  const dir = mkdtempSync(join(tmpdir(), "af-rel-"));
  const key = join(dir, "k", "release.pem");
  const pub = generateReleaseKey(key);
  return { dir, key, pub };
}

test("リリースの承認に署名し、確かめる", () => {
  const { key, pub } = keys();
  assert.equal(statSync(key).mode & 0o777, 0o600);
  assert.equal(publicKeyOf(key), pub);
  assert.throws(() => generateReleaseKey(key), /もうある/);
  const ok = signApproval({ ...base, exp: Date.now() / 1000 + 3600 }, key);
  assert.equal(verifyApproval(ok, pub, base), null);
  assert.match(verifyApproval(ok, pub, { ...base, sha: "f".repeat(40) })!, /コミットが違う/);
  assert.match(verifyApproval(ok, pub, { ...base, task: "t_other" })!, /タスクが違う/);
  const [t, s] = ok.split(".");
  const forged = Buffer.from(Buffer.from(t!, "base64").toString().replace("by=me", "by=bot")).toString("base64url");
  assert.match(verifyApproval(`${forged}.${s}`, pub, base)!, /署名が合わない/);
  const old = signApproval({ ...base, exp: Date.now() / 1000 - 1 }, key);
  assert.match(verifyApproval(old, pub, base)!, /期限/);
  assert.throws(() => approvalText({ ...base, task: "t\nsha=x", exp: 1 }), /使えない文字/);
});

// release.yml の確かめる手順を、そのまま bash で動かす
const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;
for (const stack of ["web", "game-unity"]) {
  test(`stacks/${stack}/release.yml が承認を確かめる`, { skip: !hasOpenssl }, () => {
    const wf = parse(readFileSync(`stacks/${stack}/release.yml`, "utf8")) as any;
    const job = Object.values(wf.jobs)[0] as { steps: Array<{ name?: string; run?: string }> };
    const step = job.steps.find((s) => s.name === "人の承認を確かめる")!;
    assert.ok(wf.on.workflow_dispatch.inputs.approval.required);
    const { dir, key, pub } = keys();
    const repoDir = join(dir, "repo");
    mkdirSync(join(repoDir, ".github"), { recursive: true });
    writeFileSync(join(repoDir, ".github", "agentflow-release.pub"), pub);
    const run = (approval: string, over: Record<string, string> = {}) => spawnSync("bash", ["-c", step.run!], {
      cwd: repoDir, encoding: "utf8",
      env: { PATH: process.env.PATH, APPROVAL: approval, TASK_ID: base.task, REPO: base.repo, SHA: sha, ...over },
    });
    const ok = signApproval({ ...base, exp: Date.now() / 1000 + 3600 }, key);
    const r = run(ok);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /承認した人: me/);
    assert.match(run(ok, { SHA: "f".repeat(40) }).stdout, /コミットが違う/);
    assert.match(run(ok, { REPO: "me/other" }).stdout, /リポジトリが違う/);
    assert.match(run(ok, { TASK_ID: "t_x" }).stdout, /タスクが違う/);
    assert.match(run("").stdout, /形が違う/);
    assert.match(run(`${ok}.x`).stdout, /形が違う/);
    const [t, s] = ok.split(".");
    const forged = Buffer.from(Buffer.from(t!, "base64").toString().replace("by=me", "by=bot")).toString("base64url");
    assert.match(run(`${forged}.${s}`).stdout, /署名が合わない/);
    assert.match(run(signApproval({ ...base, exp: Date.now() / 1000 - 5 }, key)).stdout, /期限/);
  });
}
