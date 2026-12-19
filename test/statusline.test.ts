import { test } from "node:test";
import assert from "node:assert/strict";
import { formatLine } from "../watcher/src/statusline.js";

const now = Date.parse("2026-12-20T10:00:00Z");
const fresh = { at: "2026-12-20T09:59:30Z", blocking: [], warnings: [], poll_seconds: 60 };

test("ステータスライン: 数を1行に並べる", () => {
  const c = { working: 1, merge: 2, approvals: 0, human: 0, running: 1 };
  assert.equal(formatLine(c, fresh, now, false), "agentflow │ 作業中 1（エージェント 1） │ マージ待ち 2 │ 承認待ち 0 │ 人の判断 0");
});

test("ステータスライン: 止まっている理由と、watcher の停止と、DB に届かないことを出す", () => {
  const c = { working: 0, merge: 0, approvals: 1, human: 0, running: 0 };
  const blocked = { ...fresh, blocking: ["image agentflow-agent:latest が古い（…）。npm run local:up で作り直す"] };
  assert.match(formatLine(c, blocked, now, false), /│ ⚠ image agentflow-agent:latest が古い（…）$/);
  const old = { ...fresh, at: "2026-12-20T09:50:00Z" };
  assert.match(formatLine(c, old, now, false), /watcher 停止（10 分前）/);
  assert.match(formatLine(c, null, now, false), /watcher なし$/);
  assert.match(formatLine(null, fresh, now, false), /^agentflow │ DB に届かない/);
});

test("ステータスライン: 人の番のものだけ色を付ける", () => {
  const line = formatLine({ working: 0, merge: 1, approvals: 0, human: 1, running: 0 }, fresh, now, true);
  assert.match(line, /\x1b\[33mマージ待ち 1/);
  assert.match(line, /\x1b\[31m人の判断 1/);
  assert.match(line, /\x1b\[2m承認待ち 0/);
});
