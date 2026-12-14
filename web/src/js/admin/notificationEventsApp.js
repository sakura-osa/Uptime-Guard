/**
 * Notification event log (send / suppress / fail) for the admin Events tab.
 * Backed by GET/DELETE /api/v1/notification-events.
 *
 * UX matches Targets / Groups: live filters (no Apply), shared pager chrome,
 * sortable column headers, Title/reason link opens detail modal.
 */

import { createApiClient } from "../api/client.js";
import { createEndpoints } from "../api/endpoints.js";
import { t, N_, onLanguageChange } from "../i18n.js";
import { ADMIN_PAGE_SIZES, getCheckTypeLabel } from "../config/constants.js";
import { store } from "../state/store.js";
import { iconPrevious, iconNext, iconClose } from "../utils/icons.js";


const PAGE_SIZE_KEY = "UG_Admin_Events_PageSize";
const PAGE_SIZES = ADMIN_PAGE_SIZES;
const DEFAULT_PAGE_SIZE = 25;
const INPUT_DEBOUNCE_MS = 400;

const SORTABLE = [
  { key: "created_at", label: N_("When") },
  { key: "status", label: N_("Status") },
  { key: "event_type", label: N_("Type") },
  { key: "entity_id", label: N_("Entity ID") },
  { key: "entity_name", label: N_("Target") },
  { key: null, label: N_("Title / reason") },
  { key: null, label: N_("Incident") },
  { key: "check_type", label: N_("Check Type") },
];

function readPageSize() {
  try {
    const n = Number(localStorage.getItem(PAGE_SIZE_KEY));
    if (PAGE_SIZES.includes(n)) return n;
  } catch {
    /* ignore */
  }
  return DEFAULT_PAGE_SIZE;
}

function writePageSize(n) {
  try {
    localStorage.setItem(PAGE_SIZE_KEY, String(n));
  } catch {
    /* ignore */
  }
}

/** HTML-escape (built without literal entities so uploads cannot corrupt it). */
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&" + "amp;";
      case "<":
        return "&" + "lt;";
      case ">":
        return "&" + "gt;";
      case '"':
        return "&" + "quot;";
      case "'":
        return "&" + "#39;";
      default:
        return ch;
    }
  });
}

/** Status pill — same outline + non-wrapping style as Targets Type column. */
function statusBadge(status, occurrences, title) {
  const s = String(status || "").toLowerCase();
  let tone = "badge-ghost";
  if (s === "sent") tone = "badge-success";
  else if (s === "failed") tone = "badge-error";
  else if (s === "suppressed") tone = "badge-ghost";
  const label = status ? t(String(status)) : "\u2014";
  const occ =
    s === "suppressed" && Number(occurrences) > 1
      ? " \u00d7" + String(occurrences)
      : "";
  const tip = title ? ' title="' + esc(title) + '"' : "";
  return (
    '<span class="badge badge-outline badge-sm ' +
    tone +
    ' h-auto whitespace-nowrap"' +
    tip +
    ">" +
    esc(label) +
    esc(occ) +
    "</span>"
  );
}

function fmtWhen(iso) {
  if (!iso) return "\u2014";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return esc(iso);
    return esc(d.toLocaleString());
  } catch {
    return esc(iso);
  }
}

function sortIndicator(active, order) {
  if (!active) return "";
  return order === "asc" ? " \u25b2" : " \u25bc";
}

/**
 * Operator-facing guidance for a notification event.
 * Returns { summary, action } plain English (passed through t()).
 */
