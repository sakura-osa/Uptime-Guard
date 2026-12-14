/**
 * StatusBar.js
 * Status bar HTML builder.
 *
 * Pure: (blocks, options) → HTML string.
 *
 * Status codes are normalized to numbers — API/DB may send int or string.
 *
 * Legacy mode:
 *   - keeps the original block-based compression behavior.
 *
 * New mode:
 *   - treats `count` as the real sample count.
 *   - `maxBlocks` is only the visual resolution.
 *   - visual blocks are allocated proportionally by real sample count.
 *   - every existing non-NORMAL status gets at least one visual block
 *     whenever maxBlocks allows it.
 *
 * IMPORTANT:
 *   Gap handling is performed by the backend.
 *
 *   The frontend MUST NOT infer UNKNOWN from missing time ranges.
 *
 *   Backend semantics:
 *
 *     small gap:
 *         previous block is stitched to next block
 *
 *     large gap:
 *         backend returns a real UNKNOWN display block
 *
 *   This is especially important in development environments where
 *   historical data may be incomplete because the service is frequently
 *   restarted during development/debugging.
 */

import {
  STATUS,
  STATUS_BAR_USE_NEW,
  STATUS_BAR_MERGE_SAME_STATUS,
  STATUS_PRIORITY,
  STATUS_NO_TOOLTIP,
} from "../config/constants.js";

import { shouldCompress, normalizeStatus } from "../utils/blocks.js";
import { t } from "../i18n.js";
import { compressBlocksSafe } from "../utils/compress_adapter.js";
import { formatShanghaiTime } from "../utils/time.js";
import { escapeHTML } from "../utils/html.js";

/**
 * Daisy semantic + concrete Tailwind so light/dark and missing safelist
 * still work.
 */
const STATUS_CONFIG = {
  [STATUS.NORMAL]: {
    tooltip_type: "tooltip-success",
    colorClass: "bg-success/80 hover:bg-success",
    defaultTitle: "Normal",
  },

  [STATUS.ABNORMAL]: {
    tooltip_type: "tooltip-error",
    colorClass: "bg-error/80 hover:bg-error",
    defaultTitle: "Abnormal",
  },

  [STATUS.MAINTENANCE]: {
    tooltip_type: "tooltip-info",
    colorClass: "bg-info/80 hover:bg-info",
    defaultTitle: "Maintenance",
  },

  // [STATUS.DND]: {
  //   tooltip_type: "tooltip-warning",
  //   colorClass: "bg-warning/80 hover:bg-warning",
  //   defaultTitle: "Do Not Disturb",
  // },
  [STATUS.DND]: {
    tooltip_type: "tooltip-neutral",
    colorClass: "bg-base-content/30 hover:bg-base-content/40",
    defaultTitle: "Do Not Disturb",
  },

  [STATUS.CHANGE_DETECTED]: {
    tooltip_type: "tooltip-warning",
    colorClass: "bg-warning/80 hover:bg-warning",
    defaultTitle: "Change Detected",
  },

  [STATUS.PAUSED]: {
    tooltip_type: "tooltip-info",
    colorClass: "bg-base-content/40 hover:bg-base-content/50",
    defaultTitle: "Paused",
  },

  // [STATUS.MUTED]: {
  //   tooltip_type: "tooltip-warning",
  //   colorClass: "bg-warning/50 hover:bg-warning/70",
  //   defaultTitle: "Muted",
  // },
  [STATUS.MUTED]: {
    tooltip_type: "tooltip-neutral",
    colorClass: "bg-base-content/30 hover:bg-base-content/40",
    defaultTitle: "Muted",
  },

  [STATUS.UNKNOWN]: {
    tooltip_type: "tooltip-neutral",
    colorClass: "bg-base-content/20 hover:bg-base-content/30",
    defaultTitle: "Unknown",
  },
};

/**
 * Create an empty status bar.
 */
function createEmptyStatusBar(barHeightClass) {
  return `
    <div
      class="${barHeightClass}
            bg-base-content/20
            rounded-sm"
      style="width:4px">
    </div>`;
}

/**
 * Normalize block statuses.
 */
function normalizeBlocks(blocks) {
  return (blocks || []).map((block) => ({
    ...block,
    status: normalizeStatus(block.status),
  }));
}


