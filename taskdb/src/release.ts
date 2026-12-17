// リリースの承認（G2）。人だけが持つ鍵で「このリポジトリの、このコミットを、このタスクとして出してよい」に署名する。
// release.yml は手動実行のとき、リポジトリに置いた公開鍵で署名を確かめてから動く。
// 署名の鍵はテンプレートの外（既定は ~/.config/agentflow/）に置き、エージェントのコンテナには渡さない。
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_KEY = join(homedir(), ".config", "agentflow", "release-ed25519.pem");
export const PUBLIC_KEY_PATH = ".github/agentflow-release.pub";   // 各リポジトリに置く（守るパス）

export interface ReleaseApproval {
  repo: string;   // owner/name
  task: string;
  sha: string;    // 出してよいコミット（40桁）
  by: string;     // 承認した人の GitHub ID
  exp: number;    // 期限（UNIX 秒）
}

const b64url = (b: Buffer) => b.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const unb64url = (s: string) => Buffer.from(s.replaceAll("-", "+").replaceAll("_", "/"), "base64");

/** 署名する文。release.yml が行ごとに読むので、1行に1つ、決まった順番で書く。 */
export function approvalText(a: ReleaseApproval): string {
  for (const [k, v] of Object.entries({ repo: a.repo, task: a.task, sha: a.sha, by: a.by })) {
    if (!/^[A-Za-z0-9._\/-]+$/.test(v)) throw new Error(`${k} に使えない文字がある: ${v}`);
  }
  if (!/^[0-9a-f]{40}$/.test(a.sha)) throw new Error("sha は 40 桁のコミット");
  if (!/^[^/]+\/[^/]+$/.test(a.repo)) throw new Error("repo は owner/name");
  return `agentflow-release-v1\nrepo=${a.repo}\ntask=${a.task}\nsha=${a.sha}\nby=${a.by}\nexp=${Math.floor(a.exp)}\n`;
}

/** 鍵の組を作る。秘密鍵は自分だけが読める場所に置き、公開鍵を返す。 */
export function generateReleaseKey(path = DEFAULT_KEY): string {
  if (existsSync(path)) throw new Error(`${path} はもうある。作り直すなら自分で消してから`);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  chmodSync(path, 0o600);
  return publicKey.export({ type: "spki", format: "pem" }).toString();
}

export function publicKeyOf(path = DEFAULT_KEY): string {
  return createPublicKey(createPrivateKey(readFileSync(path))).export({ type: "spki", format: "pem" }).toString();
}

/** 承認の文字列（文.署名、どちらも base64url）を作る。 */
export function signApproval(a: ReleaseApproval, keyPath = DEFAULT_KEY): string {
  const text = Buffer.from(approvalText(a));
  const sig = sign(null, text, createPrivateKey(readFileSync(keyPath)));
  return `${b64url(text)}.${b64url(sig)}`;
}

/** release.yml と同じ確かめ方（試験と、手元で確かめる用）。 */
export function verifyApproval(
  approval: string, publicPem: string, want: { repo: string; task: string; sha: string; now?: number },
): string | null {
  const [t, s, extra] = approval.split(".");
  if (!t || !s || extra !== undefined) return "承認の形が違う";
  const text = unb64url(t);
  if (!verify(null, text, createPublicKey(publicPem), unb64url(s))) return "署名が合わない";
  const kv = new Map(text.toString().split("\n").slice(1).filter(Boolean).map((l) => {
    const i = l.indexOf("=");
    return [l.slice(0, i), l.slice(i + 1)] as const;
  }));
  if (text.toString().split("\n")[0] !== "agentflow-release-v1") return "版が違う";
  if (kv.get("repo") !== want.repo) return "リポジトリが違う";
  if (kv.get("task") !== want.task) return "タスクが違う";
  if (kv.get("sha") !== want.sha) return "コミットが違う（承認の後に main が進んだ）";
  if (Number(kv.get("exp")) < (want.now ?? Date.now() / 1000)) return "承認の期限が切れた";
  return null;
}
