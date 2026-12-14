#!/usr/bin/env node
/**
 * Post-processes the compiled stylesheet.
 *
 * DaisyUI styles every tooltip with
 *   .tooltip:is([data-tip]:not([data-tip=""]), :has(.tooltip-content:not(:empty)))
 * The dashboard has thousands of .tooltip elements (status-bar blocks), and each DOM insertion makes the browser
 * re-evaluate that :has() for all of them: it was a third of the style-recalculation time of a refresh.
 * The only tooltips that use .tooltip-content are the two rich ones in DashboardStats, which now carry
 * `has-tooltip-content`, so the :has() branch is replaced by that class.
 *
 * Usage: node scripts/post-css.mjs <style.css>
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const TOOLTIP_HAS = ":has(.tooltip-content:not(:empty))";
const REPLACEMENT = ".has-tooltip-content";

/** @param {string} css @returns {{ css: string, replaced: number }} */
export function rewriteTooltipHas(css) {
  const parts = css.split(TOOLTIP_HAS);
  return { css: parts.join(REPLACEMENT), replaced: parts.length - 1 };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: node scripts/post-css.mjs <style.css>");
    process.exit(2);
  }
  const { css, replaced } = rewriteTooltipHas(fs.readFileSync(file, "utf8"));
  if (replaced === 0) {
    // DaisyUI changed its selector: nothing to do, the stylesheet still works (just slower).
    console.warn(`post-css: tooltip :has() selector not found in ${file}; left unchanged`);
  } else {
    fs.writeFileSync(file, css);
    console.log(`post-css: replaced ${replaced} tooltip :has() selectors in ${file}`);
  }
}
