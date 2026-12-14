`dash-view-controls`. Use an animated, collapsible in-page panel with Segmented Controls to group all View-related actions in one area. The panel is collapsed by default and shows only the View label and summary (layout mode · targets mode).

### Recommended layout

Desktop
```
View Grouped · Aggregate

Target mode      Relaxed | Compact | Aggregate
Targets layout   Grouped | Flat
Groups           Expand All | Collapse All
Charts           Expand All | Collapse All
```

Mobile
```
View Grouped icon · Aggregate icon

Target mode      Relaxed icon | Compact icon | Aggregate icon
Targets layout   Grouped icon | Flat icon
Groups           Expand All icon | Collapse All icon
Charts           Expand All icon | Collapse All icon
```

Layout illustration. Groups and Charts are displayed dynamically according to the current mode.

### Interaction rules

| Control        | Presentation       | Visibility condition |
|----------------|--------------------|----------------------|
| Target mode    | Segmented Control  | Shown when two or three modes are available |
| Targets layout | Segmented Control  | Always shown |
| Groups         | Segmented Control  | Grouped mode |
| Charts         | Segmented Control  | Aggregate mode with latency sparkline enabled |

### Animation recommendations

- Expand: transition the height from 0 to the content's natural height while fading in.
- Collapse: fade out the content while reducing the height to 0.
- Animation duration: 180–220 ms.
- Use `overflow-hidden` to prevent content from overflowing during collapse.
- Prefer CSS Grid `grid-template-rows: 0fr → 1fr` to avoid a fixed height.
- Respect `prefers-reduced-motion` and reduce motion when requested.

### Two details worth noting

1. Changing an option does not automatically close the panel. Users may want to adjust Target mode and Layout in succession, then collapse the panel themselves.
2. Groups / Charts are action-oriented Segmented Controls, not persistent state options. Clicking Expand All / Collapse All runs the existing bulk action and must not change the Target mode or Layout state.
3. Add Expand All and Collapse All icons to `icons.js` and reference them.

On Mobile, each Segmented Control can use the full available width. On Desktop, they do not all need to stretch; use compact widths appropriate to their content. Mobile displays both labels and icons.

Final recommendation: keep the View heading row collapsed by default and show all Segmented Controls together when expanded. This reduces crowding among the top-level controls and gives all view controls a consistent interaction pattern.
