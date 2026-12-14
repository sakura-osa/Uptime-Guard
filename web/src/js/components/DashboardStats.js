/**
 *
 * DashboardStats.js
 * daisyUI stats strip — primary dashboard KPIs.
 */

import { escapeHTML } from "../utils/html.js";
import { t, getLanguage } from "../i18n.js";
import { ATTENTION_STATUSES, STATUS_LABEL } from "../config/constants.js";
import { notificationHistoryHref } from "../utils/notificationHistoryLink.js";

import {
  iconBell,
  iconBellOff,
  iconShield,
  iconAlert,
  iconHeart,
  iconCalendar,
  iconMoon,
  iconSend,
} from "../utils/icons.js"

function healthValueClass(pct) {
  if (pct >= 95) return "text-success";
  if (pct >= 80) return "text-warning";
  return "text-error";
}

/** Targets value color by checking state */
function targetsValueClass(s) {
  if (s.inMaintenance) return "text-info";
  if (s.total > 0 && s.paused === s.total) return "text-info";
  if (s.paused > 0) return "text-warning";
  return "text-success";
}

/** Notify value color */
function notifyValueClass(s) {
  if (s.inDnd) return "text-warning";
  if (s.total > 0 && s.notifyMuted === s.total) return "text-info";
  if (s.notifyMuted > 0) return "text-warning";
  return "text-success";
}



/**
 * Short headline for targets (no "Partial checking").
 * Color carries the state; value stays compact.
 */
function targetsDisplay(s) {
  if (s.inMaintenance) return { value: t("Maint"), title: t("Global maintenance") };
  if (s.total > 0 && s.paused === s.total) return { value: String(s.total), title: t("All checks paused") };
  return { value: String(s.total), title: t("Targets") };
}

function notifyDisplay(s) {
  if (s.inDnd) return { value: t("DND"), title: t("Global do-not-disturb") };
  if (s.total > 0 && s.notifyMuted === s.total) return { value: String(s.total), title: t("All muted") };
  return { value: String(s.total), title: t("Notify") };
}

/**
 * Tooltip for the Attention control. The status names come from
 * ATTENTION_STATUSES / STATUS_LABEL so the text cannot drift from the filter.
 */
function attentionTitle() {
  const names = ATTENTION_STATUSES.map((st) => t(STATUS_LABEL[st]));
  let list = names.join(", ");
  try {
    list = new Intl.ListFormat(getLanguage(), { type: "disjunction" }).format(names);
  } catch (_) {
    /* keep the comma-joined fallback */
  }
  return t("Show Attention only ({{statuses}})", { statuses: list });
}

/**
 * Info-only scheduler icon shown under a card's main icon; the tooltip lists the schedule.
 * `data-dash-ignore` keeps a click on it from triggering the card's own filter. It is a bare 16 px icon
 * (the hit area grows with negative margin) so the icon column stays within the title and value rows and
 * never reaches the sub-line below them.
 */
function schedulerBadge({ icon, tip, on, onTone, tipTone, label }) {
  return `
            <div class="tooltip tooltip-bottom ug-tip-end ${tipTone}${tip ? " has-tooltip-content" : ""}" data-dash-ignore>
              <div class="tooltip-content tooltip-rich">
                <div class="whitespace-pre-line text-left text-caption">${escapeHTML(tip)}</div>
              </div>
              <span class="flex -m-1 p-1 ${on ? onTone : "text-faint"}"
                    aria-label="${escapeHTML(label)}">
                ${icon}
              </span>
            </div>`;
}

function dndDisplay(s) {
  const dndOn = !!s.dndSchedulerEnabled;
  const dndText = s.dndSchedulesText;

  return `${t("DND scheduler")}: ${dndOn ? t("ON") : t("OFF")} ${dndText || t("None")}`;
}

function targetSum(s) {
  if (s.inMaintenance && s.maintenanceSchedulerEnabled) {
    return {
      paused: s.total,
      // total: s.total,
      running: 0,
    };
  }

  return {
    paused: s.paused,
    total: s.total,
    running: s.running,
  };
}

/**
 * @param {object} s
 * @param {{ activeStatus?: string }} [opts]
 */
