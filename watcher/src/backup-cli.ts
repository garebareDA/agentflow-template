// npm run backup: DB の控えを今すぐ取る（backup.ts）。--list で一覧だけを出す。
import { resolve } from "node:path";
import { loadConfig } from "../../taskdb/src/config.js";
import { backupSettings, listBackups, takeBackup } from "./backup.js";

async function main(): Promise<void> {
  const root = resolve(process.env.AGENTFLOW_ROOT ?? ".");
  const cfg = loadConfig(resolve(root, "agentflow.yml"));
  const s = backupSettings(cfg, root);
  if (process.argv.includes("--list")) {
    const list = listBackups(s.dir);
    process.stdout.write(`置き場所: ${s.dir}（新しい ${s.keep} 個を残す、${s.everyHours} 時間ごと${s.enabled ? "" : "。watcher は取らない（backup.enabled: false）"}）\n`);
    for (const b of list) process.stdout.write(`  ${b.file}  ${Math.round(b.bytes / 1024)} KB\n`);
    if (!list.length) process.stdout.write("  （まだない）\n");
    return;
  }
  const r = await takeBackup(root, cfg);
  process.stdout.write(`控えを取った: ${r.path}（${Math.round(r.bytes / 1024)} KB）\n`);
  if (r.pruned.length) process.stdout.write(`古いものを消した: ${r.pruned.join(", ")}\n`);
}

main().catch((e: unknown) => {
  process.stderr.write(`!! ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
});
