/**
 * The level-1 menu is static markup duplicated in four pages (design: Information Architecture & Navigation,
 * D11). This test keeps the copies identical and checks that every entry points at a real page and has a
 * catalogue key, so the menu cannot drift.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const PAGES = ["index.html", "admin.html", "reports.html", "system.html"];
const EN = JSON.parse(readFileSync(join(SRC, "locales", "en.json"), "utf8"));

/** [href, label, i18n key] in order; null = separator. */
const EXPECTED = [
  ["/index.html", "Dashboard", "Dashboard"],
  null,
  ["/admin.html?section=settings", "Settings", "Settings"],
  ["/admin.html?section=administration", "Administration", "Administration"],
  ["/reports.html", "Analytics", "Analytics"],
  null,
  ["/system.html", "System", "System_page"],
];

function menuOf(page) {
  const html = readFileSync(join(SRC, page), "utf8");
  const start = html.indexOf('aria-label="Open menu"');
  assert.ok(start > 0, `${page}: menu button not found`);
  const ul = html.slice(html.indexOf("<ul", start), html.indexOf("</ul>", start));
  const items = [];
  for (const m of ul.matchAll(/<li><a href="([^"]+)"([^>]*)>([^<]+)<\/a><\/li>|<div class="my-1 border-t[^"]*"><\/div>/g)) {
    if (m[1] === undefined) {
      items.push(null);
      continue;
    }
    const key = /data-i18n="([^"]+)"/.exec(m[2])?.[1] ?? m[3].trim();
    items.push([m[1], m[3].trim(), key]);
  }
  return items;
}

for (const page of PAGES) {
  test(`${page}: level-1 menu matches the design`, () => {
    assert.deepEqual(menuOf(page), EXPECTED);
  });
}

test("the four menus are identical", () => {
  const [first, ...rest] = PAGES.map(menuOf);
  for (const other of rest) assert.deepEqual(other, first);
});

test("every menu link targets an existing page and has a catalogue key", () => {
  for (const entry of EXPECTED.filter(Boolean)) {
    const [href, label, key] = entry;
    assert.ok(existsSync(join(SRC, href.split("?")[0])), `${href} is not a page`);
    assert.ok(key in EN, `catalogue key missing: ${key}`);
    assert.equal(EN[key], label, `en value of ${key} must be the visible label`);
  }
});

test("the level-1 System label does not reuse the theme option key", () => {
  // "System" is also the theme mode (zh-CN: Follow system); the page label uses its own key.
  assert.notEqual(EXPECTED.at(-1)[2], "System");
});

test('every menu link carries the key that css/input.css uses to mark the current page', () => {
  for (const page of PAGES) {
    const html = readFileSync(join(SRC, page), 'utf8');
    const start = html.indexOf('aria-label="Open menu"');
    const ul = html.slice(html.indexOf('<ul', start), html.indexOf('</ul>', start));
    const keys = [...ul.matchAll(/data-nav-key="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(keys, ['dashboard', 'settings', 'administration', 'analytics', 'system'], page);
  }
});
