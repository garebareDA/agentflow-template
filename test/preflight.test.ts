import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageInputs, imageStates, leanTag } from "../watcher/src/preflight.js";
import { desktopCommand } from "../watcher/src/desktop.js";

test("image: Lean の版からタグを作る", () => {
  assert.equal(leanTag("agentflow-agent:latest", "leanprover/lean4:v4.37.1"), "agentflow-agent:lean-v4.37.1");
  assert.equal(leanTag("registry.local:5000/agentflow-agent:latest", "leanprover/lean4:nightly-2026-01-01"),
    "registry.local:5000/agentflow-agent:lean-nightly-2026-01-01");
  assert.equal(leanTag("agentflow-agent", "v4.1.0 rc"), "agentflow-agent:lean-v4.1.0-rc");
});

test("image: 材料のハッシュは runner/ の中身と版で変わる", () => {
  const root = mkdtempSync(join(tmpdir(), "af-img-"));
  mkdirSync(join(root, "runner"));
  writeFileSync(join(root, "runner", "Dockerfile"), "FROM x\n");
  writeFileSync(join(root, "runner", "run-agent.sh"), "echo\n");
  const a = imageInputs(root, "2.1.0", "");
  assert.equal(imageInputs(root, "2.1.0", ""), a);
  assert.notEqual(imageInputs(root, "2.1.1", ""), a);
  assert.notEqual(imageInputs(root, "2.1.0", "leanprover/lean4:v4.37.1"), a);
  writeFileSync(join(root, "runner", "run-agent.sh"), "echo 2\n");
  assert.notEqual(imageInputs(root, "2.1.0", ""), a);
});

test("image: ラベルと比べて、ない、古い、そろっているを決める", async () => {
  const spec = (tag: string, inputs: string) => ({ tag, leanToolchain: "", inputs, repos: [] });
  const labels: Record<string, string> = { a: "h1", b: "old" };
  const r = await imageStates([spec("a", "h1"), spec("b", "h2"), spec("c", "h3")], async (t) => labels[t] ?? null);
  assert.deepEqual(r.map((x) => x.state), ["ok", "stale", "missing"]);
});

test("PC の通知: 文はコマンドの引数で渡し、スクリプトに埋め込まない", () => {
  const evil = '"\n do shell script "rm -rf ~"';
  const [cmd, args] = desktopCommand("darwin", "t", evil)!;
  assert.equal(cmd, "osascript");
  assert.ok(args.slice(0, 6).every((a) => !a.includes("rm -rf")));
  assert.equal(args.at(-1), evil.replace(/\s+/g, " "));
  assert.deepEqual(desktopCommand("linux", "t", "b"), ["notify-send", ["--app-name=agentflow", "t", "b"]]);
  assert.equal(desktopCommand("win32", "t", "b"), null);
});
