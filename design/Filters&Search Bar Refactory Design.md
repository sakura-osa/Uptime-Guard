# Filter & Search Panel Redesign

**Status:** Implemented (2026-11-23)  
**Branch:** `feat/simplified_searchbar`  
**Context:** Dashboard — status filters on stats cards; filter bar is search-only.

> **Supersedes the earlier draft** that proposed `All | Attention` tabs on the filter bar.
> Those tabs were removed. Attention is on the **Targets** stats card (third line).

---

## 1. Goals

- Eliminate duplication between stats cards and filter-bar status chips.
- Make **stats cards** the primary status filter surface.
- Keep free-text search + scope on a dedicated row.
- Keep **Attention** (Abnormal ∪ Change Detected) as a one-click smart view.
- Keep result count specific when a status filter is active.
- **No impact on page load / render performance** (especially `index.html`).

---

## 2. UI structure (shipped)

### Filter bar (`#dash-filter-bar`) — search only

```
[All fields ▾]  [Search…]                    8 / 59 Running
```

| Element | Role |
|---------|------|
| **All fields / Tag only** | Search scope |
| **Search input** | Free-text name / url / tags |
| **Result count** | Always truthful; specific label when status-filtered |

**Responsive:** column on small screens; single row from `sm` up.

### Stats cards — primary status filters

| Card | Value (2nd line) | Third line |
|------|------------------|------------|
| **Targets** | Total → click **all** | Running · Paused · **Attention** |
| **Notify** | — | On · Muted · DND Exempt |
| **Change Detect** | CD entities | CD targets · checks |
| **Abnormal** | Abnormal entities | checks |
| Health / Schedulers | informational | — |

**Targets rules**

- Click **card** or **big number** → `status: all`.
- **Running / Paused / Attention** toggle that filter (click again → `all`).
- **Attention** count = `attentionEntities` (Abnormal ∪ Change Detected in window).

---

## 3. Attention definition

```js
ATTENTION_STATUSES = [STATUS.ABNORMAL, STATUS.CHANGE_DETECTED]
// filter key remains: issues
```

Paused / Muted / DND are **not** Attention (use Notify / Targets lines).

---

## 4. Result count

| State | Example |
|-------|---------|
| No status filter | `59 targets` |
| Status + optional search | `8 / 59 Running`, `3 / 59 Attention` |

---

## 5. Keyboard

- **`/`** or **Cmd/Ctrl+K** → focus `#dash-filter-q` (skipped while typing in inputs).

---

## 6. Mental model

1. **Stats cards** → status (including Attention on Targets).
2. **Search row** → free-text + scope only.
3. **Result count** → combined filter truth.

---

## 7. Filter state

```ts
interface DashboardFilterState {
  status: 'all' | 'running' | 'paused' | 'muted' | 'notify_on'
        | 'issues' | 'abnormal' | 'change_detected'
        | 'change_detection_target' | 'dnd_exempt';
  q: string;
  searchIn: 'all' | 'tag';
  tag: string;
}
```

Single status; search and tag stack on top. `issues` = Attention composite.

---

## 8. Implementation map

| Piece | Location |
|-------|----------|
| Filter bar | `web/src/index.html` `#dash-filter-bar` |
| Stats KPIs | `web/src/js/components/DashboardStats.js` |
| Attention KPI | `web/src/js/utils/dashboardStats.js` → `attentionEntities` |
| Match logic | `web/src/js/utils/dashboardFilter.js` |
| Bindings + labels + keyboard | `web/src/js/events/dashboardFilterBind.js` |
| Pipeline | `web/src/js/views/filterPipeline.js` |

---

## 9. Out of scope

- Filter-bar status tabs (removed).
- Status options inside the search-scope dropdown.
- User-configurable Attention set (Phase 1 hard-coded).