/**
 * Merge consecutive blocks with the same status.
 *
 * IMPORTANT:
 *
 * UNKNOWN blocks may have count=0.
 *
 * Therefore UNKNOWN must NOT be converted to count=1.
 * Its visual weight is based on its time duration.
 */
function mergeStatusBlocks(blocks) {
  if (!Array.isArray(blocks) || !blocks.length) {
    return [];
  }

  const result = [];
  let current = null;

  for (const block of blocks) {
    const status = normalizeStatus(block.status);

    const rawCount = Number(block.count);

    /**
     * Real sample count:
     *
     *   normal/abnormal/etc -> real count
     *   UNKNOWN             -> 0
     */
    const count =
      Number.isFinite(rawCount) && rawCount >= 0
        ? rawCount
        : 0;

    if (
      !current ||
      normalizeStatus(current.status) !== status
    ) {
      current = {
        ...block,
        status,
        count,

        abnormal_count:
          Number(block.abnormal_count) || 0,

        cd_count:
          Number(block.cd_count) || 0,

        normal_count:
          Number(block.normal_count) || 0,
      };

      result.push(current);

      continue;
    }

    /**
     * Extend the time range.
     */
    current.time = block.time;

    /**
     * UNKNOWN count remains zero.
     */
    current.count += count;

    current.abnormal_count +=
      Number(block.abnormal_count) || 0;

    current.cd_count +=
      Number(block.cd_count) || 0;

    current.normal_count +=
      Number(block.normal_count) || 0;

    /**
     * Keep latest latency values.
     */
    if (block.latency_avg_ms != null) {
      current.latency_avg_ms = block.latency_avg_ms;
    }

    if (block.latency_max_ms != null) {
      current.latency_max_ms = Math.max(
        Number(current.latency_max_ms) || 0,
        Number(block.latency_max_ms) || 0,
      );
    }

    if (block.latency_last_ms != null) {
      current.latency_last_ms =
        block.latency_last_ms;
    }

    if (block.response_time_ms != null) {
      current.response_time_ms =
        block.response_time_ms;
    }

    if (block.event_time) {
      current.event_time = block.event_time;
    }

    if (block.message) {
      current.message = block.message;
    }
  }

  return result;
}


/**
 * When merge mode is on, allocation may still emit N visual cells for one
 * logical span. Collapse consecutive same-status cells that share the same
 * span into one flex segment so the bar matches "one block per status run".
 */
function coalesceVisualRuns(blocks) {
  if (!Array.isArray(blocks) || !blocks.length) return [];

  const runs = [];
  let cur = { ...blocks[0], visualCount: 1 };

  for (let i = 1; i < blocks.length; i++) {
    const b = blocks[i];
    const sameStatus =
      normalizeStatus(b.status) === normalizeStatus(cur.status);
    const sameSpan =
      (b.start_time || "") === (cur.start_time || "") &&
      (b.time || "") === (cur.time || "");

    if (sameStatus && sameSpan) {
      cur.visualCount += 1;
      if (b.event_time) cur.event_time = b.event_time;
      if (b.message) cur.message = b.message;
      continue;
    }
    runs.push(cur);
    cur = { ...b, visualCount: 1 };
  }
  runs.push(cur);
  return runs;
}

/**
 * Get status priority.
 *
 * STATUS_PRIORITY is ordered from highest to lowest priority.
 *
 * Example:
 *
 *   CHANGE_DETECTED
 *   ABNORMAL
 *   MAINTENANCE
 *   PAUSED
 *   MUTED
 *   DND
 *
 * Statuses not included in STATUS_PRIORITY have priority 0.
 */
function getStatusPriority(status) {
  const normalized = normalizeStatus(status);

  const index = STATUS_PRIORITY.indexOf(normalized);

  if (index === -1) {
    return 0;
  }

  return STATUS_PRIORITY.length - index;
}

/**
 * Allocate visual blocks according to real sample counts.
 *
 * UNKNOWN is weighted by duration, not by count.
 *
 * Example:
 *
 *     NORMAL       = 287 checks
 *     MAINTENANCE  = 80 checks
 *     ABNORMAL     = 7 checks
 *     UNKNOWN      = 30 minutes
 *
 * Normal/maintenance/abnormal use sample count.
 * UNKNOWN uses its actual time duration.
 *
 * IMPORTANT:
 *
 * When there are more source blocks than visual resolution,
 * status priority takes precedence over duration.
 *
 * This prevents a short but high-priority status such as
 * CHANGE_DETECTED from disappearing when maxBlocks is small.
 */
