/**
 * CheckType display labels must cover the backend enum without changing its values.
 * Run with: npm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CHECK_TYPES, CHECK_TYPE_LABELS, getCheckTypeLabel } from "../src/js/config/constants.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readLocale = (code) => JSON.parse(fs.readFileSync(path.join(ROOT, "src/locales", `${code}.json`), "utf8"));

test("frontend CheckTypes and display labels cover the backend enum exactly", () => {
  const source = fs.readFileSync(path.join(ROOT, "../backend/app/enums/check_type.py"), "utf8");
  const enumBlock = source.match(/class CheckType\(StrEnum\):([\s\S]*?)(?:\n\n|$)/)?.[1] || "";
  const backendTypes = [...enumBlock.matchAll(/^\s+([A-Z][A-Z0-9_]*)\s*=\s*['\"]([^'\"]+)['\"]/gm)].map((m) => m[2]);

  assert.ok(backendTypes.length > 0, "backend CheckType enum should be discoverable");
  assert.deepEqual(CHECK_TYPES, backendTypes, "frontend enum values/order must mirror backend");
  assert.deepEqual(Object.keys(CHECK_TYPE_LABELS).sort(), [...backendTypes].sort());
});

test("every CheckType has a display label and unknown values safely fall back", () => {
  for (const type of CHECK_TYPES) {
    assert.ok(CHECK_TYPE_LABELS[type], `${type} must have a label`);
    assert.equal(getCheckTypeLabel(type), CHECK_TYPE_LABELS[type]);
  }
  assert.equal(getCheckTypeLabel("FUTURE_CHECKER"), "FUTURE_CHECKER");
});

test("all supported locales contain every CheckType label key", () => {
  const en = readLocale("en");
  for (const locale of ["en", "zh-CN", "zh-TW"]) {
    const catalog = readLocale(locale);
    for (const label of Object.values(CHECK_TYPE_LABELS)) {
      assert.equal(typeof catalog[label], "string", `${locale} missing ${label}`);
      assert.ok(catalog[label].trim(), `${locale} has empty ${label}`);
    }
  }
  assert.equal(en["PostgreSQL Database"], "PostgreSQL Database");
});
