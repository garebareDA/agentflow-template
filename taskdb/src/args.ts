// 小さな引数の読み取り。依存パッケージを増やさないため自前で持つ。

export interface Args {
  _: string[];
  flags: Record<string, string[] | true>;
  str(name: string): string | undefined;
  num(name: string): number | undefined;
  list(name: string): string[];
}

export function args(argv: string[]): Args {
  const _: string[] = [];
  const flags: Record<string, string[] | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const name = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[name] = true;
      } else {
        const cur = flags[name];
        flags[name] = Array.isArray(cur) ? [...cur, next] : [next];
        i++;
      }
    } else _.push(a);
  }
  return {
    _,
    flags,
    str(name) {
      const v = flags[name];
      return Array.isArray(v) ? v[v.length - 1] : undefined;
    },
    num(name) {
      const v = this.str(name);
      if (v === undefined) return undefined;
      const n = Number(v);
      if (!Number.isFinite(n)) throw new Error(`--${name} は数で書く`);
      return n;
    },
    list(name) {
      const v = flags[name];
      return Array.isArray(v) ? v : [];
    },
  };
}

export function need(a: Args, name: string): string {
  const v = a.str(name);
  if (v === undefined || v === "") throw new Error(`--${name} が要る`);
  return v;
}

export function print(v: unknown): void {
  process.stdout.write(`${typeof v === "string" ? v : JSON.stringify(v, null, 2)}\n`);
}