function allocateStatusVisualBlocks(blocks, maxBlocks) {
  if (!Array.isArray(blocks) || !blocks.length) {
    return [];
  }

  const limit = Math.max(
    Math.floor(Number(maxBlocks) || 1),
    1,
  );

  /**
   * Each block keeps its original position in the timeline.
   *
   * Visual weight is based on actual time duration:
   *
   *   duration = time - start_time
   *
   * This is important because the status bar represents a
   * timeline, not the number of checks.
   */
  const weighted = blocks.map((block, index) => {
    const start = Date.parse(
      block.start_time ||
      block.event_time ||
      block.time,
    );

    const end = Date.parse(
      block.time ||
      block.event_time ||
      block.start_time,
    );

    let duration = 0;

    if (
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      end > start
    ) {
      duration = end - start;
    }

    return {
      block,
      index,
      duration,
    };
  });

  /**
   * If the API does not provide usable time ranges,
   * fall back to equal weight.
   */
  const totalDuration = weighted.reduce(
    (sum, item) => sum + item.duration,
    0,
  );

  if (totalDuration <= 0) {
    return weighted
      .slice(0, limit)
      .map(({ block }) => ({
        ...block,
        visual: true,
      }));
  }

  /**
   * We cannot give every source block one visual cell if
   * there are more source blocks than maxBlocks.
   *
   * If every source block fits, allocate proportionally
   * according to duration.
   */
  const blockCount = weighted.length;

  if (blockCount <= limit) {
    const allocations = weighted.map((item) => {
      const status = normalizeStatus(item.block.status);

      const raw =
        (item.duration / totalDuration) * limit;

      /*
       * CHANGE_DETECTED represents an event/state transition.
       *
       * It must occupy exactly one visual block instead of being
       * duplicated according to its duration.
       *
       * Other statuses keep the original proportional allocation.
       */
      const allocation =
        status === STATUS.CHANGE_DETECTED
          ? 1
          : Math.max(1, Math.floor(raw));

      return {
        ...item,
        raw,
        allocation,
        remainder:
          status === STATUS.CHANGE_DETECTED
            ? 0
            : raw - Math.floor(raw),
      };
    });

    let allocated = allocations.reduce(
      (sum, item) => sum + item.allocation,
      0,
    );

    /*
     * Remove excess cells.
     *
     * CHANGE_DETECTED is fixed at one cell and therefore can
     * never be reduced below one.
     */
    if (allocated > limit) {
      const removable = [...allocations]
        .sort((a, b) => {
          if (a.allocation !== b.allocation) {
            return b.allocation - a.allocation;
          }

          return a.duration - b.duration;
        });

      let index = 0;

      while (allocated > limit && removable.length) {
        const item =
          removable[index % removable.length];

        if (
          item.allocation > 1 &&
          normalizeStatus(item.block.status) !==
          STATUS.CHANGE_DETECTED
        ) {
          item.allocation--;
          allocated--;
        }

        index++;

        /*
         * Safety guard.
         */
        if (index > limit * 10) {
          break;
        }
      }
    }

    /*
     * Distribute remaining cells.
     *
     * CHANGE_DETECTED is deliberately excluded because it is
     * already fixed to one visual cell.
     */
    if (allocated < limit) {
      const byRemainder = allocations
        .filter(
          (item) =>
            normalizeStatus(item.block.status) !==
            STATUS.CHANGE_DETECTED,
        )
        .sort(
          (a, b) =>
            b.remainder - a.remainder,
        );

      let index = 0;

      while (
        allocated < limit &&
        byRemainder.length
      ) {
        byRemainder[
          index % byRemainder.length
        ].allocation++;

        allocated++;
        index++;
      }
    }

    const result = [];

    for (const item of allocations) {
      for (let i = 0; i < item.allocation; i++) {
        result.push({
          ...item.block,
          visual: true,
        });
      }
    }

    return result;
  }

  /**
   * More source blocks than visual resolution.
   *
   * IMPORTANT:
   *
   * 1. Always keep the chronologically **last** block. The status dot and
   *    target-info tooltip use getLatest(blocks) as "current state". If
   *    downsampling drops a trailing NORMAL after a long ABNORMAL stretch,
   *    the bar looks "all red" while the dot/info show green Normal.
   *
   * 2. Fill the remaining slots by status priority, then duration.
   *    This still protects short high-priority events (e.g. CHANGE_DETECTED)
   *    from disappearing when maxBlocks is small.
   */
  const lastItem = weighted[weighted.length - 1];
  const rest = weighted.slice(0, -1);
  const slotsForRest = Math.max(0, limit - 1);

  const selectedRest = [...rest]
    .sort((a, b) => {
      const priorityA = getStatusPriority(
        a.block.status,
      );

      const priorityB = getStatusPriority(
        b.block.status,
      );

      if (priorityA !== priorityB) {
        return priorityB - priorityA;
      }

      return b.duration - a.duration;
    })
    .slice(0, slotsForRest)
    .sort((a, b) => a.index - b.index);

  const selected = lastItem
    ? [...selectedRest, lastItem]
    : selectedRest;

  return selected.map(({ block }) => ({
    ...block,
    visual: true,
  }));
}