function eventGuidance(row) {
  const status = String(row?.status || "").toLowerCase();
  const type = String(row?.event_type || "").toLowerCase();
  const reason = String(row?.suppress_reason || "").toLowerCase();
  const gate = reason.startsWith("gate:") ? reason.slice(5) : "";

  if (status === "sent") {
    return {
      summary: t("This notification was delivered to the configured channels."),
      action: t("No action needed. If the target recovers, a recovery message may follow (when recovery notify is enabled for this check type)."),
    };
  }
  if (status === "failed") {
    return {
      summary: t("Delivery was attempted but the channel reported an error."),
      action: t("Check the Error field below, then review Notifications → channels (URL, token, enabled). Fix the channel and wait for the next alert, or use a test send from the Notifications page."),
    };
  }
  if (status === "suppressed") {
    if (reason === "interval_wait") {
      return {
        summary: t("Still failing, but the alert ladder has not reached the next step yet (checkers.alert_intervals)."),
        action: t("Usually nothing to do — the next alert will fire when the interval elapses. To alert sooner, lower the ladder steps under Settings → Checkers. To alert less, raise them or max_alert_count."),
      };
    }
    if (reason === "reopen_hold") {
      return {
        summary: t("A new incident started soon after a previous alert; reopen hold is damping flapping (checkers.alert_reopen_interval)."),
        action: t("Wait for the reopen window, or increase probe stability (retries / min consecutive). Adjust reopen interval under Settings → Checkers if holds are too long or short."),
      };
    }
    if (reason === "below_threshold") {
      return {
        summary: t("Failures are counted but have not reached the minimum consecutive threshold yet."),
        action: t("No alert until enough consecutive failed probes. Change min consecutive failures under Settings → Checkers if you want earlier or later first alerts."),
      };
    }
    if (reason === "max_alert") {
      return {
        summary: t("This incident already used the maximum number of failure alerts (checkers.max_alert_count)."),
        action: t("No further failure alerts until the target recovers and a new incident starts. Raise max_alert_count if you need more reminders during long outages."),
      };
    }
    if (reason === "recovery_disabled") {
      return {
        summary: t("The target recovered, but recovery notifications are disabled for this check type."),
        action: t("Enable recovery notify for this check type under Settings → Checkers → Recovery notify if you want \"recovered\" messages."),
      };
    }
    if (reason === "not_announced") {
      return {
        summary: t("The target recovered after failures, but no failure alert had been sent for this incident, so recovery was not announced."),
        action: t("Normal when failures stayed below the ladder or were gated. No action unless you expected an alert — then check intervals, gates, and notify settings."),
      };
    }
    if (reason === "no_failures") {
      return {
        summary: t("A healthy probe ran with no open incident (no failures to recover from)."),
        action: t("Informational only; no action needed."),
      };
    }
    if (reason === "rate_limited" || gate === "rate_limited") {
      return {
        summary: t("Global notification rate limit held this message back."),
        action: t("Raise or disable checkers.notifications.rate_limit_per_minute if legitimate alerts are delayed during mass outages."),
      };
    }
    if (gate === "blocked" || reason === "gate:blocked") {
      return {
        summary: t("Notifications were blocked for this target at decision time (muted, global off, DND, or maintenance)."),
        action: t("Check: target Notify switch, group notify, global notifications enabled, DND/maintenance windows, and DND exempt. Turn notify back on or wait until DND/maintenance ends."),
      };
    }
    if (gate === "entity_notify" || reason.includes("entity_notify")) {
      return {
        summary: t("This target has notifications disabled (notify off)."),
        action: t("Open the target and enable Notify if you want alerts again."),
      };
    }
    if (gate === "global_dnd" || reason.includes("global_dnd")) {
      return {
        summary: t("Global Do Not Disturb is active and this target is not DND-exempt."),
        action: t("Wait for DND to end, mark the target/group DND exempt, or end the DND window in schedule settings."),
      };
    }
    if (gate === "maintenance" || reason.includes("maintenance")) {
      return {
        summary: t("Maintenance window is active; notifications are held."),
        action: t("Wait for maintenance to end, or adjust the maintenance schedule if it should not apply."),
      };
    }
    if (gate === "global_disabled" || reason.includes("global_disabled")) {
      return {
        summary: t("Global notifications are turned off."),
        action: t("Enable notifications under Settings if you want alerts system-wide."),
      };
    }
    if (reason.startsWith("gate:")) {
      return {
        summary: t("A notify gate blocked this message ({{reason}}).", {
          reason: row.suppress_reason || reason,
        }),
        action: t("Review target/group notify switches, DND, maintenance, and global notification settings."),
      };
    }
    return {
      summary: t("This notification was intentionally not sent ({{reason}}).", {
        reason: row.suppress_reason || t("unknown reason"),
      }),
      action: t("Open the fields below for context. Adjust alert ladder, gates, or notify settings depending on the reason."),
    };
  }
  if (type === "failure") {
    return {
      summary: t("Failure-related notification decision for this target."),
      action: t("Inspect status and reason fields for the concrete outcome."),
    };
  }
  if (type === "recovery") {
    return {
      summary: t("Recovery-related notification decision for this target."),
      action: t("Inspect status and reason fields; enable recovery notify if you expected a message."),
    };
  }
  return {
    summary: t("Notification event record."),
    action: t("Inspect the fields below for details."),
  };
}

