import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupDue, backupIfDue, backupSettings, listBackups, pruneBackups, takeBackup } from "../watcher/src/backup.js";

const fakeDump = async (_root: string, out: string) => { writeFileSync(out, "PGDMP fake"); };

test("DB の控え: 取って、名前を付け、新しい keep 個を残す", async () => {
  const dir = mkdtempSync(join(tmpdir(), "af-bk-"));
  const cfg = { backup: { dir, keep: 2 } };
  for (const [i, h] of [[1, 9], [2, 10], [3, 11]] as const) {
    await takeBackup("/tpl", cfg, fakeDump, new Date(2026, 11, 20, h, 0, i));
  }
  assert.deepEqual(listBackups(dir).map((b) => b.file), ["agentflow-20261220-110003.dump", "agentflow-20261220-100002.dump"]);
  assert.ok(!readdirSync(dir).some((f) => f.endsWith(".part")));
});

test("DB の控え: 失敗したら途中のファイルを残さない", async () => {
  const dir = mkdtempSync(join(tmpdir(), "af-bk-"));
  await assert.rejects(takeBackup("/tpl", { backup: { dir } }, async () => { throw new Error("DB に届かない"); }), /DB に届かない/);
  await assert.rejects(takeBackup("/tpl", { backup: { dir } }, async (_r, out) => { writeFileSync(out, ""); }), /空/);
  assert.deepEqual(readdirSync(dir), []);
});

test("DB の控え: 前の控えから every_hours たったら取る", async () => {
  const dir = mkdtempSync(join(tmpdir(), "af-bk-"));
  assert.ok(backupDue(dir, 24));
  writeFileSync(join(dir, "agentflow-20261220-090000.dump"), "x");
  assert.ok(!backupDue(dir, 24));
  const old = (Date.now() - 25 * 3600_000) / 1000;
  utimesSync(join(dir, "agentflow-20261220-090000.dump"), old, old);
  assert.ok(backupDue(dir, 24));
  const logs: string[] = [];
  assert.equal(await backupIfDue({ cfg: { backup: { dir } } as never, root: "/tpl", log: (s) => logs.push(s) }, fakeDump), true);
  assert.match(logs[0]!, /DB の控えを取った/);
  assert.equal(await backupIfDue({ cfg: { backup: { dir, enabled: false } } as never, root: "/tpl", log: () => {} }, fakeDump), false);
  assert.equal(pruneBackups(dir, 1).length, 1);
  assert.ok(!existsSync(join(dir, "agentflow-20261220-090000.dump")));
});

test("DB の控え: 既定の置き場所は PC の中で、テンプレートのフォルダの名前で分ける", () => {
  const s = backupSettings({}, "/Users/me/agentflow-template");
  assert.match(s.dir, /agentflow[/\\]backups[/\\]agentflow-template$/);
  assert.equal(s.keep, 7);
  assert.equal(s.everyHours, 24);
});