/**
 * Build representative visual blocks.
 */
function buildVisualBlocksFromAllocation(
  blocks,
  allocations,
) {
  /**
   * Use the latest block as representative.
   */
  const representative = new Map();

  for (const block of blocks) {
    const status = normalizeStatus(block.status);

    representative.set(status, block);
  }

  const result = [];

  for (const [status, visualCount] of allocations) {
    const source = representative.get(status);

    if (!source || visualCount <= 0) {
      continue;
    }

    for (let i = 0; i < visualCount; i++) {
      result.push({
        ...source,
        status,
        visual: true,

        /**
         * Preserve real count.
         *
         * UNKNOWN therefore remains count=0.
         */
        count:
          Number.isFinite(Number(source.count))
            ? Number(source.count)
            : 0,
      });
    }
  }

  result.sort((a, b) => {
    const aTime = new Date(
      a.start_time ||
      a.time ||
      a.event_time ||
      0,
    ).getTime();

    const bTime = new Date(
      b.start_time ||
      b.time ||
      b.event_time ||
      0,
    ).getTime();

    return aTime - bTime;
  });

  return result;
}

/**
 * Calculate visual weight.
 *
 * Real statuses:
 *     weight = sample count
 *
 * UNKNOWN:
 *     weight = actual duration in milliseconds
 *
 * This is important because UNKNOWN has count=0.
 */
function getStatusVisualWeight(block) {
  const status = normalizeStatus(block.status);

  if (status === STATUS.UNKNOWN) {
    const start = Date.parse(block.start_time);
    const end = Date.parse(block.time);

    if (
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      end > start
    ) {
      return end - start;
    }

    return 0;
  }

  const count = Number(block.count);

  return Number.isFinite(count) && count > 0
    ? count
    : 1;
}

/**
 * Render a status bar using the new algorithm.
 *
 * IMPORTANT:
 *
 * No frontend gap filling happens here.
 *
 * The blocks received here are considered authoritative.
 */

/** Translate backend status message; strip optional "[ emoji Label ] - " prefix for catalogue lookup. */
function translateStatusMessage(message) {
  if (!message) return "";
  const full = t(message, {}, message);
  if (full !== message) return full;
  const localizeBody = (body) => {
    let s = t(body, {}, body);
    if (s !== body) return s;
    s = body.replace(/^Reachable\b/, t("Reachable"));
    s = s.replace(/^Proxy:\s*not supported for\s+(\S+)/, (_, x) => t("Proxy: not supported for {{type}}", { type: x }));
    s = s.replace(/^Proxy unavailable \(connection failed or timed out\)/, t("Proxy unavailable (connection failed or timed out)"));
    s = s.replace(/^Proxy:\s*not supported for\s+(\S+)/, (_, x) => t("Proxy: not supported for {{type}}", { type: x }));
    if (s.startsWith("Proxy:")) s = t("Proxy") + s.slice("Proxy".length);
    return s;
  };
  const m = message.match(/^(\[[^\]]*\]\s*-\s*)([\s\S]+)$/);
  if (m) {
    const rest = localizeBody(m[2].trim());
    const labelMatch = m[1].match(/\[\s*[^\]]*\s+([A-Za-z][^\]]*)\s*\]/);
    if (labelMatch) {
      const label = labelMatch[1].trim();
      return `${m[1].replace(label, t(label, {}, label))}${rest}`;
    }
    return `${m[1]}${rest}`;
  }
  return localizeBody(full);
}

