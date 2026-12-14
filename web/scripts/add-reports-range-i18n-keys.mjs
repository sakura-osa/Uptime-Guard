/**
 * Merge the Reports range / granularity / outage-stat keys into locales/*.json.
 * Run from web/: node scripts/add-reports-range-i18n-keys.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const localesDir = path.join(__dirname, "../src/locales");

const KEYS = {
  en: {
    "{{n}} h": "{{n}} h",
    "{{n}} d": "{{n}} d",
    "{{n}} y": "{{n}} y",
    "Mean outage": "Mean outage",
    "Last outage": "Last outage",
    "Custom range": "Custom range",
    "Granularity": "Granularity",
    "Retention covers the last {{days}} days.": "Retention covers the last {{days}} days.",
    "Enter a valid range.": "Enter a valid range.",
  },
  "zh-CN": {
    "{{n}} h": "{{n}} 小时",
    "{{n}} d": "{{n}} 天",
    "{{n}} y": "{{n}} 年",
    "Mean outage": "平均中断时长",
    "Last outage": "最近一次中断",
    "Custom range": "自定义范围",
    "Granularity": "粒度",
    "Retention covers the last {{days}} days.": "数据仅保留最近 {{days}} 天。",
    "Enter a valid range.": "请输入有效的范围。",
  },
  "zh-TW": {
    "{{n}} h": "{{n}} 小時",
    "{{n}} d": "{{n}} 天",
    "{{n}} y": "{{n}} 年",
    "Mean outage": "平均中斷時長",
    "Last outage": "最近一次中斷",
    "Custom range": "自訂範圍",
    "Granularity": "粒度",
    "Retention covers the last {{days}} days.": "資料僅保留最近 {{days}} 天。",
    "Enter a valid range.": "請輸入有效的範圍。",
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
    if (!(k in data)) {
      data[k] = v;
      added += 1;
    }
  }
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
  console.log(`${lng}.json: updated ${added} key(s)`);
}
if (failed) process.exit(1);
