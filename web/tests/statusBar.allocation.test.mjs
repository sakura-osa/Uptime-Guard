/**
 * Status-bar downsampling must keep the chronologically last block so the
 * bar end matches status-dot / target-info (getLatest).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createStatusBar } from "../src/js/components/StatusBar.js";
import { STATUS } from "../src/js/config/constants.js";

function block(status, index, message = "") {
  const t0 = Date.parse("2026-11-04T00:00:00Z") + index * 3600_000;
  const t1 = t0 + 3600_000;
  return {
    status,
    count: 1,
    message,
    start_time: new Date(t0).toISOString(),
    time: new Date(t1).toISOString(),
    event_time: new Date(t1).toISOString(),
  };
}

test("status bar keeps trailing NORMAL when downsampling many ABNORMAL blocks", () => {
  // More source blocks than visual slots; ABNORMAL outranks NORMAL by priority.
  const blocks = [
    ...Array.from({ length: 20 }, (_, i) =>
      block(STATUS.ABNORMAL, i, "fail"),
    ),
    block(STATUS.NORMAL, 20, "Certificate OK"),
  ];

  const html = createStatusBar(blocks, { maxBlocks: 12, compact: true });

  assert.match(
    html,
    /bg-success/,
    "trailing NORMAL must appear as a green cell after downsampling",
  );
  assert.match(
    html,
    /bg-error/,
    "earlier ABNORMAL cells should still be represented",
  );
});

test("status bar with limit 1 shows only the latest block status", () => {
  const blocks = [
    block(STATUS.ABNORMAL, 0, "fail"),
    block(STATUS.NORMAL, 1, "ok"),
  ];
  const html = createStatusBar(blocks, { maxBlocks: 1, compact: true });
  assert.match(html, /bg-success/);
  assert.doesNotMatch(html, /bg-error/);
});
