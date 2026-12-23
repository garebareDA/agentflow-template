// 動かす前の確かめ。watcher の周回ごとと、scripts/local-up.sh（images.ts の CLI）から使う。
//   - image: runner/ の中身、Claude Code の版、Lean の版から作ったハッシュを image のラベル（agentflow.inputs）と比べる。
//     違うか、ないときは新しい仕事を取らない。人が npm run local:up で作り直す
//   - Lean: 各リポジトリの既定のブランチの lean-toolchain を読み、版ごとの image（agentflow-agent:lean-<版>）を使う。
//     .env の LEAN_TOOLCHAIN と同じ版なら、既定の image をそのまま使う
//   - マイグレーション: まだ入れていないものがあれば新しい仕事を取らない（入れるのは人。scripts/db-migrate.sh）
//   - 設定: agentflow.yml の最後の人のコミットが DB の settings に同期されていなければ知らせる（同期は人。local:up でもする）
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type pg from "pg";
import { dockerSettings, isLocalRepo, type AgentflowConfig, type RepoConfig } from "../../taskdb/src/config.js";
import { repoDir } from "./build.js";
import { git } from "./git.js";

const run = promisify(execFile);
export const INPUTS_LABEL = "agentflow.inputs";

export interface ImageSpec {
  tag: string;
  leanToolchain: string;   // 空なら Lean を入れない
  inputs: string;          // 作るときの材料のハッシュ
  repos: string[];         // この image を使うリポジトリ（既定の image は空のときもある）
}

/** Lean の版から image のタグを作る（leanprover/lean4:v4.37.1 → lean-v4.37.1）。 */
export function leanTag(base: string, toolchain: string): string {
  const name = base.replace(/:[^/:]*$/, "");
  const ver = toolchain.replace(/^.*[:/]/, "").replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 100);
  return `${name}:lean-${ver}`;
}

/** image を作る材料のハッシュ。runner/ の Dockerfile と run-agent.sh、Claude Code の版、Lean の版。 */
export function imageInputs(root: string, claudeVersion: string, leanToolchain: string): string {
  const h = createHash("sha256");
  for (const f of ["Dockerfile", "run-agent.sh"]) h.update(readFileSync(resolve(root, "runner", f)));
  h.update(`claude=${claudeVersion}\nlean=${leanToolchain}\n`);
  return h.digest("hex").slice(0, 32);
}

/** リポジトリの既定のブランチの lean-toolchain（なければ null）。 */
export async function repoToolchain(root: string, repo: RepoConfig): Promise<string | null> {
  const dir = repoDir(root, repo);
  if (!existsSync(dir)) return null;
  const branch = repo.default_branch ?? "main";
  const refs = isLocalRepo(repo) ? [branch] : [`origin/${branch}`, branch];
  for (const ref of refs) {
    const v = await git(dir, ["show", `${ref}:lean-toolchain`]).catch(() => null);
    if (v !== null) return v.trim() || null;
  }
  return null;
}

/** 要る image の一覧と、リポジトリごとの image。 */
export async function expectedImages(root: string, cfg: AgentflowConfig, env = process.env):
  Promise<{ images: ImageSpec[]; byRepo: Map<string, string> }> {
  const base = dockerSettings(cfg).image;
  const claude = env.CLAUDE_CODE_VERSION ?? "";
  const baseLean = env.LEAN_TOOLCHAIN?.trim() ?? "";
  const images = new Map<string, ImageSpec>();
  images.set(base, { tag: base, leanToolchain: baseLean, inputs: imageInputs(root, claude, baseLean), repos: [] });
  const byRepo = new Map<string, string>();
  for (const repo of cfg.repositories) {
    const tc = await repoToolchain(root, repo);
    const tag = !tc || tc === baseLean ? base : leanTag(base, tc);
    if (!images.has(tag)) images.set(tag, { tag, leanToolchain: tc!, inputs: imageInputs(root, claude, tc!), repos: [] });
    images.get(tag)!.repos.push(repo.name);
    byRepo.set(repo.name, tag);
  }
  return { images: [...images.values()], byRepo };
}

