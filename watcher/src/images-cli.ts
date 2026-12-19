// scripts/local-up.sh から使う: 要るエージェントの image と、そろっているかを1行ずつ出す（preflight.ts）。
// 出力: <ok|missing|stale>\t<タグ>\t<Lean の版か ->\t<材料のハッシュ>\t<使うリポジトリ>
import { resolve } from "node:path";
import { loadConfig } from "../../taskdb/src/config.js";
import { expectedImages, imageStates } from "./preflight.js";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const root = resolve(process.env.AGENTFLOW_ROOT ?? ".");
  const { images } = await expectedImages(root, cfg);
  for (const s of await imageStates(images)) {
    process.stdout.write(`${s.state}\t${s.tag}\t${s.leanToolchain || "-"}\t${s.inputs}\t${s.repos.join(",")}\n`);
  }
}

main().catch((e: unknown) => {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
});
