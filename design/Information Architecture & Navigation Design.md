# Uptime Guard — Information Architecture & Navigation Design

**Status:** Implemented on branch `feat/info_arch_navi` (rev. 6; as-built notes and the post-implementation fixes in Appendix E, action-bar rules in section 14). Phase 0 (tree test) is still to be run.  
**Review history:** rev. 2 incorporates the code audit (Appendix A); rev. 3 incorporates the external review of branch `feat/info_arch_navi` (Appendix C); rev. 4 evaluates the follow-up proposal in commit `ca8fcf4` (Appendix D).  
**Scope:** Global navigation, Settings, Administration, Analytics, System  
**Baseline reviewed:** `web/` and `backend/` of branch `feat/notification_improvement` (Nov 2026). Every statement in section 1 was checked against the source; file names are given so it can be re-checked.  
**Objective:** A navigation hierarchy that follows the operator's workflow, separates configuration from resource administration, and gives every piece of information one home, built on the pages and controllers that exist today.

How to read this document: **must / must not** are requirements; **D1–D16** are design decisions (section 0); the review log (Appendix A) lists what rev. 1 got wrong and what changed.

---

## 0. Design decisions

| # | Decision |
|---|---|
| D1 | Five level-1 destinations: Dashboard, Settings, Administration, Analytics, System. Settings and Administration are two sections of the same page, `admin.html`, selected by a `section` URL parameter. |
| D2 | Analytics is a **label** rename. The page stays `reports.html` with its URL contract unchanged (it is linked from the dashboard). |
| D3 | Settings is regrouped into four groups. One group is visible at a time; all cards stay in the single form and in the DOM. The **Connection** card (proxies, Docker hosts) moves to **Monitoring** (rev. 1 had it under General). |
| D4 | Notifications has two views: **Setup** (Templates, Notification rules, Channels, stacked as today) and **Notification History** (today's Events panel). |
| D5 | Data Management keeps its existing view ids (`overview, backups, seed, policy, operations`) and its admin-token gate. |
| D6 | Admin URL state is `section` / `tab` / `view`. Legacy `?tab=` links resolve to the new destinations and are rewritten to the canonical form. |
| D7 | Moving between destinations **pushes** a history entry (Back/Forward work). Canonicalisation and in-page state (filters, Reports selection) **replace** it. |
| D8 | Unsaved Settings edits are saved before any in-app navigation. If saving fails, navigation is cancelled. |
| D9 | System keeps its hash-based tabs. Deployment details (storage, network, build time, database address) move from Overview to Developer; duplicated fields are removed. |
| D10 | Breadcrumb and `<title>` follow the hierarchy (level-1 label; Settings/Administration on `admin.html`). |
| D11 | The menu stays static markup in each page, guarded by a consistency test. No new shared runtime module (dashboard JS budget, section 12). |
| D12 | "Historical Trends" is dropped from Analytics: it is not an existing capability (section 7). |
| D13 | Settings vs Administration is decided by a testable rule: does the item have its own identity and lifecycle? (section 2.1). By that rule Maintenance, Do-Not-Disturb, proxies and Docker hosts stay in Settings. |
| D14 | Administration is the primary home of targets and groups. The Dashboard offers quick actions on one existing object only (section 2.1). |
| D15 | Labels follow a style guide, carry a user goal and a rationale (section 3), are decoupled from URL ids, and stay provisional until the tree test in Phase 0. Four Settings card headings are renamed (**Logging**, **Checker defaults**, **Connections**, **Notification policy**). Notable choices: **Notification History**, **Time Windows** (was "Availability", which collided with the Analytics metric), **Monitoring data retention** (was "Data retention", which collided with backup retention). |
| D16 | Mobile: the existing level-1 dropdown is kept at all widths; level-2/3 tab bars wrap (section 3.3). |

### Alternatives considered

| Alternative | Decision |
|---|---|
| Keep **Configuration** as level 1 and make Settings and Administration groups inside it (lower migration cost) | **Rejected.** Every Settings destination would sit one level deeper (Configuration → Settings → General → card); the label "Configuration" is excluded by guide rule 5; and deferring the split would change labels and URLs a second time. The extra cost of five level-1 entries is small: one more menu entry and the `section` parameter, on the same `admin.html` shell. The decision is reversible at the menu level because labels are not identifiers (rule 6). |
| Separate pages for Settings and Administration | **Rejected.** Duplicates the page shell, the unsaved-settings logic and the tab bar. |
| Rename Maintenance and Do-Not-Disturb into Administration | **Rejected** by the test in 2.1. |

---

## 1. Baseline: what exists today (verified)

### 1.1 Pages

| Page | Entry script | Header label today | Notes |
|---|---|---|---|
| `index.html` | `js/main.js` | Dashboard | |
| `admin.html` | `js/admin/adminMain.js` | **Configuration** | six tabs: `entities, groups, notifications, events, settings, data` |
| `reports.html` | `js/reports/reportsMain.js` | **Reports** | |
| `system.html` | `js/systemInfo.js` | **System Information** | four tabs |
| `entities.html` | none | Configuration · Targets | redirects to `/admin.html?tab=entities` |

The header has a breadcrumb (`logo / Dashboard / <current page>`) and a dropdown menu with four links (Dashboard, Reports, Configuration, System Information). The menu markup is **duplicated in the four pages**; there is no shared component.

### 1.2 admin.html

- Tabs and panels: `tab-<name>` / `panel-<name>`; `activateTab()` reloads the panel it shows, hides the others, and writes `?tab=` with `history.replaceState`.
- **Settings** (`panel-settings`): one `<form id="ops-settings-form">` with eight cards (`data-ops-card`): `ui, checkers, log, notification, connection, maintenance, dnd, scheduler`. The eight `.settings-ops-tab` buttons only **scroll** to a card; every card is always visible. Edits are tracked per card (`dirtyOpsCards`) and saved when the user leaves (`flushPendingOpsSaves()`), not on a Save button.
- **Notifications** (`panel-notifications`): three stacked sections headed **Templates**, **Notifications** (these are the notification rules), **Channels**. Each heading is written `<h2>…</h3>` (mismatched tags).
- **Events** (`panel-events`): notification log with filters and a purge action. It reads `entity_id` and `incident_id` from the URL at start.
- **Data** (`panel-data`): sub-tabs `data-dm` = `overview, backups, seed, policy, operations` (labels: Overview, Schema backups, Seed Data, Schedule & retention, Operations log). The Operations view contains **Tasks** and **Audit log**. The whole panel is gated by an admin token (unlock form, token kept in `sessionStorage`).

### 1.3 Other pages

- **Reports:** URL parameters `entity_ids`, `tree_mode` (`group|tag|flat`), `metric` (`availability|latency|changes`), `range` (`1h|6h|24h|7d|30d|90d|1y|custom`, with `start`/`end` for `custom`), `granularity` (`minute|hour|day|month|year`), kept in sync with `replaceState` on purpose ("the back button leaves the page"). Only the first id of `entity_ids` is used. Linked from the dashboard (`LatencyChartModal.js`, `app.js`: `/reports.html?entity_ids=<id>`).
- **System:** tabs `overview, services, logs, developer`, state in the URL **hash** (`#services`; overview has no hash), written with `replaceState`. Cards are built in `js/system/model.js` from the report of `GET /api/v1/system`; `SYSTEM_INFO_DETAIL=minimal` makes the server omit the developer section and the UI disables the Developer tab.
- **Dashboard:** no sub-navigation. A collapsible **View** panel holds Grouped/Flat, Relaxed/Compact/Aggregate and a Charts expand/collapse control. Bulk actions are in `#header-controls`.

### 1.4 Constraints this design must respect

| # | Constraint | Source |
|---|---|---|
| C1 | Settings saves on leave. The existing navigation guard **ignores links to the same path**, so in-page navigation within `admin.html` is not protected today. | `settingsApp.js` `bindOpsNavigationFlush` |
| C2 | Settings cards share one form and API namespaces (`checkers.*` is shared by four cards); they must stay in the DOM. | `OPS_CARD_NS` |
| C3 | Nothing in the app uses `pushState`/`popstate`; every URL write is `replaceState`. | `grep` over `web/src/js` |
| C4 | Application APIs use the shared `API_AUTH_TOKEN`; there are no user roles. | `core/api_auth.py`, `data_mgmt/auth.py` |
| C5 | i18n is enforced in CI (`lint:i18n`, `check:i18n:ci`, locales `en`, `zh-CN`, `zh-TW`). Known bug: the breadcrumb flashes English before the selected language (`web/bugs.md` #1). | `web/package.json` |
| C6 | Eager dashboard JS must stay below 330,000 bytes. | `web/tests/bundle.test.mjs` |
| C7 | nginx serves `index.html` for unknown paths; there are no server-side redirects, so legacy URL handling is client-side. | `web/nginx.conf` |
| C8 | System tab state is a hash and is covered by tests. | `system.page.test.mjs` |

---

## 2. Navigation principles

1. **Operational workflow first.** Observe, configure, administer, evaluate, diagnose.
2. **Clear responsibility boundaries.** Behavior settings, monitored resources, analytics and diagnostics have distinct homes.
3. **Single ownership of information.** The same field is not shown in two places (section 9).
4. **Progressive disclosure.** Level 1 stays at five items; filters and actions are not navigation.
5. **Preserve existing functionality.** Reuse existing pages, controllers, DOM ids and API calls; add a navigation layer, not new pages.
6. **Explicit, durable navigation state.** The URL identifies the destination; Back/Forward, refresh and direct links work (section 10).

### 2.1 Classification rules (testable)

**Level 1 is user intent:** Dashboard observes and acts on one object; Settings changes system-wide behavior; Administration manages resources and data; Analytics evaluates history; System diagnoses the application.

**Settings vs Administration test.** Ask of any item: *does it have its own identity and lifecycle (an id, create/delete, or records the system produces)?* If yes it is Administration; if it is a value or list saved as part of a settings namespace it is Settings.

| Item | Evidence in the code | Home |
|---|---|---|
| Targets, groups | own tables; `POST/PUT/DELETE /api/v1/entities`, `/groups` | Administration |
| Templates, channels, notification rules | `POST/PUT/DELETE /api/v1/config/templates`, `/channels`, `/notifications/{id}` | Administration |
| Notification events | records produced by the watcher; `/api/v1/notification-events` | Administration |
| Backups, seed, operations, audit log | data-management API with its own task and audit records | Administration |
| Appearance, log, checkers, scheduler, notification behavior | keys of the settings store, saved with `PATCH /api/v1/config/settings/{namespace}` | Settings |
| Maintenance windows, Do-Not-Disturb | namespace `time_windows`: one enable flag and one rule list per policy; no per-window id or endpoint | Settings |
| Proxies, Docker hosts | lists inside namespace `checkers` (`checkers.proxies`, `checkers.docker_hosts`); no endpoint of their own | Settings |

A list of rules inside one setting is still a setting. If an item outgrows this (windows with ids, history or per-target assignment), it moves to Administration, or to a dedicated destination, at that time.

**One grouping axis per section** (mixing axes across sections is intentional: each section answers a different question):

| Section | Axis | Question each tab answers |
|---|---|---|
| Settings | concern | which aspect of behavior? General, Monitoring, Alerting, Time Windows |
| Administration | resource type | which kind of object? Targets, Groups, Notifications, Data Management |
| System | diagnostic depth | Overview: is it healthy? Services: which component? Logs: what happened? Developer: what are the technical details? |

A new item is placed by asking its section's question; if two sections fit, the Settings/Administration test decides.

**Single primary home for objects.** **Administration** is the primary home of targets and groups: create, delete, full configuration, group membership. The **Dashboard** shows status and offers quick actions on one existing object: pause/resume/mute and **Quick Edit** (`QuickEditModal.js`, which is shared with the admin forms: same fields, same validation, no create/delete). New management capabilities are added to Administration first and appear on the Dashboard only as quick actions. A link from Quick Edit to the full editor is possible future work; it needs an entity deep-link parameter that does not exist today.

---

## 3. Level-1 navigation

| Order | Label | Link | Page |
|---|---|---|---|
| 1 | **Dashboard** | `/index.html` | `index.html` |
| 2 | **Settings** | `/admin.html?section=settings` | `admin.html` |
| 3 | **Administration** | `/admin.html?section=administration` | `admin.html` |
| 4 | **Analytics** | `/reports.html` | `reports.html` |
| 5 | **System** | `/system.html` | `system.html` |

Rules:

- The menu is the existing dropdown. Separators: after Dashboard and before System (same pattern as today).
- The same five entries, in the same order, appear in all four pages (guarded by a test, D11).
- **Breadcrumb:** `logo / Dashboard / <level-1 label>` with the label as `aria-current="page"` (Dashboard shows only itself, as today). On `admin.html` the label is **Settings** or **Administration** according to the section. Level-2 destinations are not added to the breadcrumb.
- **`<title>`:** `Uptime Guard · <level-1 label>`. Reports keeps its dynamic form, `Analytics · <target name>` (key `"Reports · {{name}}"` becomes `"Analytics · {{name}}"`).
- **First paint:** all labels are static HTML with `data-i18n` and keys present in the catalogue. Nothing that depends on the URL or on stored preferences may be painted wrong and corrected later by JS; three things used to be (Appendix E, fixes 1, 4, 5) and are now set before first paint, from `<html>` attributes that inline scripts set and CSS reads: the admin destination (panel, tabs, Settings cards), the theme trigger icon (`data-theme-selection`), and the current main-menu entry (`data-nav`). Static markup of `admin.html` is neutral (no visible panel, no active tab) until the page's state is applied, so the worst case is an empty area, never the wrong page.
- `entities.html` keeps redirecting to `/admin.html?tab=entities` (resolved by the legacy map); its visible fallback text becomes "Administration · Targets".
- The page heading of `system.html` changes from "System Information" to "System".

### Rationale

Dashboard first (landing page); Settings before Administration (it defines behavior); Analytics after monitoring is running; System last (troubleshooting). This is a priority order, not a wizard.

### 3.1 Label guide

1. **Level 1:** one noun.
2. **Levels 2–3:** Title Case noun or short noun phrase, at most three words, no verbs.
3. **Same words as the page's own heading** (casing follows context: Title Case for navigation, sentence case for headings).
4. **Established terms stay** unless misleading.
5. "Settings", "Configuration" and "Behavior" are not used as differentiators; "Management" only where the bare noun is ambiguous (Data Management).
6. **Labels are not identifiers.** URL values and DOM ids (`policy`, `history`, `entities`, `time-windows`) are stable; relabelling touches only the locale catalogues.
7. Every label needs its `en`, `zh-CN` and `zh-TW` entries (C5).

### 3.2 Destination labels, user goals and rationale

| Label | Level | You come here to… | Why this label |
|---|---|---|---|
| Dashboard | 1 | see what is up or down right now and act on one target or group | established; landing page |
| Settings | 1 | change how Uptime Guard behaves: defaults, thresholds, alerting policy, quiet periods | pairs with Administration by the test in 2.1 |
| Administration | 1 | create and manage what Uptime Guard works with: targets, groups, notification setup, stored data | contrast with Settings; "Manage" is a verb, "Resources" would not cover data |
| Analytics | 1 | see how available and how fast a target or group has been over time | replaces "Reports" (there are no exportable reports); "History" collides with Notification History, "Reliability" omits latency |
| System | 1 | check that Uptime Guard itself is healthy and find technical details | replaces "System Information"; the tabs carry the specifics |
| General | Settings | choose themes and language and how much the application logs | common term |
| Monitoring | Settings | set how checks run: default interval, timeouts, retries, proxies, Docker hosts | common term |
| Alerting | Settings | control when notifications are sent, repeated and cleared | "Notifications" belongs to Administration |
| Time Windows | Settings | define maintenance and Do-Not-Disturb windows during which alerts are held back | matches the stored namespace `time_windows`; replaces "Availability", which is also an Analytics metric. "Schedules" collides with the Scheduler card and Schedule & Retention |
| Targets | Administration | add, edit, pause or remove monitored targets | established |
| Groups | Administration | organize targets into groups and control them together | established |
| Notifications | Administration | decide what is sent and where, and review what was sent | parent of Setup and Notification History |
| Data Management | Administration | back up, restore, import and clean up Uptime Guard's data | bare "Data" is ambiguous (monitoring data vs backups) |
| Setup | Notifications | create message templates, the rules that match events, and the channels they go to | noun; "Configuration" is excluded by guide rule 5 |
| Notification History | Notifications | find out which notifications were sent, failed or suppressed, and why | replaces "Delivery History" (process word) and "Events" (ambiguous with target change events); not "Logs", which is System → Logs |
| Overview | Data Management | see the state of backups and recent data operations | |
| Schema Backups | Data Management | create, verify, download, restore or delete database backups | "Schema" is kept on purpose: the sibling Seed Data is a settings snapshot and the UI states that it is not a backup, so plain "Backups" would blur the two |
| Seed Data | Data Management | export or import the operations settings and time windows as a JSON snapshot | established |
| Schedule & Retention | Data Management | schedule automatic backups and cleanup and set how long backups and the operations log are kept | established |
| Operations | Data Management | follow running and finished data tasks and read the audit log | contains Tasks and Audit log |
| Overview | System | see at a glance whether Uptime Guard is healthy and what it monitors | established |
| Services | System | see which component (API, database, worker, Web UI) is failing | established |
| Logs | System | read and download application log records | established |
| Developer | System | get build, runtime and deployment details for support and debugging | established |

Settings cards are sections inside a group, not navigation entries. Four headings are renamed so that each names what the card configures; the goal of each:

| Card heading | You come here to… |
|---|---|
| Appearance | choose themes, language and the dashboard's default view |
| **Logging** (was Log) | set log levels for the application, file, console and individual modules |
| **Checker defaults** (was Checkers) | set the values all checkers share (timeout, retries, TLS expiry thresholds, SSL verification); targets can override most of them. Max concurrency is the one engine limit that is not a per-target default |
| **Connections** (was Connection) | define the proxies and Docker hosts that targets can use |
| Scheduler | set the default check interval and how much history the dashboard loads |
| **Notification policy** (was Notification) | switch notifications on or off and tune when alerts are sent, repeated and cleared; it is the policy, while templates, rules and channels are resources in Administration |
| Maintenance | define recurring maintenance windows |
| Do-Not-Disturb | define recurring quiet periods; individual targets can be exempt |

"Checker defaults" follows the card's own caption ("Defaults shared by checker implementations"). The tab abbreviation "DND" disappears with the old tab row; the card heading "Do-Not-Disturb" is already spelled out.

### 3.3 Mobile

- Level 1 stays the existing dropdown (menu-icon button) at all widths; five entries fit without scrolling. No bottom bar.
- Level-2/3 tab bars must wrap, as the Settings sub-tab bar already does (`flex-wrap`), or scroll horizontally. The tab bar of `admin.html` has neither today and is changed in Phase 2. Checked at 360 px.

### 3.4 Label migration map (today → target)

| Where | Today | Target |
|---|---|---|
| Menu | Dashboard / Reports / Configuration / System Information | Dashboard / Analytics / **Settings** and **Administration** (Configuration is split) / System |
| `admin.html` main tabs | Targets, Groups | Administration → Targets, Groups |
| | Notifications | Administration → Notifications → Setup |
| | Events | Administration → Notifications → Notification History |
| | Settings | Settings section (four group tabs) |
| | Data | Administration → Data Management |
| Settings tabs (8, `data-ops`) | Appearance | General (card Appearance) |
| | Log | General (card Logging) |
| | Checkers | Monitoring (card Checker defaults) |
| | Connection | Monitoring (card Connections) |
| | Scheduler | Monitoring (card Scheduler) |
| | Notification | Alerting (card Notification policy) |
| | Maintenance | Time Windows (card Maintenance) |
| | DND | Time Windows (card Do-Not-Disturb) |
| Data sub-tabs (`data-dm`) | Overview, Seed Data | unchanged |
| | Schema backups | Schema Backups |
| | Schedule & retention | Schedule & Retention |
| | Operations log | Operations |
| Notification panel sections | Templates, Channels | unchanged |
| | Notifications | Notification rules |
| Events panel heading | Notification log · | Notification history · |
| Reports | page title "Reports · {{name}}" | "Analytics · {{name}}" |
| System | page heading "System Information" | "System" |
| | card "Data retention" | "Monitoring data retention" |
| `entities.html` | "Configuration · Targets" | "Administration · Targets" |

Identifiers that do **not** change: `data-ops` and `data-ops-card` keys, `data-dm` view ids, `tab-*` / `panel-*` ids, form and field names, API paths. URLs change only by the additive `section` / `view` parameters; every existing URL still resolves (10.3).

---

## 4. Dashboard

**Purpose:** Observe current status and perform routine operations. The Dashboard has **no sub-navigation**.

Page content (not destinations):

- Status overview, target and group status, availability and latency summaries, recent changes.
- Search and filter bar.
- **View panel** (collapsible): Grouped / Flat, Relaxed / Compact / Aggregate, Charts expand/collapse (shown only with Aggregate + sparkline).
- Bulk operational controls (`#header-controls`).

These are view preferences and actions, not application destinations. (Rev. 1 described a "Groups / Charts" switch; no such switch exists.)

---

## 5. Settings

**Purpose:** Configure application-wide behavior: *how should Uptime Guard operate?*

### 5.1 Groups and cards

| Group (tab) | Card (`data-ops-card`) | Heading (today → new) | Content (field prefix) | API namespace |
|---|---|---|---|---|
| **General** | `ui` | Appearance | themes, default view/filter mode, icons, mode toggles, latency defaults, report target-bar tab, status-bar density, language slot (`ui.*`) | `ui` |
| | `log` | Log → **Logging** | global/file/console levels, per-module levels (`checkers.log.*`) | `checkers` |
| **Monitoring** | `checkers` | Checkers → **Checker defaults** | timeout, max concurrency, retry count/delay, TLS defaults, content-checker SSL (`checkers.*`) | `checkers` |
| | `connection` | Connection → **Connections** | proxies and Docker hosts (`checkers.proxies`, `checkers.docker_hosts`) | `checkers` |
| | `scheduler` | Scheduler | default check interval (also the dashboard polling cadence), history time-span, max status blocks (`scheduler.*`) | `scheduler` |
| **Alerting** | `notification` | Notification → **Notification policy** | master switch, rate limit, alert intervals, max alert count, reopen interval, min consecutive failures, recovery notify (`checkers.notifications.*`, `checkers.alert_*`, …) | `checkers` |
| **Time Windows** | `maintenance` | Maintenance | maintenance windows (`time_windows.maintenance.*`) | `time_windows` |
| | `dnd` | Do-Not-Disturb | DND windows (`time_windows.dnd.*`) | `time_windows` |

Notes:

- Retry settings belong to **Checkers**, not to Notification; there is no notification retry setting. Alerting configures notification *behavior*; templates, rules and channels are in Administration.
- **Connection** holds reusable proxy and Docker-host definitions referenced by targets and consumed only by checkers (`checkers.*`), so it sits with Monitoring.
- Four card headings are renamed (table above, 3.2); the other four are unchanged. The group tabs are the new navigation labels. Only the heading text changes: `data-ops-card` keys, ids and field names stay.
- **Maintenance** and **Do-Not-Disturb** hold a rule list inside one settings namespace without per-window identity, so by the test in 2.1 they stay in Settings. The group is called **Time Windows** because rev. 1's "Availability" is also the name of an Analytics metric.

### 5.2 Behavior (must)

1. The eight `.settings-ops-tab` buttons are replaced by four group tabs (`data-settings-group="general|monitoring|alerting|time-windows"`). A group shows its cards and hides the others with the `hidden` class. Cards, the form `ops-settings-form`, `data-ops-card`, field names and ids are **not** renamed, moved out of the form or removed.
2. The header bar above the tabs (Operational settings caption, generation, and the **Advanced** toggle) stays; Settings has no Refresh (section 14). **Advanced** is a toggle that always names its mode ("Advanced: On" / "Advanced: Off", `aria-pressed`, filled when on). Its state is page-level and survives group switches.
3. `switchOpsTab()` (scroll-to-card) is removed or reduced to "show the group of this card"; code that references `.settings-ops-tab` (`settingsApp.js`) is updated.
4. Before any group/section/tab/view change, `flushPendingOpsSaves()` is awaited (D8, section 10.5).
5. Switching groups scrolls to the top of the panel and does not reload data.

---

## 6. Administration

**Purpose:** Manage monitored resources, notification infrastructure and data lifecycle: *what is monitored, how are notifications set up, how is data managed?*

### 6.1 Targets (`tab=targets`, panel `panel-entities`)

Target list; create, edit, delete; target configuration; enable/disable, pause/resume, mute. Unchanged. This is the primary home of targets; the Dashboard offers only quick actions (2.1).

### 6.2 Groups (`tab=groups`, panel `panel-groups`)

Group list; create, edit, delete; membership; group-level controls. Unchanged. Primary home of groups (2.1).

### 6.3 Notifications (`tab=notifications`)

A small view bar **Setup | Notification History** at the top of the tab. The two existing panels stay separate DOM panels.

| View | Panel | Content |
|---|---|---|
| `setup` (default) | `panel-notifications` | **Templates**, **Notification rules**, **Channels** (stacked, as today); no Refresh button |
| `history` | `panel-events` | notification log: filters (status, type, target id, target name, incident), event details, purge older events |

Changes:

- The section heading **Notifications** is renamed **Notification rules** (the panel caption already says "Notification rules"). Its modal titles are unchanged.
- The three section headings are corrected from `<h2>…</h3>` to `<h2>…</h2>`.
- The in-page heading **Notification log ·** (key `Notification log ·`) becomes **Notification history ·**, so the label and the heading use the same words.
- **Notification History** is the operational record; it is not the global behavior in Settings → Alerting.
- `entity_id` and `incident_id` are valid parameters of `view=history` (existing deep links) and must be preserved (section 10).

### 6.4 Data Management (`tab=data`)

The existing Data panel with its five sub-tabs, addressed by the existing view ids:

| `view` | Label | Content |
|---|---|---|
| `overview` (default) | Overview | status and summary |
| `backups` | Schema Backups | catalogue, create, verify, restore, delete |
| `seed` | Seed Data | seed export/import/server files |
| `policy` | Schedule & Retention | scheduled backups, scheduled cleanup, retention, cleanup preview |
| `operations` | **Operations** (was "Operations log") | **Tasks** and **Audit log** |

- The tab label in the Administration tab bar is **Data Management** (was "Data").
- The admin-token gate is unchanged. When locked, the destination shows the existing unlock form and the URL keeps the requested `view`; after unlocking, that view is shown.
- `dataMgmtApp.setView()` is already exposed; the admin shell calls it. `dataMgmtApp.deactivate()` is still called when leaving the tab (it stops polling).
- Sub-tab clicks inside the Data panel go through the admin navigation layer (so they push history, section 10.4).

---

## 7. Analytics

**Purpose:** Evaluate historical availability and latency. Page file and URL stay `reports.html`.

What exists (and stays):

- Target/group tree (`tree_mode` = `group|tag|flat`), a **metric** selector (`availability|latency|changes`), a **range** selector (`1h|6h|24h|7d|30d|90d|1y|custom`, default 24 h), a **granularity** selector (`auto`, the default, or `minute|hour|day|month|year`), chart presentation and filters. Section order of the report view: header, toolbar, context line (metric, bucket size, window), summary, chart, and for Availability the episodes list last. The dashboard's report dialog uses the same view and gets the same range and granularity controls. The chart legend toggles (which series and status bands are shown) are remembered per chart (latency, availability) across targets, tabs and visits. Design: `reports_range_design.md`.
- Availability and Latency are **one metric toggle on one page**, not separate destinations. Rev. 1's "Historical Trends" does not exist and is out of scope.

URL contract (extended, must be preserved): `entity_ids`, `tree_mode`, `metric`, `granularity`; additive: `range` (+ `start`, `end` for `custom`). The default range (24 h) and automatic granularity are omitted; the metric, range and granularity are written as the user changes them. State is written with `replaceState` (selection must not fill the history).

Changes: menu/breadcrumb label **Reports → Analytics**; `<title>` and the dynamic title key (section 3). The setting key `ui.report_targetbar_tab` keeps its name.

---

## 8. System

**Purpose:** *Is the application running correctly, and what is needed to diagnose it?* Page heading: **System**. Page-level elements stay above the tabs: the status banner and issue list (server and client findings), **Copy diagnostics** and **Refresh**.

Tabs (unchanged): **Overview, Services, Logs, Developer.**

### 8.1 Overview (operators)

| Card (`id`) | Rows (row ids) | Change |
|---|---|---|
| Application (`application`) | `version`, `web_version`, `production_mode`, `started_at`, `uptime`, `server_time`, `timezone` | **remove** `build_time` (moves to Developer) |
| Monitoring (`monitoring`) | `targets_total`, `targets_active`, `targets_checking`, `targets_notifying`, `groups_total`, `last_check_at`, `check_interval`, `maintenance_active`, `dnd_active` | none |
| Monitoring data retention (`retention`) | `history_hours` and the five retention rows | **rename the title** (was "Data retention"). These are fixed, read-only limits for monitoring data (check history, statistics, change events); they are not the backup and operations-log retention edited in Administration → Data Management → Schedule & Retention, and "Data Management" would collide with that destination |
| Database (`database`) | `db_connected`, `db_mode`, `db_name`, `db_version`, `db_latency`, `db_size`, `db_migration_state`, `db_migration_current`, `db_migration_head` | **remove** `db_address` (moves to Network and ports) |
| ~~Storage and logs~~ (`storage`) | | **removed from Overview**, moves to Developer |
| ~~Network and ports~~ (`network`) | | **removed from Overview**, moves to Developer |

### 8.2 Services

Components reported by the backend (`service_probes.py`): **API** (`app`), **Database** (`db`), **Data-management worker** (`dm-worker`), **Web UI** (`web`), each with state, health, latency where applicable and error detail. The scheduler runs inside the API process and is **not** a separate service. No change except the rule that detailed database facts are not repeated here (Overview shows database health; Services shows whether the component works).

### 8.3 Logs

Actual log records: filters **From / To / Log level**, manual refresh and refresh interval, download of the filtered view and of all log files. There is **no text search**; rev. 1's "searching" is not a requirement (optional future work). Log paths and logging configuration are shown in Developer → Storage and logs.

### 8.4 Developer (developers and support)

Card order and changes:

| Order | Card (`id`) | Change |
|---|---|---|
| 1 | Build (API image) (`build`) | **add** row `build_time` (effective build time, from `overview.application.build_time`, with its source from `developer.build.build_time_source` shown like the existing `version_source` row). All current rows stay, including `image_version`, `image_build_time` |
| 2 | Build (web image) (`web_build`) | **remove** `web_version2` (duplicates Overview `web_version`); keep build info status, version source, build time, git commit/branch, i18n check |
| 3 | Runtime (`runtime`) | none (includes `config_generation`) |
| 4 | Database internals (`db_internal`) | none |
| 5 | Network and ports (`network`) | moved from Overview; rows `api_port`, `web_port`, `api_base_url`, **`db_address`** (moved from Database), `db_published`, `db_exposed` |
| 6 | Storage and logs (`storage`) | moved from Overview; rows unchanged |
| 7 | Container environment (`environment`) | none; secrets are never shown |
| 8 | Web UI (`frontend`) | none (language, supported languages, page origin, `config.json` version). Rev. 1 did not mention this card |
| 9 | Libraries (`packages`) | none (last because it is the longest) |

With `SYSTEM_INFO_DETAIL=minimal` the server omits the developer section and the Developer tab stays disabled. Consequence, intended: storage paths, ports and database address are no longer visible in minimal mode. (Backend follow-up, not required here: the API still returns `overview.storage` and `overview.network`; moving them under `developer` needs a `schema_version` bump.)

### 8.5 URL state

Keep the hash: `system.html#services`, `#logs`, `#developer`; Overview has no hash. `?tab=<id>` is accepted on load and rewritten to the hash. Tab clicks push a history entry and a `hashchange`/`popstate` listener applies the state (D7).

---

## 9. Information ownership

One primary location per field. The page that owns a field is the only one that renders it.

| Information (row ids) | Owner |
|---|---|
| Effective API version, Web UI version (`version`, `web_version`) | System → Overview → Application |
| Mode, started, uptime, server time, time zone | System → Overview → Application |
| Build time (`build_time`), git branch/commit/tag, dirty flag, image version/build time, version source, build-info file status, i18n check, environment overrides | System → Developer → Build (API image) |
| Web build time, git commit/branch, version source, build-info status, i18n check | System → Developer → Build (web image) |
| Target and group counts, last check, check interval, maintenance and DND state | System → Overview → Monitoring |
| Monitoring data retention limits (read-only) | System → Overview → Monitoring data retention |
| Backup retention and operations-log retention (editable) | Administration → Data Management → Schedule & Retention |
| Connection, mode, name, server version, response time, size, schema migration state | System → Overview → Database |
| Driver, user, server time zone, server data directory, connection pool | System → Developer → Database internals |
| API/Web ports, API address, database address (`db_address`), published port, exposure | System → Developer → Network and ports |
| Database data folder, backup folder, log folder, log file, file logging flag | System → Developer → Storage and logs |
| Python, OS, architecture, hostname, container flag, PID, UID, configuration generation | System → Developer → Runtime |
| Proxy variables, detail level | System → Developer → Container environment |
| Installed libraries | System → Developer → Libraries |
| Language, supported languages, page origin, `config.json` version | System → Developer → Web UI |
| Component health (API, database, worker, Web UI) | System → Services |
| Log records, log downloads | System → Logs |
| Notification behavior | Settings → Alerting |
| Templates, notification rules, channels | Administration → Notifications → Setup |
| Notification events | Administration → Notifications → Notification History |

The same component may be viewed from different perspectives (Overview: database healthy; Services: component up; Developer: pool and endpoints) but not as the same detailed field.

---

## 10. URL and navigation-state contract (normative)

### 10.1 Canonical URLs

```text
/admin.html?section=settings&tab=general|monitoring|alerting|time-windows        (default general)

/admin.html?section=administration&tab=targets|groups|notifications|data        (default targets)
/admin.html?section=administration&tab=notifications&view=setup|history         (default setup)
/admin.html?section=administration&tab=notifications&view=history&entity_id=<id>&incident_id=<id>
/admin.html?section=administration&tab=data&view=overview|backups|seed|policy|operations   (default overview)

/reports.html[?entity_ids=<id>&tree_mode=…&metric=…&range=…&granularity=…]      (range is additive)
/system.html[#services|#logs|#developer]                                        (overview = no hash)
/index.html                                                                     (unchanged)
```

### 10.2 Resolution on load and on popstate (admin)

1. If `section` is `settings` or `administration`: use it. An invalid `tab` for that section falls back to the section default; an invalid `view` falls back to the tab default.
2. Otherwise map the legacy `tab` (10.3). Values of the new vocabulary without a section are accepted when unique (`general|monitoring|alerting|time-windows` → Settings; `targets` → Administration).
3. Nothing matches: Administration → Targets (today's default for a bare `/admin.html`).
4. Keep only parameters that belong to the resolved destination (`entity_id`, `incident_id` for history); drop the rest.
5. Rewrite the URL to the canonical form with `replaceState`.

### 10.3 Legacy URLs

| Existing | Destination |
|---|---|
| `?tab=entities` (also `entities.html`) | Administration → Targets |
| `?tab=groups` | Administration → Groups |
| `?tab=notifications` | Administration → Notifications → Setup |
| `?tab=events[&entity_id=][&incident_id=]` | Administration → Notifications → Notification History (parameters kept) |
| `?tab=settings` | Settings → General |
| `?tab=data` | Administration → Data Management → Overview |
| `view=retention` (rev. 1 spelling) | `view=policy` |
| `system.html?tab=<id>` | `system.html#<id>` |

Reports and dashboard links are unchanged.

### 10.4 History policy

| Event | History |
|---|---|
| Level-1 link to another page | normal navigation |
| Level-1 link to `admin.html` while on `admin.html` (Settings ↔ Administration) | intercepted, handled in-page, **push** (left click without modifier keys, same origin; middle-click/`target=_blank` use the browser default) |
| Level-2 / level-3 tab click that changes the destination | **push** (no entry when the destination is unchanged) |
| Canonicalisation on load, invalid-value fallback | **replace** |
| Reports selection, filters, search, sort, pagination | **replace** or not in the URL (unchanged) |
| Back / Forward | `popstate` applies the state without pushing |

### 10.5 Unsaved Settings (must)

All in-app navigation inside `admin.html` (menu links, tabs, views, Back/Forward) goes through one function that first awaits `settingsApp.flushPendingOpsSaves()`.

- Save fails (for example a validation error): navigation is cancelled, the user stays on the card, the error is shown. On `popstate` the previous URL is restored with a push.
- Links to other pages keep the existing guard (C1) behavior.
- Recommended: warn on `beforeunload` while `hasPendingOpsSaves()` is true (closing the tab loses unsaved edits today).

### 10.6 Reloads

- Entering a level-2 destination from outside reloads it exactly as `activateTab()` does today (cross-tab edits, for example group cascade to target flags, must show up). For Settings the destination is the **section**: entering Settings reloads once; moving between its group tabs does not (all groups are one form and one data load, and a reload would discard edits in progress).
- Switching a level-3 view or a Settings group tab does not reload, except: entering **Notification History** loads events (as the Events tab does now) and entering a Data Management view loads that view (as `setView` does now).
- Opening the same destination twice does not reload twice.

### 10.7 Gated and invalid states

- Data Management locked: see 6.4. Navigation items are never hidden because of the token.
- Unknown values and parameters: defaults, no error page.
- Refresh and direct links restore the exact destination, including `view` and history parameters.

---

## 11. Items that must not become navigation entries

Sorting, filtering, search fields, target/group selectors, date range, chart granularity and metric, dashboard display modes, expand/collapse, modal dialogs, create/edit/delete, pause/resume/mute, backup/restore dialogs, schedule editors, individual operation actions, the Advanced toggle, Refresh and Copy diagnostics.

---

## 12. Implementation plan

Phases are independently shippable in this order. Phase 3 does not depend on Phases 1–2. Phase 0 does not block development.

**Compatibility rule:** no existing `data-ops` / `data-ops-card` key, `data-dm` view id, panel or tab id, field name or URL changes meaning; new URL parameters are additive; a relabel is a catalogue-only change.

### Phase 0: Label validation (tree test)

- Before Phase 1 is released, run a tree test of the labels in 3.2: at least five operators (at least two who did not write this document), the ten tasks below, first-click success.

  | # | Task | Expected destination |
  |---|---|---|
  | 1 | Stop alerts during tonight's planned reboot | Settings → Time Windows |
  | 2 | Find out why you did not get an alert yesterday | Administration → Notifications → Notification History |
  | 3 | Add a place to send alerts (for example e-mail) | Administration → Notifications → Setup |
  | 4 | Change how often targets are checked by default | Settings → Monitoring |
  | 5 | Check whether the database is reachable | System → Overview or Services |
  | 6 | Restore last night's backup | Administration → Data Management → Schema Backups |
  | 7 | See last month's uptime of one target | Analytics |
  | 8 | Pause one target for the weekend | Dashboard or Administration → Targets |
  | 9 | Download the application logs | System → Logs |
  | 10 | Find the version number for a bug report | System → Overview |

- Success: at least 80% correct first clicks per task. Below that, swap the label for the alternative named in 3.2 (a catalogue-only change, guide rule 6) and repeat that task. Record the results in an appendix.

### Phase 1: Level-1 navigation and page chrome

- Edit the menu in `index.html`, `admin.html`, `reports.html`, `system.html`: five entries (section 3). **Phase 1 links use the legacy URLs** (`/admin.html?tab=settings`, `/admin.html?tab=entities`) because `section` is not understood until Phase 2; Phase 2 switches them to the canonical links.
- Breadcrumb labels, `<title>`s, system page heading, `entities.html` text, Reports title key.
- `admin.html`: extend the inline `<head>` script so the breadcrumb label, `<title>` and main-menu mark are Settings or Administration from the first paint (`section` if valid, else legacy `tab=settings` → Settings, else Administration). In Phase 1 only the legacy `tab` applies. (Phase 2 adds the end-of-body script that applies the whole destination, see Appendix E, fix 1.)
- i18n keys (3 locales): `Administration`, `Analytics`, `System_page` (the level-1 label; the key `System` already means the theme option "Follow system", so the page label has its own key, shaped like the existing `DND Exempt_column`), the four whole-string page titles `Uptime Guard · Settings`, `· Administration`, `· Analytics`, `· System` (document titles are translated as whole catalogue strings), `Analytics · {{name}}`, `Administration · Targets`.
- Tests: new `web/tests/nav.menu.test.mjs` (the four menus have identical entries and order, every `href` targets an existing page, every label has a catalogue key). Run `npm run lint:i18n`, `npm test`, and check the bundle budget.
- Acceptance: all four pages show the same menu; no English flash for the new labels; existing bookmarks work.

### Phase 2: admin navigation model

- New `web/src/js/admin/adminNav.js`: `resolve(url)`, `toUrl(state)`, `navigate(state, {replace})`, `popstate` handler, in-page link interception, call of `flushPendingOpsSaves()` (10.5). `adminMain.js` `activateTab()` becomes `apply(state)`.
- State → DOM mapping (existing ids are kept):

  | State | Panel | Tab bar item |
  |---|---|---|
  | settings, `<group>` | `panel-settings` (+ group) | Settings tab bar |
  | administration, targets | `panel-entities` | Administration tab bar |
  | administration, groups | `panel-groups` | |
  | administration, notifications, setup | `panel-notifications` | |
  | administration, notifications, history | `panel-events` | |
  | administration, data, `<view>` | `panel-data` (+ `setView`) | |

- `admin.html`: section-aware tab bar (only the active section's tabs are shown), Settings group tabs, Notifications view bar, Data Management label and sub-tab label `Operations`, heading fixes (`Notification rules`, `</h2>`); the inline head script now also reads `section`.
- `settingsApp.js`: group visibility (5.2). `dataMgmtApp.js`: report view changes to the admin shell (it already exposes `setView`).
- i18n keys: `Alerting`, `Time Windows`, `Data Management`, `Setup`, `Notification History`, `Notification history ·`, `Notification rules`, `Schema Backups`, `Schedule & Retention`, `Logging`, `Checker defaults`, `Connections`, `Notification policy` (`Operations` already exists). The sub-tab labels `Schema backups` and `Schedule & retention` change to the Title Case forms.
- Tests: new `adminNav.test.mjs` (table-driven resolution of every row in 10.3, invalid values, parameter preservation, push vs replace, popstate, flush before leaving, cancelled navigation on failed save, locked Data Management keeps `view`); update `admin.layout.test.mjs` (its "dedicated Log tab" test asserts `.settings-ops-tab[data-ops="log"]`; assert that the `log` card and its fields exist in the General group instead); check `dataMgmt.app.test.mjs` for sub-tab labels.
- Acceptance: the level-2/3 tab bars wrap at 360 px without truncation or horizontal page scroll; every legacy URL lands on its destination and is rewritten; Back/Forward walk through destinations; edits made in Settings are saved when switching sections and when pressing Back; no data loss on any path in 10.4.

### Phase 3: System page cleanup

- i18n keys: `Monitoring data retention`, `Build time shown comes from`, `Database address` (the former `Address` label of the database row, now on Developer → Network and ports).
- `model.js`: card moves and row changes (8.1, 8.4), card order; `page.js`: heading, `?tab=` alias, `pushState` + `hashchange`/`popstate`.
- Tests: update `system.page.test.mjs` (Overview no longer renders `build_time`, `db_address`, `storage`, `network`; Developer renders them; Web build has no duplicate version; minimal detail still disables Developer; hash behavior; copy diagnostics still complete and secret-free).
- Acceptance: no field appears twice across tabs (section 9); copy diagnostics content is unchanged except section order.

### Phase 4: Ship-readiness checklist

All items must pass before the change is released.

| Area | Check |
|---|---|
| Reachability | Every pre-existing function is reachable: Targets, Groups, Templates, Notification rules, Channels, Notification History with filters and purge, every Settings card, every Data Management view, Analytics, every System tab |
| URLs | Every row of 10.3 lands on its destination and is rewritten; refresh and direct links restore `view` and history parameters; Back/Forward walk through destinations; `entities.html` and the dashboard links to Analytics work |
| Unsaved edits | Edit a Settings card, then use each of: group tab, section switch, menu link, Back. The edit is saved each time; a failing save cancels the navigation |
| Locked state | Data Management locked: URL keeps `view`; unlock shows that view |
| Ownership | Use section 9 as the checklist: every field has exactly one owner; no field appears on two System tabs |
| i18n | `npm run check:i18n:ci` passes; no English flash of new labels in `zh-CN` and `zh-TW` (`web/bugs.md` #1) |
| Tests | `npm test` and `npm run lint` pass; the new nav, adminNav and system tests exist (Phases 1–3) |
| Budget | The dashboard stays below 330,000 eager bytes (`bundle.test.mjs`) |
| Layout | Menu and tab bars at 360 px (3.3); keyboard use of the tab bars; the new bars use `role="tablist"`, `role="tab"` and `aria-selected` (the previous admin tab bar had `role` but no `aria-selected`; it is added) |
| Labels | Phase 0 results recorded; any label that failed is swapped for its documented alternative |

### Risks

| Risk | Mitigation |
|---|---|
| Unsaved Settings lost on in-page navigation (C1) | single navigation function, tests in Phase 2 |
| Back/Forward loops or duplicate entries | push only on destination change; popstate never pushes |
| English flash of new labels (C5) | static labels + inline head script; manual check in Phase 4 |
| Menu drift across four pages | consistency test (D11) |
| Operators relying on storage/network cards in minimal mode | documented consequence (8.4) |

---

## 13. Final hierarchy

```text
Uptime Guard
├── Dashboard                        index.html            (no sub-navigation)
├── Settings                         admin.html?section=settings
│   ├── General                      Appearance · Logging
│   ├── Monitoring                   Checker defaults · Connections · Scheduler
│   ├── Alerting                     Notification policy
│   └── Time Windows                 Maintenance · Do-Not-Disturb
├── Administration                   admin.html?section=administration
│   ├── Targets
│   ├── Groups
│   ├── Notifications
│   │   ├── Setup                    Templates · Notification rules · Channels
│   │   └── Notification History
│   └── Data Management
│       ├── Overview
│       ├── Schema Backups
│       ├── Seed Data
│       ├── Schedule & Retention
│       └── Operations               Tasks · Audit log
├── Analytics                        reports.html          (Availability | Latency toggle in page)
└── System                           system.html
    ├── Overview                     Application · Monitoring · Monitoring data retention · Database
    ├── Services                     API · Database · Data-management worker · Web UI
    ├── Logs
    └── Developer                    Build (API) · Build (web) · Runtime · Database internals ·
                                     Network and ports · Storage and logs · Container environment ·
                                     Web UI · Libraries
```

**Final design rule:** Dashboard is for observing and operating; Settings is for configuring behavior; Administration is for managing resources and data; Analytics is for evaluating history; System is for understanding application health and diagnosing problems.

---

## 14. Page action bars (normative)

The buttons at the top right of every page, tab and panel follow one rule, so a button's look says what it does and its place is predictable. `web/tests/actionBars.test.mjs` enforces it.

### 14.1 Types

| Type | Look | Place in a bar |
|---|---|---|
| **Utility** (Refresh; icon-only tools) | `btn btn-ghost btn-sm`; icon-only adds `btn-square` | first |
| **Secondary** action (changes something, not the main task) | `btn btn-outline btn-sm`; destructive adds `btn-error` | between utility and primary |
| **Primary** action (the view's main create/commit) | `btn btn-primary btn-sm` | last; at most one per bar |
| **Toggle** (a mode, a pin) | `btn btn-ghost` + `aria-pressed`; pressed adds `btn-active text-primary` (`setToggleButtonPressed`) | outside the action cluster, with the caption or title |
| Size | `btn-sm` in a bar; `btn-xs` for micro controls inside a panel (pin); never the default size | |

Ghost is for Refresh, icon-only tools and toggles; a text button that does something is outline or primary.

### 14.2 Refresh

- **First** button of its bar, never last or alone.
- Only where the data changes without the user's action and is not polled: **Notification History**, **Data Management**, **System**. Targets, Groups, Settings and Notification Setup reload when entered (10.6) and change only through their own forms, so they have no Refresh.
- A new view gets a Refresh only if it meets the same test.

### 14.3 Inventory (as built)

| Place | Bar, left to right |
|---|---|
| Dashboard header | New target, Mute all, Unmute all, Pause all, Resume all, Recheck all: ghost, small, square icons. The order is fixed (bulk operations; "Recheck all" is an action, not a data refresh) |
| Targets | **+ New Target** (primary) |
| Groups | **+ New Group** (primary) |
| Notifications → Setup | **+ New** (primary) in each of the Templates, Notification rules and Channels headers |
| Notifications → Notification History | Refresh (ghost), Purge older than N days (outline, error) |
| Settings | the Advanced toggle beside the caption; no action cluster. Save All is the form footer (primary) |
| Data Management | Refresh (ghost), Lock (outline); in views: Pause monitoring, Preview cleanup, Run cleanup now (outline) |
| Analytics | pin (toggle, `btn-xs`) and drawer toggle (ghost, icon) |
| System | Refresh (ghost), Copy diagnostics (outline) |

Out of scope: row-action icon buttons in tables (`btn btn-square w-7 h-7`), the dashboard View panel's segmented controls, and modal buttons.

### 14.4 Where does a new button go?

1. Does it start the view's main task (create, save)? Primary, last.
2. Does it change something else (lock, run, purge)? Outline, after Refresh; add `btn-error` if destructive.
3. Does it only re-read data? It is Refresh: first, and only if 14.2 allows it.
4. Does it switch a mode? A toggle, with the caption.

---

## Appendix A: Review log (rev. 1 → rev. 2)

| # | Rev. 1 statement | Finding (evidence) | Resolution |
|---|---|---|---|
| 1 | Dashboard has a "Groups / Charts" switch | No such switch; the View panel has Grouped/Flat, Relaxed/Compact/Aggregate and a Charts expand control (`index.html`) | Corrected (section 4) |
| 2 | Dashboard children (Monitoring Overview, Targets, Groups, Charts…) in the hierarchy | They are content, not destinations | Dashboard has no sub-navigation |
| 3 | Settings submenus switch content | The eight tabs only scroll; all cards are always visible (`switchOpsTab`) | New group visibility behavior (5.2) |
| 4 | "Retry" belongs to Notification Behavior | Retry settings are `checkers.retry_count/retry_delay` in **Checkers**; there is no notification retry | Removed from Alerting |
| 5 | General → Connections is "application connection settings" | The card is proxies and Docker hosts (`checkers.proxies`, `checkers.docker_hosts`) used by checkers | Moved to Monitoring (D3) |
| 6 | Settings navigation is safe | The leave-guard ignores same-path links (`bindOpsNavigationFlush`) | Single navigation function and flush rule (10.5) |
| 7 | "Notification Rules" section | Heading is "Notifications"; headings are `<h2>…</h3>` | Rename and tag fix (6.3) |
| 8 | Data URL `view=retention`; sub-tab "Operations" | View id is `policy`; label is "Operations log"; the view holds Tasks and Audit log | Existing ids kept; alias for `retention` (10.3) |
| 9 | Data Management needs no special handling | Admin-token gate with unlock form (`dataMgmtApp.js`) | Gate preserved, locked-state rule (6.4, 10.7) |
| 10 | URL scheme omits Events deep links | `entity_id` and `incident_id` are read by `notificationEventsApp.js` | Preserved on history view |
| 11 | Back/Forward is supported | Every URL write is `replaceState`; Reports does it deliberately | Push/replace policy (D7, 10.4) |
| 12 | Analytics has Availability, Latency and Historical Trends | One metric toggle; no trends feature; only the first `entity_ids` value is used | Corrected; Historical Trends dropped (D12) |
| 13 | System Overview has no deployment details; Developer owns them | Overview still renders Storage, Network, `build_time`, `db_address`; Web UI version appears twice | Card/row moves (8.1, 8.4) |
| 14 | Overview panel named "Data Management" | Collides with Administration → Data Management; and System's retention (monitoring data, fixed) is a different thing from Data Management's retention (backups, operations log) | Card titled "Monitoring data retention" (8.1) |
| 15 | Developer lists no Web UI card | Card `frontend` exists | Documented (8.4) |
| 16 | System URL is `?tab=` | System uses the hash, covered by tests (C8) | Hash kept; `?tab=` accepted (8.5) |
| 17 | Logs support "filtering and searching" | Filters are time range and level; no text search | Corrected (8.3) |
| 18 | Services may include a scheduler | Components are API, Database, Data-management worker, Web UI | Corrected (8.2) |
| 19 | "No unnecessary reloads" | `activateTab()` always reloads on purpose | Reload rules (10.6) |
| 20 | Breadcrumb, titles, `entities.html` not covered | All carry the old labels | Section 3 |
| 21 | i18n not covered | Seven new keys; CI is strict; breadcrumb flash bug | Section 12, Appendix B |
| 22 | Menu implementation not covered | Duplicated markup in four pages | Consistency test (D11) |
| 23 | "Existing permissions remain unchanged" | There are no roles; only the Data Management admin token | Stated in C4 |
| 24 | `minimal` detail not covered | Server omits the developer section | Consequence documented (8.4) |

Also noted, but out of scope: the existing Simplified Chinese translation of "Channels" is inaccurate and should be reviewed.

## Appendix B: i18n changes

New keys (add to `en`, `zh-CN`, `zh-TW`); the suggested translations need review by a native speaker. Where an existing key already has a translation, it is reused.

| Key | Translation meaning |
|---|---|
| Administration | Management and administrative functions |
| Analytics | Analysis and reporting |
| Alerting | Alerts and notification delivery |
| Time Windows | Scheduled time windows |
| Data Management | Data-management tools and operations |
| Setup | Configuration and initial setup |
| Notification History | Historical notification records |
| Notification history · | Notification history page label with a contextual suffix |
| Notification rules | Rules that govern notification delivery |
| Schema Backups | Backups of the application database schema |
| Schedule & Retention | Scheduled jobs and retention policies |
| Monitoring data retention | Retention of monitoring and status data |
| Logging | Application and system logs |
| Checker defaults | Default settings for checkers |
| Connections | External connections and integrations |
| Notification policy | Global notification behavior and policy |

Changed usages (existing keys): "Reports · {{name}}" → "Analytics · {{name}}"; "Operations log" → "Operations"; "System Information" → "System"; "Notification log ·" → "Notification history ·"; "Schema backups" and "Schedule & retention" → Title Case forms in the sub-tabs; "Data retention" → "Monitoring data retention" on the System card; Settings card headings "Log", "Checkers", "Connection", "Notification" → "Logging", "Checker defaults", "Connections", "Notification policy" (the old keys may still be used elsewhere; prune only when unused). The menu entries "Reports" and "Configuration" are no longer used (remove with `i18n:sync:prune` once unused).

## Appendix C: Disposition of the external review (branch `feat/info_arch_navi`)

The review appears to have been written against rev. 1; points already resolved in rev. 2 are marked.

| Review point | Disposition | Where |
|---|---|---|
| 2A Settings/Administration boundary fuzzy; move Maintenance and DND | **Accepted** the need for a testable rule. **Not accepted**: moving Maintenance/DND. They are rule lists inside the settings namespace `time_windows` (no id, no endpoint, one global policy each), so the rule keeps them in Settings | D13, 2.1 |
| 2B Mixed grouping criteria | **Partly accepted**: one axis per section is now explicit; mixing across sections is intended because each answers a different question. No structural change | 2.1 |
| 2C Dashboard overloaded; dual homes for Targets/Groups | Dashboard children were already removed in rev. 2. **Accepted**: a dual-home rule. Evidence for the real overlap: `QuickEditModal.js` edits one target or group with the admin forms' fields and validation | D14, 2.1 |
| 2D Analytics thin, three near-identical views | **Already resolved** (rev. 2): one page with a metric toggle; "Historical Trends" dropped | 7, D12 |
| 2E Services underspecified | **Already resolved** (rev. 2): the four components are emitted by `service_probes.py` (`app`, `db`, `dm-worker`, `web`); the scheduler is not a separate service | 8.2 |
| 3A Circular descriptions | **Accepted**: one-sentence user goal per destination; field-level tables stay for implementers | 3.2 |
| 3B Inconsistent naming style | **Accepted**: style guide and Title Case. "Notification History" **accepted**. "Backups" **not accepted**: Seed Data is a settings snapshot and the UI says it is not a backup. "Check Defaults" **not accepted**: the card mixes defaults with execution limits. "Data Management" kept because bare "Data" is ambiguous | 3.1, 3.2 |
| 3C "Analytics" vs "Reports" | Kept, with rationale and the alternatives considered | 3.2 |
| 3D "System" too broad | Kept; tabs carry one-line goals and a stated axis (diagnostic depth) | 2.1, 3.2 |
| 3E No user-language validation | **Accepted**: tree test with ten tasks and a pass threshold; labels are provisional and changing one is catalogue-only | D15, Phase 0 |
| 4 Rationale column | **Accepted** | 3.2 |
| Mobile navigation decided late | **Accepted**: decided now | D16, 3.3 |
| Ownership table as a living checklist | **Accepted** | Phase 4 |
| *Found while checking the review* | "Availability" meant two things (Settings group vs Analytics metric) → **Time Windows**. "Retention" meant two things (monitoring data vs backups) → **Monitoring data retention** | D15, 8.1 |

## Appendix D: Disposition of the follow-up proposal (commit `ca8fcf4`)

The proposal's file and diff could not be read (the repository is not publicly reachable from the review environment), so it was evaluated from its summary.

| Proposal | Disposition | Reason |
|---|---|---|
| Rules table: Settings = global policy/defaults, Administration = resource CRUD + history; decision tests | **Already covered**, with code evidence | 2.1 |
| Targets/Groups primary home in one place; Dashboard = observe/operate + quick edit | **Already covered** | D14, 2.1 |
| Maintenance and DND stay in Settings unless they become CRUD resources | **Already covered** | 2.1 |
| Fixed component list for System → Services | **Already covered**, verified against `service_probes.py` | 8.2 |
| Analytics collapsed to one surface; Availability / Latency / **Trends** as on-page filters | **Partly adopted.** One surface and an on-page metric toggle exist; there is no "Trends" feature or filter | 7, D12 |
| Keep the Configuration shell; Settings and Administration as groups inside it | **Rejected** (kept the `admin.html` shell, split at level 1) | Alternatives considered |
| Style guide; one-sentence user goals | **Already covered** | 3.1, 3.2 |
| Rename Reports → Analytics; System Information → System; Events → Notification history; Operations log → Operations | **Adopted** (already in this document) | 3.4 |
| Rename Log → Logging; Connection → Connections; Notification → Notification policy; Checkers → Checker defaults | **Adopted** | 3.2, 5.1 |
| "DND" → "Do not disturb" | **No change needed**: the "DND" tab abbreviation disappears with the tab row; the card heading is already "Do-Not-Disturb" | 3.2 |
| Schema backups → **Backups** | **Rejected**: Seed Data (same tab) is a settings snapshot and the UI states it is not a backup | 3.2 |
| Schedule & retention → **Retention** | **Rejected**: the view holds scheduled backups and scheduled cleanup as well as retention rules; "Retention" alone hides half of it | 6.4 |
| Stable `data-ops` / tab keys; label-only changes preferred | **Adopted** as the compatibility rule | 12 |
| Mapping table from current artifacts to labels | **Adopted** | 3.4 |
| Validation checklist for ship readiness | **Adopted** (concrete checks per area) | Phase 4 |

## Appendix E: As-built notes (rev. 5)

Implemented in three commits on `feat/info_arch_navi`: Phase 1 (menu, breadcrumbs, titles), Phase 2 (admin navigation model), Phase 3 (System page). Where the build differs from or adds to the design above:

| Topic | As built |
|---|---|
| Level-1 label **System** | Uses the catalogue key `System_page` (English value "System"). The existing key `System` is the theme option and translates to "Follow system" in `zh-CN` / `zh-TW`; reusing it would have shown the wrong text. The menu link, breadcrumb and page heading carry `data-i18n="System_page"` |
| Page titles | Each is a whole catalogue string (`Uptime Guard · Settings`, …); `adminNav` sets the title through `t()` and follows `ug:languagechange` |
| First paint on `admin.html` | Both breadcrumb labels are static (`data-crumb="settings"` / `"administration"`); an inline head script sets `html[data-admin-section]` and CSS shows one. `tests/adminNav.test.mjs` runs the inline script against the resolver for every URL in the resolution table, so the two cannot drift |
| Cards hidden by group | The `hidden` utility. Verified in the compiled CSS: `.hidden` sits directly in the `utilities` layer, daisyUI's `.card{display:flex}` in a nested sub-layer, so `hidden` wins |
| New files | `js/admin/adminNavModel.js` (pure state model), `js/admin/adminNav.js` (controller). `settingsApp` gains `showGroup()`; `dataMgmtApp` gains `getView()` and `onViewChange()`; `notificationEventsApp` gains `applyDeepLink()` |
| Closing the tab | A `beforeunload` prompt while Settings edits are unsaved (recommended in 10.5; implemented) |
| Level-1 dropdown | Closed after an in-place link navigation (a page load used to close it) |
| Menu URLs | Canonical `section=` links from the start (Phase 1 and 2 were built together, so the legacy-URL intermediate step was not needed); legacy URLs still resolve |
| System `?tab=` and history | Tab choice pushes history; `popstate` / `hashchange` re-apply; `?tab=` is rewritten to the hash in place |
| `build_time` | Developer → Build shows the effective build time and `Build time shown comes from` (`developer.build.build_time_source`) |
| Catalogue | 25 keys added in all three locales; the 14 keys orphaned by the change were removed (the 247 older unused-key warnings are untouched) |
| Tests | Added `nav.menu.test.mjs` (7), `adminNav.test.mjs` (49) and 7 tests in `system.page.test.mjs`; updated `admin.layout.test.mjs` and `dataMgmt.app.test.mjs`. Each new behavior was mutation-checked (disable the safeguard, see a test fail) |
| Not verified here | No browser was available: layout at 360 px, keyboard use of the tab bars and the visual result are still to be checked by hand (Phase 4) |
| Known, out of scope | the Simplified Chinese translation of “Channels” incorrectly means “channel count”; the API still returns `overview.storage` / `overview.network` under `overview` (moving them under `developer` needs a schema bump) |

### Post-implementation fixes (rev. 6)

Six defects found after the implementation was in use, with their causes:

| # | Defect | Cause | Fix |
|---|---|---|---|
| 1 | Opening Settings (or any deep link) flashed Targets first | The static markup always showed Targets; the URL was applied only by `nav.start()`, after the config fetch, the public-config fetch and five sequential `app.start()` calls | Neutral static markup plus an end-of-body inline script that applies the destination (panel, tabs, Settings cards, menu mark) before first paint. `tests/prepaint.test.mjs` checks, for every URL of the resolution table, that it yields the same page as the controller |
| 2 | The Advanced button never showed its mode | Only `aria-expanded` changed; the look was always ghost | `bindAdvancedToggle`: `aria-pressed`, filled button, label "Advanced: On / Off" (follows the language) |
| 3 | The pin differed between dashboard and Analytics | Analytics carried a pasted copy of the icon and its own size and pressed look; `data-ug-icon` worked on the dashboard only | `utils/toolbarIcons.js` (`mountIcons`) and `utils/pinButton.js` (`syncPinButton`) shared by both pages, dashboard style |
| 4 | The sun icon flashed before the real theme icon | The icon was chosen by JS after the config loaded; the markup defaulted to the sun | The inline head script reads the stored selection (or the cached `UG_ThemeEffective`) into `html[data-theme-selection]`; CSS shows that icon; `theme.js` keeps both in step |
| 5 | The main menu sometimes marked the wrong page | `highlightMainNav()` in `i18n.js` ran once at i18n start-up from the URL at that moment: it never re-ran after in-page navigation, and a legacy `?tab=settings` URL resolved to Administration | Removed from `i18n.js`. `html[data-nav]` (static per page; `admin.html`: head script, then `adminNav`) and CSS mark the entry; `aria-current` follows |
| 6 | Top-right buttons were inconsistent | Types, sizes and the place of Refresh had drifted per page | Section 14; Refresh removed from four views; buttons retyped; `tests/actionBars.test.mjs` |

Two implementation notes: the new CSS for 4 and 5 is deliberately **unlayered** (a rule in `@layer base` loses to the `.hidden` utility, so the pre-paint icon would never show; `prepaint.test.mjs` checks the nesting), and the controller, not `settingsApp`, now hides the cards of inactive Settings groups.
