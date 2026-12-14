/**
 * Merge Fullscreen / Exit fullscreen keys into locales/*.json.
 * Run from web/: node scripts/add-fullscreen-modal-i18n-keys.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const localesDir = path.join(__dirname, "../src/locales");

const KEYS = {
  en: {
    Fullscreen: "Fullscreen",
    "Exit fullscreen": "Exit fullscreen",
  },
  "zh-CN": {
    Fullscreen: "全屏",
    "Exit fullscreen": "退出全屏",
  },
  "zh-TW": {
    Fullscreen: "全螢幕",
    "Exit fullscreen": "退出全螢幕",
  },
};

let failed = 0;
for (const [lng, entries] of Object.entries(KEYS)) {
  const file = path.join(localesDir, `${lng}.json`);
  if (!fs.existsSync(file)) {
    console.error("missing", file);
    failed += 1;
    continue;
  }
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  let added = 0;
  for (const [k, v] of Object.entries(entries)) {
    if (data[k] !== v) {
      data[k] = v;
      added += 1;
    }
  }
  // stable key order: keep existing order, append new keys at end
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
  console.log(`${lng}.json: updated ${added} key(s)`);
}
if (failed) process.exit(1);
