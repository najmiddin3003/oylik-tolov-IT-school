import assert from "node:assert/strict";
import { test } from "node:test";
import { dateToISO, isoToDate } from "../lib/time";

test("isoToDate: mavjud sana Toshkent yarim tuniga aylanadi", () => {
  const d = isoToDate("2026-12-15");
  assert.ok(d);
  assert.equal(d.toISOString(), "2026-12-14T19:00:00.000Z");
  assert.equal(dateToISO(d), "2026-12-15");
  assert.ok(isoToDate("2028-02-29"));
});

test("isoToDate: mavjud bo'lmagan sana rad etiladi (boshqa kunga aylanib ketmaydi)", () => {
  for (const bad of ["2026-02-31", "2026-02-29", "2026-13-01", "2026-00-10", "2026-04-31", "2026-1-5", ""]) {
    assert.equal(isoToDate(bad), null, bad);
  }
});
