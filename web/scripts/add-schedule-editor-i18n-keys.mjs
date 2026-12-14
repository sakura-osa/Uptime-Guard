/**
 * Merge ScheduleEditor / CronInput keys into locales/*.json.
 * Run from web/: node scripts/add-schedule-editor-i18n-keys.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const localesDir = path.join(__dirname, "../src/locales");

const KEYS = {
  en: {
    "Merged windows cover the whole preview range — this rule is effectively always active.":
      "Merged windows cover the whole preview range — this rule is effectively always active.",
    "Cron preset": "Cron preset",
  },
  "zh-CN": {
    "Merged windows cover the whole preview range — this rule is effectively always active.":
      "合并后的时间窗覆盖了整个预览范围——该规则实际上始终处于生效状态。",
    "Cron preset": "Cron 预设",
  },
  "zh-TW": {
    "Merged windows cover the whole preview range — this rule is effectively always active.":
      "合併後的時間窗涵蓋整個預覽範圍——此規則實際上始終處於生效狀態。",
    "Cron preset": "Cron 預設",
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
