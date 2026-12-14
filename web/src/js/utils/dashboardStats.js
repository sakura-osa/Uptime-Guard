/**
 * dashboardStats.js
 * Dashboard KPI aggregation from full lastGrouped + server intervals config.
 * Not affected by list filter chips.
 */

import { TYPE_CRON_WINDOW, canonicalRuleType } from "./scheduleRuleTypes.js";
import {
  STATUS,
  ABNORMAL_STATUSES,
} from "../config/constants.js";

import { countNotifyDisplay } from "./displayControls.js";
import { normalizeStatus } from "./blocks.js";

import { t } from "../i18n.js";
function blockWeight(block) {
  const n = Number(block?.count);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

function blockCount(block) {
  return blockWeight(block);
}

/**
 * Business definition of an abnormal status.
 *
 * IMPORTANT:
 * This is independent from backend merge priority.
 *
 * CHANGE_DETECTED is NOT abnormal.
 * Only statuses explicitly listed in ABNORMAL_STATUSES are abnormal.
 */
function isAbnormalStatus(status) {
  return ABNORMAL_STATUSES.has(
    normalizeStatus(status),
  );
}

/**
 * Weighted abnormal checks.
 *
 * The block itself must be an abnormal status first.
 * abnormal_count is only the weight; it does not define
 * whether the block is abnormal.
 */
function abnormalWeight(block) {
  if (!isAbnormalStatus(block?.status)) {
    return 0;
  }

  const n = Number(block?.abnormal_count);

  if (Number.isFinite(n) && n > 0) {
    return n;
  }

  return blockWeight(block);
}

/**
 * Weighted CHANGE_DETECTED checks.
 */
function cdWeight(block) {
  const n = Number(block?.cd_count);

  if (Number.isFinite(n) && n >= 0) {
    return n;
  }

  return normalizeStatus(block?.status) === STATUS.CHANGE_DETECTED
    ? blockWeight(block)
    : 0;
}

function isCheckOn(item) {
  if (
    item?.check_enabled === undefined ||
    item?.check_enabled === null
  ) {
    return true;
  }

  return !!item.check_enabled;
}

function isNotifyOn(item) {
  if (
    item?.notify_enabled === undefined ||
    item?.notify_enabled === null
  ) {
    return true;
  }

  return !!item.notify_enabled;
}

function formatRuleLabel(rule) {
  if (!rule || typeof rule !== "object") return String(rule || "");
  if (canonicalRuleType(rule.type) === TYPE_CRON_WINDOW) {
    return `cron ${rule.expression || "?"} (${rule.duration_minutes || 0}m)`;
  }
  return rule.schedule || String(rule);
}

function formatSchedules(schedules = [], rules = null) {
  // Prefer rules when present (authoritative).
  if (Array.isArray(rules) && rules.length) {
    return rules.map(formatRuleLabel).join("\n");
  }
  if (!Array.isArray(schedules) || !schedules.length) {
    return "None";
  }
  return schedules.map(String).join("\n");
}

const count = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

/**
 * Alerts card model from GET /notification-events/summary.
 * `ready` is false until a summary has loaded (the card then shows "—", not 0).
 *
 * @param {object|null} summary
 */
export function buildAlertsStats(summary) {
  if (!summary || typeof summary !== "object") {
    return { ready: false, sent: 0, failed: 0, blocked: 0, hours: null, truncated: false };
  }
  return {
    ready: true,
    sent: count(summary.sent),
    failed: count(summary.failed),
    blocked: count(summary.blocked),
    hours: count(summary.hours) || null,
    truncated: summary.truncated === true,
  };
}

/**
 * @param {Array<{ group: object, items: Array<{ item, d }> }>} grouped
 * @param {object} [meta] - server config / intervals payload
 * @param {object|null} [notifySummary] - notification-event counts for the timespan
 */
export function computeDashboardStats(grouped, meta = {}, notifySummary = null) {
  const list = Array.isArray(grouped) ? grouped : [];

  let total = 0;

  let running = 0;
  let paused = 0;

  let notifyOn = 0;
  let notifyMuted = 0;
  let dndExemptTargets = 0;

  let cdEvents = 0;
  let cdEntities = 0;
  let changeDetectionTargets = 0;

  let abnormalEvents = 0;
  let abnormalEntities = 0;
  let attentionEntities = 0;

  let healthOk = 0;
  let healthBad = 0;

  for (const entry of list) {
    for (const row of entry.items || []) {
      const item = row?.item ?? row;
      const d = row?.d || {};

      /*
       * IMPORTANT:
       * d.blocks is the data returned for the current dashboard
       * timespan. Abnormal KPI is calculated only from these blocks.
       */
      const blocks = Array.isArray(d.blocks)
        ? d.blocks
        : [];

      total += 1;

      // ------------------------------------------------------------
      // Change Detection target count
      //
      // This is configuration-level data: count every target whose
      // check_type is CHANGE_DETECTION, independent of the current
      // dashboard timespan and whether a change event occurred.
      // ------------------------------------------------------------

      const checkType = String(
        d?.check_type || item?.check_type || "",
      ).toUpperCase();

      if (checkType === "CHANGE_DETECTION") {
        changeDetectionTargets += 1;
      }

      // ------------------------------------------------------------
      // Check state
      // ------------------------------------------------------------

      if (isCheckOn(item)) {
        running += 1;
      } else {
        paused += 1;
      }

      // ------------------------------------------------------------
      // Notification state
      // ------------------------------------------------------------

      if (isNotifyOn(item)) {
        notifyOn += 1;
      } else {
        notifyMuted += 1;
      }

      // DND exemption is an explicit target-level flag.
      if (item?.dnd_exempt === true) {
        dndExemptTargets += 1;
      }

      // ------------------------------------------------------------
      // Entity status aggregation
      // ------------------------------------------------------------

      let entityHasAbnormal = false;
      let entityHasCd = false;

      let entityAbnormalChecks = 0;
      let entityCdChecks = 0;

      for (const block of blocks) {
        const st = normalizeStatus(block?.status);
        const c = blockCount(block);

        /*
         * ----------------------------------------------------------
         * CHANGE DETECTION
         * ----------------------------------------------------------
         */

        const cdW = cdWeight(block);

        if (cdW > 0) {
          entityHasCd = true;
          entityCdChecks += cdW;
        }

        /*
         * ----------------------------------------------------------
         * ABNORMAL
         *
         * Entity membership is determined ONLY by status.
         *
         * abnormal_count does NOT determine whether the entity
         * is abnormal.
         *
         * Therefore:
         *
         *   CHANGE_DETECTED + abnormal_count > 0
         *       => NOT abnormal
         *
         *   ABNORMAL
         *       => abnormal
         *
         * This is intentionally independent of merge priority.
         * ----------------------------------------------------------
         */

        if (isAbnormalStatus(st)) {
          entityHasAbnormal = true;
        }

        /*
         * abnormal_count is only used as the weighted event count.
         */
        const abW = abnormalWeight(block);

        if (abW > 0) {
          entityAbnormalChecks += abW;
        }

        // ----------------------------------------------------------
        // Soft states
        //
        // These states do not participate in Health denominator.
        // ----------------------------------------------------------

        if (
          st === STATUS.MAINTENANCE ||
          st === STATUS.PAUSED ||
          st === STATUS.DND
        ) {
          continue;
        }

        // ----------------------------------------------------------
        // Health calculation
        // ----------------------------------------------------------

        const nCount = Number(block?.normal_count);

        const hasParts =
          Number.isFinite(Number(block?.abnormal_count)) ||
          Number.isFinite(Number(block?.cd_count)) ||
          Number.isFinite(nCount);

        if (hasParts) {
          const normalWeight =
            Number.isFinite(nCount) && nCount > 0
              ? nCount
              : 0;

          /*
           * CHANGE_DETECTED is healthy for Health.
           */
          healthOk += normalWeight + cdW;

          /*
           * Only explicitly abnormal statuses are unhealthy.
           */
          healthBad += abW;

          /*
           * Remaining unclassified count.
           */
          const classified =
            normalWeight +
            cdW +
            abW;

          if (c > classified) {
            const rest = c - classified;

            if (
              st === STATUS.NORMAL ||
              st === STATUS.MUTED ||
              st === STATUS.CHANGE_DETECTED
            ) {
              healthOk += rest;
            } else if (
              st === STATUS.UNKNOWN
            ) {
              /*
               * UNKNOWN is excluded from Health denominator.
               */
            } else {
              healthBad += rest;
            }
          }
        } else if (
          st === STATUS.NORMAL ||
          st === STATUS.MUTED ||
          st === STATUS.CHANGE_DETECTED
        ) {
          healthOk += c;
        } else if (
          st === STATUS.UNKNOWN
        ) {
          /*
           * UNKNOWN is excluded from Health denominator.
           */
        } else {
          healthBad += c;
        }
      }

      // ------------------------------------------------------------
      // Entity-level Change Detection KPI
      // ------------------------------------------------------------

      if (entityHasCd) {
        cdEntities += 1;
        cdEvents += entityCdChecks;
      }

      // ------------------------------------------------------------
      // Entity-level Abnormal KPI
      //
      // Only STATUS.ABNORMAL inside the current timespan counts.
      // ------------------------------------------------------------

      if (entityHasAbnormal) {
        abnormalEntities += 1;
        abnormalEvents += entityAbnormalChecks;
      }

      // Attention = Abnormal ∪ Change Detected (no double-count)
      if (entityHasAbnormal || entityHasCd) {
        attentionEntities += 1;
      }
    }
  }

  // --------------------------------------------------------------
  // Health percentage
  // --------------------------------------------------------------

  const healthSamples = healthOk + healthBad;

  let healthPercent;

  if (healthSamples === 0) {
    healthPercent = 100;
  } else if (
    healthBad === 0 &&
    abnormalEvents === 0 &&
    abnormalEntities === 0
  ) {
    healthPercent = 100;
  } else {
    healthPercent = Math.floor(
      (healthOk * 100) / healthSamples,
    );

    if (healthPercent >= 100) {
      healthPercent = 99;
    }

    if (abnormalEvents > 0 && healthPercent === 100) {
      healthPercent = 99;
    }

    if (healthBad > 0 && healthPercent === 100) {
      healthPercent = 99;
    }
  }

  if (abnormalEvents > 0 && healthPercent >= 100) {
    healthPercent = 99;
  }

  // --------------------------------------------------------------
  // Global scheduler state
  // --------------------------------------------------------------

  const inMaintenance = !!meta.in_maintenance;

  const inDnd = !!(
    meta.in_dnd ||
    meta.inDnd ||
    meta.do_not_disturb
  );

  // --------------------------------------------------------------
  // Notification display state
  // --------------------------------------------------------------

  {
    const n = countNotifyDisplay(list, {
      inDnd,
      in_dnd: inDnd,
    });

    notifyOn = n.notifyOn;
    notifyMuted = n.notifyMuted;
  }

  // --------------------------------------------------------------
  // Scheduler details
  // --------------------------------------------------------------

  const maintDetails =
    meta.maintenance_details || {};

  const dndDetails =
    meta.dnd_details || {};

  const maintenanceSchedulerEnabled =
    maintDetails.enabled === true;

  const dndSchedulerEnabled =
    dndDetails.enabled === true;

  const schedulersEnabledCount =
    (maintenanceSchedulerEnabled ? 1 : 0) +
    (dndSchedulerEnabled ? 1 : 0);

  // --------------------------------------------------------------
  // Check headline
  // --------------------------------------------------------------

  let checkHeadline = t("Checking");
  let checkSub = t("{{running}} running · {{paused}} paused", { running, paused });

  if (inMaintenance) {
    checkHeadline = t("Maintaining");
    checkSub = t("{{total}} targets · checks skipped", { total });
  } else if (
    total > 0 &&
    paused === total
  ) {
    checkHeadline = t("All paused");
    checkSub = t("{{paused}} paused", { paused });
  } else if (paused > 0) {
    checkHeadline = t("Partial checking");
    checkSub = t("{{running}} running · {{paused}} paused", { running, paused });
  } else {
    checkHeadline = t("Checking");
    checkSub = t("{{running}} running · {{paused}} paused", { running, paused });
  }

  // --------------------------------------------------------------
  // Notification headline
  // --------------------------------------------------------------

  let notifyHeadline = t("Notify");
  let notifySub = t("{{on}} on · {{muted}} muted", { on: notifyOn, muted: notifyMuted });

  if (inDnd) {
    notifyHeadline = t("DND");
    notifySub = t("{{muted}} muted", { muted: notifyMuted });
  } else if (
    total > 0 &&
    notifyMuted === total
  ) {
    notifyHeadline = t("All muted");
    notifySub = t("{{muted}} muted", { muted: notifyMuted });
  } else if (notifyMuted > 0) {
    notifyHeadline = t("Partial notify");
    notifySub = t("{{on}} on · {{muted}} muted", { on: notifyOn, muted: notifyMuted });
  } else {
    notifyHeadline = t("All on");
    notifySub = t("{{on}} on · 0 muted", { on: notifyOn });
  }

  return {
    total,

    running,
    paused,

    notifyOn,
    notifyMuted,

    cdEvents,
    cdEntities,
    changeDetectionTargets,

    abnormalEvents,
    abnormalEntities,
    attentionEntities,

    healthPercent,
    healthBad,
    healthOk,

    inMaintenance,
    inDnd,

    checkHeadline,
    checkSub,

    notifyHeadline,
    notifySub,
    dndExemptTargets,

    maintenanceSchedulerEnabled,
    dndSchedulerEnabled,
    schedulersEnabledCount,

    maintenanceSchedulesText:
      formatSchedules(maintDetails.schedules, maintDetails.rules),

    dndSchedulesText:
      formatSchedules(dndDetails.schedules, dndDetails.rules),

    alerts: buildAlertsStats(notifySummary),
  };
}
