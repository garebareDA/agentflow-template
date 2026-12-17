// cron の5つの欄（分 時 日 月 曜日）を読む小さな実装。時刻は watcher を動かす PC の時刻で見る。
// 書ける形: *、数、a-b、a,b、*/n、a-b/n。曜日の 0 と 7 は日曜。名前（MON など）と @daily などは使えない。

export interface Cron {
  minute: Set<number>;
  hour: Set<number>;
  day: Set<number>;
  month: Set<number>;
  weekday: Set<number>;
  anyDay: boolean;
  anyWeekday: boolean;
}

const RANGES: Array<[number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

function field(text: string, [lo, hi]: [number, number], what: string): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`cron の${what}が読めない: ${part}`);
    let a = lo, b = hi;
    if (m[2] !== undefined) {
      a = Number(m[2]);
      b = m[3] !== undefined ? Number(m[3]) : (m[4] !== undefined ? hi : a);
    }
    const step = m[4] !== undefined ? Number(m[4]) : 1;
    if (a < lo || b > hi || a > b || step < 1) throw new Error(`cron の${what}が範囲の外: ${part}`);
    for (let v = a; v <= b; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): Cron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron は「分 時 日 月 曜日」の5つの欄にする: ${expr}`);
  const names = ["分", "時", "日", "月", "曜日"];
  const [minute, hour, day, month, weekday] = parts.map((p, i) => field(p, RANGES[i]!, names[i]!)) as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  if (weekday.has(7)) weekday.add(0);
  return { minute, hour, day, month, weekday, anyDay: parts[2] === "*", anyWeekday: parts[4] === "*" };
}

/** その分が当たるか。日と曜日の両方を書いたら、どちらかが合えば当たる（cron と同じ）。 */
export function matches(c: Cron, t: Date): boolean {
  if (!c.minute.has(t.getMinutes()) || !c.hour.has(t.getHours()) || !c.month.has(t.getMonth() + 1)) return false;
  const dayOk = c.day.has(t.getDate()), wdOk = c.weekday.has(t.getDay());
  if (c.anyDay && c.anyWeekday) return true;
  if (c.anyDay) return wdOk;
  if (c.anyWeekday) return dayOk;
  return dayOk || wdOk;
}

/**
 * from より後で to までに当たる、いちばん新しい分。なければ null。
 * PC が長く止まっていたときも、まとめて何回も作らないよう1回分だけを返す。見るのは to から8日前まで。
 */
export function lastFire(c: Cron, from: Date, to: Date): Date | null {
  const t = new Date(to);
  t.setSeconds(0, 0);
  const floor = Math.max(from.getTime(), to.getTime() - 8 * 24 * 3600_000);
  for (; t.getTime() > floor; t.setMinutes(t.getMinutes() - 1)) {
    if (matches(c, t)) return new Date(t);
  }
  return null;
}