export function createStatusBar(blocks, opts = {}) {
  const {
    compact = true,
    maxBlocks,
    showStatusId = true,
    mergeBlocks = STATUS_BAR_MERGE_SAME_STATUS,
  } = opts;

  // const barHeight = compact ? 5 : 6;
  const barHeightClass = compact ? "h-5" : "h-6";

  if (!Array.isArray(blocks) || !blocks.length) {
    return createEmptyStatusBar(barHeightClass);
  }

  /**
   * Backend already resolved gaps.
   */
  const normalized = normalizeBlocks(blocks);

  /**
   * Merge consecutive blocks with same status if configured.
   */
  const sourceBlocks = mergeBlocks
    ? mergeStatusBlocks(normalized)
    : normalized;

  /**
   * maxBlocks is visual resolution only.
   */
  const allocated = allocateStatusVisualBlocks(
    sourceBlocks,
    maxBlocks,
  );

  // merge mode: one DOM node per status run (width via flex)
  const displayBlocks = mergeBlocks
    ? coalesceVisualRuns(allocated)
    : allocated;

  if (!displayBlocks.length) {
    return createEmptyStatusBar(barHeightClass);
  }

  let html = "";

  for (const block of displayBlocks) {
    const status = normalizeStatus(block.status);

    const statusId = showStatusId
      ? `[${status}]`
      : "";

    const message =
      typeof block.message === "string"
        ? block.message.trim()
        : "";

    const formattedTime =
      block.start_time &&
        block.time &&
        block.start_time !== block.time
        ? `${formatShanghaiTime(block.start_time)} ~ ${formatShanghaiTime(block.time)}`
        : formatShanghaiTime(
          block.event_time || block.time,
        );

    const config =
      STATUS_CONFIG[status] ??
      STATUS_CONFIG[STATUS.ABNORMAL];

    const {
      tooltip_type,
      colorClass,
      defaultTitle,
    } = config;

    const eventTime = block.event_time
      ? `${t("Event")}: ${formatShanghaiTime(block.event_time)}`
      : "";

    const count = Number(block.count);

    const hasRealCount =
      Number.isFinite(count) && count > 0;

    const hasTooltip = !STATUS_NO_TOOLTIP.has(block.status);

    const title =
      hasRealCount && count > 1
        ? message
          ? t("{{count}} checks, {{status}} {{message}}\n{{time}}\n{{event}}", {
              count,
              status: statusId,
              message: translateStatusMessage(message),
              time: formattedTime,
              event: eventTime,
            })
          : t("{{count}} checks, {{status}} {{title}}\n{{time}}\n{{event}}", {
              count,
              status: statusId,
              title: t(defaultTitle),
              time: formattedTime,
              event: eventTime,
            })
        : message
          ? t("{{status}} {{message}}\n{{time}}{{eventLine}}", {
              status: statusId,
              message: translateStatusMessage(message),
              time: formattedTime,
              eventLine: eventTime ? `\n${eventTime}` : "",
            })
          : t("{{status}} {{title}}\n{{time}}{{eventLine}}", {
              status: statusId,
              title: t(defaultTitle),
              time: formattedTime,
              eventLine: eventTime ? `\n${eventTime}` : "",
            });

    const flexStyle =
      block.visualCount && block.visualCount > 1
        ? `flex:${block.visualCount} 1 0%;`
        : "";

    html += `
      <div
        class="tooltip ${tooltip_type} tooltip-top flex-1 min-w-0"
        style="${flexStyle}"
        ${hasTooltip ? `data-tip="${escapeHTML(title)}"` : ""}>

        <div
          class="status-block status-bar ${colorClass}
                ${barHeightClass}
                w-full
                rounded-sm
                transition-colors
                duration-150">
        </div>
      </div>`;
  }

  return html;
}