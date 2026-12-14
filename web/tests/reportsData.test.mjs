import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultRangeForGranularity } from "../src/js/reports/reportsData.js";

test("minute granularity defaults to a rolling 12-hour range", () => {
  const { startTime, endTime } = defaultRangeForGranularity("minute");
  assert.equal(new Date(endTime).getTime() - new Date(startTime).getTime(), 12 * 60 * 60 * 1000);
});

test("existing report granularity defaults remain unchanged", () => {
  const offsets = {
    hour: (date) => date.setDate(date.getDate() - 7),
    day: (date) => date.setDate(date.getDate() - 90),
    month: (date) => date.setFullYear(date.getFullYear() - 1),
    year: (date) => date.setFullYear(date.getFullYear() - 3),
  };

  for (const [granularity, adjust] of Object.entries(offsets)) {
    const range = defaultRangeForGranularity(granularity);
    const expectedStart = new Date(range.endTime);
    adjust(expectedStart);
    assert.equal(new Date(range.startTime).getTime(), expectedStart.getTime(), granularity);
  }
});