/** image のラベルの材料のハッシュ（image がなければ null）。 */
export async function imageLabel(tag: string, docker = "docker"): Promise<string | null> {
  try {
    const { stdout } = await run(docker, ["image", "inspect", "--format", `{{ index .Config.Labels "${INPUTS_LABEL}" }}`, tag]);
    return stdout.trim();
  } catch {
    return null;
  }
}

export type ImageState = "ok" | "missing" | "stale";

export async function imageStates(specs: ImageSpec[], label = imageLabel): Promise<Array<ImageSpec & { state: ImageState }>> {
  const out: Array<ImageSpec & { state: ImageState }> = [];
  for (const s of specs) {
    const l = await label(s.tag);
    out.push({ ...s, state: l === null ? "missing" : l === s.inputs ? "ok" : "stale" });
  }
  return out;
}

/** taskdb/migrations のうち、まだ DB に入れていないもの。 */
export async function pendingMigrations(db: pg.Pool, root: string): Promise<string[]> {
  const dir = resolve(root, "taskdb", "migrations");
  const files = readdirSync(dir).filter((f) => /^\d{3}_.*\.sql$/.test(f)).sort();
  const r = await db.query<{ name: string }>("select name from schema_migrations").catch(() => null);
  if (!r) return files;
  const done = new Set(r.rows.map((x) => x.name));
  return files.filter((f) => !done.has(f));
}

/** agentflow.yml の最後のコミットが settings に同期されていなければ、そのコミット。 */
export async function unsyncedSettings(db: pg.Pool, root: string): Promise<string | null> {
  const head = await git(root, ["log", "-1", "--format=%H", "--", "agentflow.yml"]).catch(() => "");
  if (!head) return null;
  const r = await db.query<{ c: string | null }>("select max(synced_from_commit) as c from settings where synced_from_commit = $1", [head]);
  return r.rows[0]?.c ? null : head;
}

export interface Preflight {
  blocking: string[];      // あれば新しい仕事を取らない
  warnings: string[];
  byRepo: Map<string, string>;
}

export async function preflight(d: { db: pg.Pool; cfg: AgentflowConfig; root: string }, label = imageLabel): Promise<Preflight> {
  const blocking: string[] = [];
  const warnings: string[] = [];
  const { images, byRepo } = await expectedImages(d.root, d.cfg);
  if (d.cfg.execution.local.runner === "docker") {
    for (const s of await imageStates(images, label)) {
      if (s.state === "ok") continue;
      const why = s.state === "missing" ? "がない" : "が古い（runner/ か Claude Code か Lean の版が変わった）";
      const who = s.repos.length ? `（${s.repos.join(", ")} が使う）` : "";
      blocking.push(`image ${s.tag}${who}${why}。npm run local:up で作り直す`);
    }
    // 重ねる image（tools_image）は人が用意する。あるかだけを見る
    for (const r of d.cfg.repositories) {
      if (r.tools_image && (await label(r.tools_image)) === null) blocking.push(`tools_image ${r.tools_image}（${r.name} が使う）が PC の Docker にない。作るか、設定から外す`);
    }
  }
  const pending = await pendingMigrations(d.db, d.root);
  if (pending.length) blocking.push(`DB に入れていないマイグレーションがある: ${pending.join(", ")}。scripts/db-migrate.sh を動かす`);
  const unsynced = await unsyncedSettings(d.db, d.root);
  if (unsynced) warnings.push(`agentflow.yml の ${unsynced.slice(0, 7)} が DB の設定に同期されていない。npm run af-admin -- settings sync（local:up でもする）`);
  return { blocking, warnings, byRepo };
}

/** リポジトリごとの image（preflight が最後に見たもの）。周回の間で使い回す。 */
const repoImages = new Map<string, string>();
export function setRepoImages(m: Map<string, string>): void {
  repoImages.clear();
  for (const [k, v] of m) repoImages.set(k, v);
}
export const imageForRepo = (repo: string): string | undefined => repoImages.get(repo);