export function renderDashboardStats(s, opts = {}) {
  const active = opts.activeStatus || "all";

  const healthCls = healthValueClass(s.healthPercent);
  const tCls = targetsValueClass(s);
  const nCls = notifyValueClass(s);
  const tDisp = targetsDisplay(s);
  const nDisp = notifyDisplay(s);

  // Card highlight: theme tokens so titles stay readable on light + dark
  const selectedBottom = (key) =>
    active === key
      ? "border-b-2 border-primary bg-base-200 text-base-content"
      : "hover:bg-base-200/50 cursor-pointer";

  // Third-line controls: no daisyUI `link` (underlines). Active = chip on base-content,
  // not primary wash (primary/15 washes out semantic text on light themes).
  const ctrlCls = (key, color) =>
    `rounded px-1 -mx-1 transition-colors no-underline hover:no-underline ${active === key
      ? `font-semibold bg-base-content/10 ring-1 ring-inset ring-base-content/20 ${color}`
      : `font-medium hover:bg-base-content/5 cursor-pointer ${color}`
    }`;
  const ctrlPressed = (key) => `aria-pressed="${active === key}"`;

  const maintOn = !!s.maintenanceSchedulerEnabled;
  const dndOn = !!s.dndSchedulerEnabled;

  const maintTip = `${t("Maintenance scheduler")}: ${maintOn ? t("ON") : t("OFF")}\n${s.maintenanceSchedulesText || t("None")}`;

  const dndTip = dndDisplay(s);

  const cell = [
    "min-w-0",
    "p-3",
    "overflow-hidden",
    "border-base-content/10",
    "border-b",
  ].join(" ");

  // Cards that host a scheduler tooltip: let it overflow (content stays clipped inside).
  const cellOpen = cell.replace("overflow-hidden", "overflow-visible relative");

  const al = s.alerts || { ready: false, sent: 0, failed: 0, blocked: 0, hours: null, truncated: false };
  const alHours = al.hours;
  const alHref = (filters) => escapeHTML(notificationHistoryHref({ ...filters, hours: alHours }));
  const alTone = !al.ready ? "text-muted" : al.failed > 0 ? "text-warning" : al.sent > 0 ? "text-success" : "";
  const alTitle = (alHours ? t("Alerts · {{hours}}h", { hours: alHours }) : t("Alerts")) + (al.truncated ? "*" : "");
  const alLink = (color) =>
    `rounded px-1 -mx-1 transition-colors no-underline hover:no-underline font-medium hover:bg-base-content/5 cursor-pointer ${color}`;
  const alCardTip = al.ready
    ? [
      t("Notifications in the last {{hours}} h: sent, failed, blocked", { hours: alHours }),
      ...(al.truncated ? [t("Event retention is shorter than this window; counts may be incomplete.")] : []),
    ].join("\n")
    : t("Notification counts unavailable");

  const targetsFiltered =
    active === "paused" || active === "running" || active === "issues";
  const attentionN = s.attentionEntities ?? 0;

  return `
  <div class="@container w-full">

    <div class="
      grid
      w-full
      grid-cols-1
      @[480px]:grid-cols-2
      @[720px]:grid-cols-3
      @[1200px]:grid-cols-6
      gap-0
      shadow
      bg-base-100/50
      border border-base-content/10
    ">

      <!-- Targets: card / big number → all targets; third line = Running · Paused · Attention -->
      <div class="${cellOpen} ${targetsFiltered
      ? "border-b-2 border-primary bg-base-200 text-base-content"
      : "hover:bg-base-200/50 cursor-pointer"
    } transition-colors"
           data-dash-filter-status="all"
           title="${escapeHTML(t("Show all targets"))}">

        <div class="flex items-center justify-between gap-3 min-w-0">

          <div class="min-w-0 flex-1 -mx-3 px-3 -my-1 py-1 overflow-hidden">
            <div class="stat-title text-caption text-faint">${t("Targets")}</div>

            <button type="button"
                    class="stat-value text-metric tabular-nums ${tCls} truncate block text-left w-full"
                    data-dash-filter-status="all"
                    title="${escapeHTML(t("Show all targets"))}">
              ${escapeHTML(tDisp.value)}
            </button>

            <div class="stat-desc whitespace-nowrap">
              <button type="button"
                      class="${ctrlCls("running", "text-success")}" ${ctrlPressed("running")}
                      data-dash-filter-status="running"
                      title="${escapeHTML(t("Show running only"))}">
                ${t("{{count}} Running", { count: targetSum(s).running })}
              </button>

              <span class="text-faint"> · </span>

              <button type="button"
                      class="${ctrlCls("paused", targetSum(s).paused ? "text-info" : "text-muted")}" ${ctrlPressed("paused")}
                      data-dash-filter-status="paused"
                      title="${escapeHTML(t("Show paused only"))}">
                ${t("{{count}} Paused", { count: targetSum(s).paused })}
              </button>

              <span class="text-faint"> · </span>

              <button type="button"
                      class="${ctrlCls("issues", attentionN ? "text-error" : "text-muted")}" ${ctrlPressed("issues")}
                      data-dash-filter-status="issues"
                      title="${escapeHTML(attentionTitle())}">
                ${t("{{count}} Attention", { count: attentionN })}
              </button>
            </div>
          </div>

          <div class="absolute top-3 right-3 flex flex-col items-center gap-0.5">
            <div class="flex items-center justify-center ${tCls} opacity-90">
              ${iconShield()}
            </div>
            ${schedulerBadge({
      icon: iconCalendar("h-6 w-6"),
      tip: maintTip,
      on: maintOn,
      onTone: "text-info",
      tipTone: "tooltip-info",
      label: t("Maintenance scheduler"),
    })}
          </div>

        </div>
      </div>


      <!-- Notify -->
      <div class="${cellOpen} ${active === "muted" || active === "notify_on" || active === "dnd_exempt"
      ? "border-b-2 border-primary bg-base-200 text-base-content"
      : ""
    } transition-colors"
           title="${escapeHTML(nDisp.title)}">

        <div class="flex items-center justify-between gap-3 min-w-0">

          <div class="min-w-0 flex-1 -mx-3 px-3 -my-1 py-1 overflow-hidden">
            <div class="stat-title text-caption text-faint">${t("Notify")}</div>

            <div class="stat-value text-metric tabular-nums ${nCls} truncate">
              ${escapeHTML(nDisp.value)}
            </div>

            <div class="stat-desc whitespace-nowrap">
              <button type="button"
                      class="${ctrlCls("notify_on", "text-success")}" ${ctrlPressed("notify_on")}
                      data-dash-filter-status="notify_on"
                      title="${escapeHTML(t("Show notify-on only (not display-muted)"))}">
                ${t("{{count}} On", { count: s.notifyOn })}
              </button>

              <span class="text-faint"> · </span>

              <button type="button"
                      class="${ctrlCls("muted", s.notifyMuted ? "text-info" : "text-muted")}" ${ctrlPressed("muted")}
                      data-dash-filter-status="muted"
                      title="${escapeHTML(t("Show muted only (DND: total − unmute overrides)"))}">
                ${t("{{count}} Muted", { count: s.notifyMuted })}
              </button>

              <span class="text-faint"> · </span>

              <button type="button"
                      class="${ctrlCls("dnd_exempt", s.dndExemptTargets ? "text-info" : "text-muted")}" ${ctrlPressed("dnd_exempt")}
                      data-dash-filter-status="dnd_exempt"
                      title="${escapeHTML(t("Show DND-exempt targets only"))}">
                ${t("{{count}} DND Exempt", { count: s.dndExemptTargets ?? 0 })}
              </button>
            </div>
          </div>

          <div class="absolute top-3 right-3 flex flex-col items-center gap-0.5">
            <div class="flex items-center justify-center ${nCls} opacity-90">
              ${s.inDnd ||
      (s.total > 0 && s.notifyMuted === s.total)
      ? iconBellOff()
      : iconBell()
    }
            </div>
            ${schedulerBadge({
      icon: iconMoon("h-6 w-6"),
      tip: dndTip,
      on: dndOn,
      onTone: "text-warning",
      tipTone: "tooltip-warning",
      label: t("DND scheduler"),
    })}
          </div>

        </div>
      </div>


      <!-- Alerts: notification events in the timespan; the numbers open the history page -->
      <div class="${cell} hover:bg-base-200/50 transition-colors"
           title="${escapeHTML(alCardTip)}">

        <div class="flex items-center justify-between gap-3 min-w-0">

          <div class="min-w-0 flex-1">
            <div class="stat-title text-caption text-faint">${escapeHTML(alTitle)}</div>

            <div class="stat-value text-metric tabular-nums ${alTone} truncate">
              ${al.ready
      ? `<a href="${alHref({ status: "sent" })}"
                   class="no-underline hover:no-underline"
                   title="${escapeHTML(t("Sent in the last {{hours}} h: open history", { hours: alHours }))}">${al.sent}</a>`
      : "—"}
            </div>

            <div class="stat-desc whitespace-nowrap">
              ${al.ready
      ? `<a href="${alHref({ status: "failed" })}"
                   class="${alLink(al.failed ? "text-error" : "text-muted")}"
                   title="${escapeHTML(t("Failed deliveries in the last {{hours}} h: open history", { hours: alHours }))}">${t("{{count}} Failed", { count: al.failed })}</a>
              <span class="text-faint"> · </span>
              <a href="${alHref({ status: "suppressed", reason_class: "blocked" })}"
                   class="${alLink(al.blocked ? "text-info" : "text-muted")}"
                   title="${escapeHTML(t("Blocked by DND, mute, pause or rate limit in the last {{hours}} h: open history", { hours: alHours }))}">${t("{{count}} Blocked", { count: al.blocked })}</a>`
      : t("unavailable")}
            </div>
          </div>

          <div class="shrink-0 flex items-center justify-center ${alTone || "text-faint"} opacity-90">
            ${iconSend()}
          </div>

        </div>
      </div>


      <!-- Change detect -->
      <div class="${cell} ${active === "change_detected" || active === "change_detection_target"
      ? "border-b-2 border-primary bg-base-200 text-base-content"
      : "hover:bg-base-200/50 cursor-pointer"
    } transition-colors"
           data-dash-filter-status="change_detected"
           title="${escapeHTML(t("Targets with change-detected blocks"))}">

        <div class="flex items-center justify-between gap-3 min-w-0">

          <div class="min-w-0 flex-1">
            <div class="stat-title text-caption text-faint">${t("Change Detect")}</div>

            <div class="stat-value text-metric tabular-nums ${s.cdEntities ? "text-secondary" : ""
    } truncate">
              ${s.cdEntities ?? s.cdEvents}
            </div>

            <div class="stat-desc whitespace-nowrap">
              <button type="button"
                      class="${ctrlCls("change_detection_target", s.changeDetectionTargets ? "text-info" : "text-muted")}" ${ctrlPressed("change_detection_target")}
                      data-dash-filter-status="change_detection_target"
                      title="${escapeHTML(t("Show Change Detection targets only"))}">
                ${t("{{count}} Targets", { count: s.changeDetectionTargets ?? 0 })}
              </button>
              <span class="text-faint"> · </span>
              <span>${t("{{count}} Checks", { count: s.cdEvents ?? 0 })}</span>
            </div>
          </div>

          <div class="shrink-0 flex items-center justify-center text-secondary">
            ${iconBell()}
          </div>

        </div>
      </div>


      <!-- Abnormal -->
      <div class="${cell} ${selectedBottom(
      "abnormal"
    )} transition-colors"
           data-dash-filter-status="abnormal"
           title="${escapeHTML(t("Targets with abnormal blocks"))}">

        <div class="flex items-center justify-between gap-3 min-w-0">

          <div class="min-w-0 flex-1">
            <div class="stat-title text-caption text-faint">${t("Abnormal")}</div>

            <div class="stat-value text-metric tabular-nums ${s.abnormalEntities ? "text-error" : ""
    } truncate">
              ${s.abnormalEntities ?? 0}
            </div>

            <div class="stat-desc whitespace-nowrap"
                 title="${escapeHTML(t("Targets with ≥1 abnormal block in window (matches filter). {{count}} weighted checks.", { count: s.abnormalEvents || 0 }))}">
              ${s.abnormalEvents ? t("{{count}} Checks", { count: s.abnormalEvents }) : t("targets")}
            </div>
          </div>

          <div class="shrink-0 flex items-center justify-center text-error">
            ${iconAlert()}
          </div>

        </div>
      </div>


      <!-- Health -->
      <div class="${cell}">

        <div class="flex items-center justify-between gap-3 min-w-0">

          <div class="min-w-0 flex-1">
            <div class="stat-title text-caption text-faint">${t("Health")}</div>

            <div class="stat-value text-metric tabular-nums ${healthCls} truncate">
              ${s.healthPercent}%
            </div>

            <div class="stat-desc whitespace-nowrap"
                 title="${escapeHTML(t("Availability over timespan (all targets, unfiltered)"))}">
              ${t("All Targets")}
            </div>
          </div>

          <div class="shrink-0 flex items-center justify-center ${healthCls} opacity-90">
            ${iconHeart()}
          </div>

        </div>
      </div>

    </div>
  </div>
  `.trim();
}

export function updateDashboardStatsEl(el, stats, opts = {}) {
  if (!el) return;
  el.innerHTML = renderDashboardStats(stats, opts);
}
