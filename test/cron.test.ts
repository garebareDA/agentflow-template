import { test } from "node:test";
import assert from "node:assert/strict";
import { lastFire, matches, parseCron } from "../taskdb/src/cron.js";

const at = (s: string) => new Date(s); // 末尾に Z を付けないので PC の時刻

test("cron: 毎週月曜の9時", () => {
  const c = parseCron("0 9 * * 1");
  assert.equal(matches(c, at("2026-12-21T09:00:00")), true);   // 月曜
  assert.equal(matches(c, at("2026-12-22T09:00:00")), false);  // 火曜
  assert.equal(matches(c, at("2026-12-21T09:01:00")), false);
});

test("cron: */15、範囲、一覧、日曜の 7", () => {
  const c = parseCron("*/15 9-17 * * 1-5");
  assert.equal(matches(c, at("2026-12-18T09:45:00")), true);
  assert.equal(matches(c, at("2026-12-18T18:00:00")), false);
  assert.equal(matches(c, at("2026-12-19T10:00:00")), false); // 土曜
  const sun = parseCron("0 0 * * 7");
  assert.equal(matches(sun, at("2026-12-20T00:00:00")), true);
  const list = parseCron("0 8,20 1 * *");
  assert.equal(matches(list, at("2027-01-01T20:00:00")), true);
});

test("cron: 日と曜日の両方を書いたら、どちらかで当たる", () => {
  const c = parseCron("0 0 13 * 5");
  assert.equal(matches(c, at("2026-12-13T00:00:00")), true);   // 13日（日曜）
  assert.equal(matches(c, at("2026-12-18T00:00:00")), true);   // 金曜
  assert.equal(matches(c, at("2026-12-17T00:00:00")), false);
});

test("cron: 読めない形は断る", () => {
  for (const e of ["", "* * * *", "60 * * * *", "* * * * MON", "@daily", "*/0 * * * *", "5-1 * * * *"]) {
    assert.throws(() => parseCron(e), Error, e);
  }
});

test("cron: lastFire は間の分のうちいちばん新しい1回だけ。間になければ null", () => {
  const c = parseCron("0 * * * *");
  assert.deepEqual(lastFire(c, at("2026-12-18T09:30:00"), at("2026-12-18T12:10:00")), at("2026-12-18T12:00:00"));
  assert.equal(lastFire(c, at("2026-12-18T09:00:00"), at("2026-12-18T09:59:00")), null);
  // from ちょうどは含めない（前の回で作った）
  assert.equal(lastFire(c, at("2026-12-18T09:00:00"), at("2026-12-18T09:00:30")), null);
  // 長く止まっていても1回だけ
  assert.deepEqual(lastFire(parseCron("0 9 * * *"), at("2026-11-01T00:00:00"), at("2026-12-18T10:00:00")), at("2026-12-18T09:00:00"));
});