function guidanceBox(row) {
  const g = eventGuidance(row);
  return (
    '<div class="rounded-lg border border-info/30 bg-info/10 p-3 text-body space-y-1">' +
    '<div class="font-medium text-info">' +
    esc(t("What this means")) +
    "</div>" +
    "<p>" +
    esc(g.summary) +
    "</p>" +
    '<div class="font-medium text-info pt-1">' +
    esc(t("What you can do")) +
    "</div>" +
    "<p>" +
    esc(g.action) +
    "</p>" +
    "</div>"
  );
}

export function createNotificationEventsApp(options = {}) {
  let endpoints = null;
  let page = 1;
  let pageSize = readPageSize();
  let total = 0;
  let items = [];
  let loading = false;
  let abort = null;
  let unsubLang = null;
  let inputTimer = null;
  let sortKey = "created_at";
  let sortOrder = "desc";
  let drawerEl = null;

  function el(id) {
    return document.getElementById(id);
  }

  function filters() {
    const status = el("ne-filter-status")?.value || "";
    const eventType = el("ne-filter-type")?.value || "";
    const entityRaw = (el("ne-filter-entity")?.value || "").trim();
    const target = (el("ne-filter-target")?.value || "").trim();
    const incident = (el("ne-filter-incident")?.value || "").trim();
    const reason = el("ne-filter-reason")?.value || "";
    const hours = Number(el("ne-filter-hours")?.value || "");
    const entity_id = entityRaw === "" ? undefined : Number(entityRaw);
    return {
      status: status || undefined,
      event_type: eventType || undefined,
      reason_class: reason || undefined,
      hours: Number.isInteger(hours) && hours > 0 ? hours : undefined,
      entity_id: Number.isFinite(entity_id) ? entity_id : undefined,
      target: target || undefined,
      incident_id: incident || undefined,
      sort: sortKey,
      order: sortOrder,
      limit: pageSize,
      offset: (page - 1) * pageSize,
    };
  }

  function renderHead() {
    const tbody = el("ne-tbody");
    const theadRow =
      el("ne-thead") || tbody?.closest("table")?.querySelector("thead tr");
    if (!theadRow) return;

    theadRow.innerHTML = SORTABLE.map((col) => {
      if (!col.key) {
        return (
          '<th class="text-caption text-muted whitespace-nowrap">' +
          esc(t(col.label)) +
          "</th>"
        );
      }
      const active = sortKey === col.key;
      const cls =
        "cursor-pointer select-none hover:text-base-content whitespace-nowrap" +
        (active ? " text-base-content" : " text-muted");
      return (
        '<th class="' +
        cls +
        '" data-sort="' +
        col.key +
        '" title="' +
        esc(t("Sort by {{col}}", { col: t(col.label) })) +
        '">' +
        esc(t(col.label)) +
        esc(sortIndicator(active, sortOrder)) +
        "</th>"
      );
    }).join("");

    theadRow.querySelectorAll("[data-sort]").forEach((th) => {
      th.addEventListener("click", () => {
        const key = th.getAttribute("data-sort");
        if (!key) return;
        if (sortKey === key) {
          sortOrder = sortOrder === "asc" ? "desc" : "asc";
        } else {
          sortKey = key;
          sortOrder =
            key === "created_at" || key === "sent_at" ? "desc" : "asc";
        }
        page = 1;
        void load();
      });
    });
  }

  function ensureDrawer() {
    if (drawerEl && document.body.contains(drawerEl)) return drawerEl;
    const wrap = document.createElement("div");
    wrap.id = "ne-drawer-root";
    wrap.innerHTML =
      '<div id="ne-drawer" class="modal">' +
      '<div class="modal-box max-w-2xl max-h-[80vh] flex flex-col p-4 gap-0">' +
      '<div class="flex items-start justify-between gap-2 shrink-0 pb-2 border-b border-base-content/10">' +
      '<h3 class="font-semibold text-title" id="ne-drawer-title">' +
      esc(t("Event detail")) +
      "</h3>" +
      '<button type="button" class="btn btn-ghost btn-sm btn-square" id="ne-drawer-close" aria-label="' + esc(t("Close")) + '">' + iconClose() + '</button>' +
      "</div>" +
      '<div id="ne-drawer-body" class="space-y-3 text-body overflow-y-auto flex-1 min-h-0 py-3"></div>' +
      '<div class="modal-action mt-0 pt-2 shrink-0 border-t border-base-content/10">' +
      '<button type="button" class="btn btn-sm" id="ne-drawer-close-2">' +
      esc(t("Close")) +
      "</button></div></div>" +
      '<form method="dialog" class="modal-backdrop"><button type="submit">close</button></form>' +
      "</div>";
    document.body.appendChild(wrap);
    drawerEl = wrap.querySelector("#ne-drawer");
    const close = () => {
      drawerEl?.classList.remove("modal-open");
      drawerEl?.removeAttribute("open");
    };
    wrap.querySelector("#ne-drawer-close")?.addEventListener("click", close);
    wrap.querySelector("#ne-drawer-close-2")?.addEventListener("click", close);
    wrap.querySelector(".modal-backdrop")?.addEventListener("click", close);
    return drawerEl;
  }

  function fieldRow(label, value, opts = {}) {
    const v = value == null || value === "" ? "\u2014" : String(value);
    const mono = opts.mono ? " font-mono text-caption" : "";
    const pre = opts.pre
      ? '<pre class="mt-1 p-2 rounded-lg bg-base-200/60 text-caption whitespace-pre-wrap break-words max-h-40 overflow-auto">' +
      esc(v) +
      "</pre>"
      : '<div class="mt-0.5' + mono + ' break-words">' + esc(v) + "</div>";
    return (
      '<div class="border-b border-base-content/10 pb-2">' +
      '<div class="text-caption text-muted">' +
      esc(t(label)) +
      "</div>" +
      pre +
      "</div>"
    );
  }

  async function openDetail(id) {
    if (!endpoints || id == null) return;
    const drawer = ensureDrawer();
    const body = document.getElementById("ne-drawer-body");
    const titleEl = document.getElementById("ne-drawer-title");
    if (titleEl) titleEl.textContent = t("Event detail");
    if (body) body.innerHTML = '<p class="text-muted">' + esc(t("Loading\u2026")) + "</p>";
    drawer.classList.add("modal-open");
    drawer.setAttribute("open", "");
    try {
      const row = await endpoints.getNotificationEvent(id);
      if (!body) return;
      const entity =
        row.entity_name ||
        (row.entity_id != null ? "#" + row.entity_id : "\u2014");
      const notif =
        row.resolved_notification_name ||
        row.notification_name ||
        "\u2014";
      const ch =
        row.channel_count != null ? String(row.channel_count) : "\u2014";
      let payloadStr = "";
      if (row.payload != null) {
        try {
          payloadStr = JSON.stringify(row.payload, null, 2);
        } catch {
          payloadStr = String(row.payload);
        }
      }
      body.innerHTML = [
        guidanceBox(row),
        fieldRow(
          "When",
          row.created_at ? new Date(row.created_at).toLocaleString() : null,
        ),
        fieldRow("Status", row.status),
        fieldRow("Type", row.event_type),
        fieldRow("Target", entity),
        fieldRow("Group", row.group_name),
        fieldRow("Check Type", row.check_type ? getCheckTypeLabel(row.check_type) : null),
        fieldRow("Incident", row.incident_id, { mono: true }),
        fieldRow("Suppress reason", row.suppress_reason),
        fieldRow("Occurrences", row.occurrences),
        fieldRow("Title", row.title),
        fieldRow("Body", row.body, { pre: true }),
        fieldRow("Notification", notif),
        fieldRow("Channels", ch),
        fieldRow(
          "Used common fallback",
          row.used_common_fallback == null
            ? null
            : String(row.used_common_fallback),
        ),
        fieldRow("Level", row.level),
        fieldRow("Error", row.error, { pre: !!row.error }),
        fieldRow("Attempts", row.attempt_count),
        fieldRow(
          "Sent at",
          row.sent_at ? new Date(row.sent_at).toLocaleString() : null,
        ),
        fieldRow(
          "Last seen",
          row.last_seen_at ? new Date(row.last_seen_at).toLocaleString() : null,
        ),
        payloadStr ? fieldRow("Payload", payloadStr, { pre: true }) : "",
      ].join("");
    } catch (e) {
      console.error("[notificationEvents] detail", e);
      if (body) {
        body.innerHTML =
          '<p class="text-error">' + esc(t("Failed to load event")) + "</p>";
      }
    }
  }

  function renderRows() {
    const body = el("ne-tbody");
    const empty = el("ne-empty");
    const count = el("ne-count");
    if (!body) return;

    if (count) {
      count.textContent = String(total);
    }

    if (!items.length) {
      body.innerHTML =
        '<tr><td colspan="8" class="text-center py-10 text-muted">' +
        esc(t("No notification events")) +
        "</td></tr>";
      if (empty) empty.classList.add("hidden");
      return;
    }
    if (empty) empty.classList.add("hidden");

    body.innerHTML = items
      .map((row) => {
        const title = row.title || row.suppress_reason || "\u2014";
        const entity =
          row.entity_name ||
          (row.entity_id != null ? "#" + row.entity_id : "\u2014");
        const incidentShort = row.incident_id
          ? String(row.incident_id).slice(0, 8)
          : "\u2014";
        const typeLabel = row.event_type ? t(String(row.event_type)) : "\u2014";
        const tip = eventGuidance(row).summary;
        return (
          "<tr class=\"hover\" data-ne-id=\"" +
          row.id +
          "\">" +
          '<td class="whitespace-nowrap text-caption">' +
          fmtWhen(row.created_at) +
          "</td>" +
          '<td class="whitespace-nowrap">' +
          statusBadge(row.status, row.occurrences, tip) +
          "</td>" +
          '<td class="text-caption whitespace-nowrap">' +
          esc(typeLabel) +
          "</td>" +
          '<td class="text-caption font-mono whitespace-nowrap">' +
          esc(row.entity_id == null ? "\u2014" : row.entity_id) +
          "</td>" +
          '<td class="max-w-[12rem] truncate" title="' +
          esc(entity) +
          '">' +
          esc(entity) +
          "</td>" +
          '<td class="max-w-[16rem] truncate">' +
          '<a href="#" class="link link-hover text-primary ne-detail-link" data-ne-id="' +
          row.id +
          '" title="' +
          esc(tip + " — " + t("Click for detail and suggested actions")) +
          '">' +
          esc(title) +
          "</a>" +
          "</td>" +
          '<td class="text-caption font-mono whitespace-nowrap" title="' +
          esc(row.incident_id || "") +
          '">' +
          esc(incidentShort) +
          "</td>" +
          '<td class="text-caption whitespace-nowrap">' +
          esc(row.check_type ? getCheckTypeLabel(row.check_type) : "\u2014") +
          "</td>" +
          "</tr>"
        );
      })
      .join("");

    body.querySelectorAll("a.ne-detail-link").forEach((a) => {
      a.addEventListener("click", (ev) => {
        ev.preventDefault();
        const id = Number(a.getAttribute("data-ne-id"));
        if (Number.isFinite(id)) void openDetail(id);
      });
    });
  }

  function setPage(nextPage) {
    page = Math.max(1, Number(nextPage) || 1);
    void load();
  }

  function setPageSize(value) {
    const next = Number(value);
    pageSize = PAGE_SIZES.includes(next) ? next : DEFAULT_PAGE_SIZE;
    page = 1;
    writePageSize(pageSize);
    void load();
  }

  function renderPager() {
    const host = el("ne-pager");
    if (!host) return;
    const totalPages = Math.max(1, Math.ceil((total || 0) / pageSize));
    if (page > totalPages) page = totalPages;
    const from = total ? (page - 1) * pageSize + 1 : 0;
    const to = total ? Math.min(page * pageSize, total) : 0;
    const buttons = [
      {
        label: iconPrevious(),
        page: page - 1,
        disabled: page <= 1 || loading,
        title: t("Previous page"),
      },
      {
        label: iconNext(),
        page: page + 1,
        disabled: page >= totalPages || loading,
        title: t("Next page"),
      },
    ];
    host.innerHTML =
      '<div class="flex flex-wrap items-center justify-between gap-2 text-caption">' +
      '<div class="text-muted">' +
      esc(t("{{from}}\u2013{{to}} of {{total}}", { from, to, total })) +
      "</div>" +
      '<div class="flex items-center gap-2">' +
      '<label class="flex items-center gap-1 text-muted whitespace-nowrap shrink-0">' +
      "<span>" +
      esc(t("Rows")) +
      "</span>" +
      '<select class="select select-bordered select-sm pager-size" aria-label="' +
      esc(t("Rows per page")) +
      '">' +
      PAGE_SIZES.map(
        (n) =>
          '<option value="' +
          n +
          '"' +
          (n === pageSize ? " selected" : "") +
          ">" +
          n +
          "</option>",
      ).join("") +
      "</select></label>" +
      '<span class="min-w-[4rem] text-center">' +
      esc(
        t("Page {{current}} / {{total}}", {
          current: page,
          total: totalPages,
        }),
      ) +
      "</span>" +
      buttons
        .map(
          (b) =>
            '<button type="button" class="btn btn-ghost btn-sm pager-page" data-page="' +
            b.page +
            '" title="' +
            esc(b.title) +
            '"' +
            (b.disabled ? " disabled" : "") +
            ">" +
            b.label +
            "</button>",
        )
        .join("") +
      "</div></div>";
    host.querySelector(".pager-size")?.addEventListener("change", (e) =>
      setPageSize(e.target.value),
    );
    host.querySelectorAll(".pager-page").forEach((btn) => {
      btn.addEventListener("click", () => setPage(btn.dataset.page));
    });
  }

  async function load() {
    if (!endpoints) return;
    if (abort) abort.abort();
    abort = new AbortController();
    loading = true;
    renderHead();
    renderPager();
    const refresh = el("ne-refresh");
    if (refresh) refresh.classList.add("loading");
    try {
      const res = await endpoints.listNotificationEvents(
        filters(),
        abort.signal,
      );
      items = Array.isArray(res?.items) ? res.items : [];
      total = Number(res?.total) || 0;
      if (res?.sort) sortKey = res.sort;
      if (res?.order) sortOrder = res.order;
      const totalPages = Math.max(1, Math.ceil(total / pageSize) || 1);
      if (page > totalPages) page = totalPages;
      renderHead();
      renderRows();
    } catch (e) {
      if (e?.name === "AbortError") return;
      console.error("[notificationEvents]", e);
      items = [];
      total = 0;
      renderRows();
    } finally {
      loading = false;
      if (refresh) refresh.classList.remove("loading");
      renderPager();
    }
  }

  function resetAndLoad() {
    page = 1;
    void load();
  }

  function scheduleInputLoad() {
    if (inputTimer) clearTimeout(inputTimer);
    inputTimer = setTimeout(() => {
      inputTimer = null;
      resetAndLoad();
    }, INPUT_DEBOUNCE_MS);
  }

  function bind() {
    el("ne-refresh")?.addEventListener("click", () => {
      void load();
    });

    for (const id of ["ne-filter-status", "ne-filter-type", "ne-filter-hours"]) {
      el(id)?.addEventListener("change", () => resetAndLoad());
    }

    el("ne-filter-reason")?.addEventListener("change", () => {
      syncStatusForReason();
      resetAndLoad();
    });

    for (const id of ["ne-filter-entity", "ne-filter-target", "ne-filter-incident"]) {
      const node = el(id);
      if (!node) continue;
      node.addEventListener("input", () => scheduleInputLoad());
      node.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          if (inputTimer) clearTimeout(inputTimer);
          inputTimer = null;
          resetAndLoad();
        }
      });
    }

    const purgeDaysInput = el("ne-purge-days");
    if (purgeDaysInput) {
      purgeDaysInput.value = String(store.getAdminNotificationEventsPurgeDays());
      purgeDaysInput.addEventListener("change", () => {
        const raw = purgeDaysInput.value.trim();
        const days = Number(raw);
        if (raw !== "" && Number.isInteger(days) && days >= 0) {
          store.setAdminNotificationEventsPurgeDays(days);
        } else {
          purgeDaysInput.value = String(store.getAdminNotificationEventsPurgeDays());
        }
      });
    }

    el("ne-purge")?.addEventListener("click", async () => {
      const rawDays = el("ne-purge-days")?.value.trim() ?? "";
      const days = Number(rawDays);
      if (rawDays === "" || !Number.isInteger(days) || days < 0) return;
      store.setAdminNotificationEventsPurgeDays(days);
      const ok = window.confirm(
        days === 0
          ? t("Delete all notification events?")
          : t("Delete notification events older than {{days}} days?", { days }),
      );
      if (!ok || !endpoints) return;
      try {
        const res = await endpoints.deleteNotificationEvents({
          older_than_days: days,
        });
        window.alert(t("Deleted {{n}} events", { n: res?.deleted ?? 0 }));
        page = 1;
        await load();
      } catch (e) {
        console.error(e);
        window.alert(t("Delete failed"));
      }
    });

    if (!unsubLang) {
      unsubLang = onLanguageChange(() => {
        renderHead();
        renderRows();
        renderPager();
      });
    }
  }

  async function start(config = {}) {
    const apiBase = (
      options.apiBase ||
      config.apiBase ||
      config.api_base_url ||
      ""
    ).replace(/\/$/, "");
    const client = createApiClient({
      baseUrl: apiBase,
      getToken: options.getToken,
    });
    endpoints = createEndpoints(client);
    bind();
    renderHead();

    applyDeepLink(Object.fromEntries(new URLSearchParams(window.location.search)));
  }

  /** A reason class only exists on suppressed rows, so choosing one narrows Status to suppressed. */
  function syncStatusForReason() {
    const status = el("ne-filter-status");
    if (el("ne-filter-reason")?.value && status && status.value !== "suppressed") {
      status.value = "suppressed";
    }
  }

  /** Select `value` in a filter dropdown when it is one of its options (or `label` adds it). */
  function selectFilterValue(id, value, label) {
    const node = el(id);
    if (!node || !value) return;
    if (!Array.from(node.options).some((o) => o.value === value) && label) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      option.dataset.extra = "1";
      node.add(option);
    }
    if (Array.from(node.options).some((o) => o.value === value)) node.value = value;
  }

  /** Fill the filters from deep-link parameters (also used when the view is re-entered). */
  function applyDeepLink(params = {}) {
    if (params.entity_id && el("ne-filter-entity")) el("ne-filter-entity").value = params.entity_id;
    if (params.incident_id && el("ne-filter-incident")) el("ne-filter-incident").value = params.incident_id;
    selectFilterValue("ne-filter-status", params.status);
    selectFilterValue("ne-filter-type", params.event_type);
    selectFilterValue("ne-filter-reason", params.reason_class);
    const hours = Number(params.hours);
    if (Number.isInteger(hours) && hours > 0) {
      // A dashboard timespan that is not a preset (for example 12 h) is added as its own option.
      selectFilterValue("ne-filter-hours", String(hours), t("Last {{n}} hours", { n: hours }));
    }
    syncStatusForReason();
  }

  return {
    start,
    applyDeepLink,
    reload: () => load(),
  };
}
