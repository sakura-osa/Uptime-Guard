# Typography and Contrast Guidelines

All page font sizes come from five typography tokens, and all secondary text uses only two color tokens. These rules are enforced by
`web/scripts/check-typography.mjs`; `npm run lint:typography` exits non-zero when a violation is found.

## Type scale (defined in `@theme static` in `web/src/css/input.css`)

| class | Font size / line height | Usage |
|---|---|---|
| `text-caption` | 12 / 16 | Labels, helper text, badges, chart ticks, and tooltips. **Smallest font size in the application.** |
| `text-body` | 14 / 20 | Default text, form controls, tables, lists, and menus |
| `text-title` | 16 / 24, semibold | Section headings and modal titles |
| `text-heading` | 20 / 28, semibold | Page heading (one `h1` per page) |
| `text-metric` | 24 / 32, tabular numerals | KPI values and uptime percentages |

- Tailwind's default type scale (`text-xs`, `text-sm`, `text-lg`, `text-2xl`, etc.) has been removed
  (`--text-*: initial`); these classes have no effect, and the checker reports `TY1`.
- Units are `rem` and follow the browser's font-size setting. `html` is 100%, and `body` uses `text-body`,
  so text without an explicit size is 14px rather than the browser default of 16px.
- Heading hierarchy: `h1` for the page title → `h2` for section or modal titles. Do not skip levels.

## Form controls and daisyUI components

daisyUI size modifiers include their own font sizes (10/11/12px). Normalize them together in `@layer utilities` in `input.css`
(this must be in the `utilities` layer: daisyUI components are in a sublayer of `utilities`, so declarations in `components` are overridden):

| Component | Font size |
|---|---|
| `btn` / `btn-sm` / `btn-xs` | 14 / 12 / 12 |
| `input` / `select` / `textarea` (all sizes) | 14; 16 on touch devices (iOS Safari automatically zooms the page on focus below 16px) |
| `badge-xs` / `badge-sm` / `badge-md` | 12 / 12 / 14 |
| `table` (all sizes) | 14 |

Do not use `*-xs` for text inputs (24px height is too small for 14px text); use `*-sm` at minimum.

## Secondary-text contrast

Reducing text opacity with `opacity-NN` or `text-base-content/NN` does not meet the WCAG 4.5:1 contrast requirement.
Testing across daisyUI's 35 themes and the three backgrounds `base-100/200/300`: 50% passed in only 2/35 themes; 70% passed in 29/35.

| class | Opacity | Usage |
|---|---|---|
| `text-muted` | 90% | Secondary text that users need to read. This is the minimum that reaches 4.5:1 across all tested themes and backgrounds (the `valentine` theme's `base-300` background fails even at 100%; that is an issue with the theme itself). |
| `text-faint` | 50% | Decorative elements only: separators, arrows, and disabled states (`disabled:text-faint!`). Do not use it for information users need to read. |

Express hierarchy through font size and weight, not reduced opacity. daisyUI's built-in muted styles (table headers, `stat-title/desc`, and `menu-title` at 40–60%, 
and placeholders at 50%) are also overridden in `input.css`: table headers and stat descriptions use 90%, and placeholders use 80%
(to distinguish placeholders from 100%-opacity input values; this passed 98/104 theme/background combinations).

`opacity-NN` on icons and loading animations is not text styling and may be retained.

## SVG text

All SVG `font-size` attributes have been removed. Use classes instead: `class="fill-current text-muted text-caption"`.
SVGs are generated at the container width (one user unit = 1px), so 12px renders as an actual 12px;
scaling a fixed viewBox would shrink the text, so `LatencyChartModal` now redraws at the container width.
Text-width estimates (such as `charWidthPx` in `selectNonOverlappingLabels`) use 7.2px per character for a 12px monospace font.

## Checker

```bash
cd web && npm run lint:typography
```

| Rule | Meaning |
|---|---|
| TY1 | Tailwind default font-size classes (`text-xs`, `text-sm`, `text-md`, etc.) |
| TY2 | Arbitrary font sizes (`text-[10px]`) |
| TY3 | Literal font sizes (CSS, inline styles, SVG `font-size`) |
| TY4 | Multiple font-size tokens on the same element |
| TY5 | Muted text using `text-base-content/NN` (`NN < 90`) |
| TY6 | A font-size token and `opacity-NN` used together |
| TY7 | SVG `<text>` using `fill-base-content/NN` (`NN < 90`) |

When an exception is genuinely needed, add `typography-ok` on the same line and explain the reason.

## When adding text

1. Choose the text role (caption / body / title / page heading / metric) and use the corresponding `text-*` token.
2. Use `text-muted` for secondary text; reserve `text-faint` for decoration.
3. When placing text in a fixed-width or fixed-height container, estimate fit using 12px text (for example, type labels in dashboard rows and table column widths).
4. Run `npm run lint:typography`.
