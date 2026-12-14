import {
  STATUS,
  USE_NEW_STATUS_BLOCKS_API,
  UPTIME_STATUS_INCLUDED,
  UPTIME_STATUS_SUCCESS,
} from "../config/constants.js";

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export function collectEntitiesFromGroups(groups) {
  const entities = [];

  if (!Array.isArray(groups)) {
    return entities;
  }

  for (const group of groups) {
    if (group.is_enabled === false) {
      continue;
    }

    const groupEntities = group.entities || [];

    for (const entity of groupEntities) {
      entities.push({
        ...entity,
        _groupId: group.id,
        _groupName: group.name,
        _groupDescription: group.description || "",
        _groupIconUrl: group.icon_url,
        _groupTags: group.tags || "",
      });
    }
  }

  return entities;
}

export function entityOrderKey(entity) {
  if (!entity || typeof entity !== "object") {
    return "";
  }

  const id = entity.id ?? entity.entity_id;

  if (id != null && id !== "") {
    return `entity-${id}`;
  }

  return String(
    entity.name ||
    entity.url ||
    "",
  );
}

export function sortByOrder(
  items,
  order,
  keyFn,
) {
  if (
    !Array.isArray(order) ||
    order.length === 0
  ) {
    return [...items];
  }

  return [...items].sort((a, b) => {
    const ka = keyFn(a);
    const kb = keyFn(b);

    const ia = order.indexOf(ka);
    const ib = order.indexOf(kb);

    if (ia === -1 && ib === -1) {
      return 0;
    }

    if (ia === -1) {
      return 1;
    }

    if (ib === -1) {
      return -1;
    }

    return ia - ib;
  });
}

export function buildGroupedHistory(
  groups,
  historyResults,
  orders = {},
) {
  const {
    groupOrder = [],
    cardOrder = [],
  } = orders;

  let orderedGroups = groups;

  if (groupOrder.length) {
    orderedGroups = sortByOrder(
      groups,
      groupOrder,
      (g) => String(g.id),
    );
  }

  const historyById = new Map();

  for (const hr of historyResults) {
    historyById.set(
      hr.item.id,
      hr,
    );
  }

  const result = [];

  for (const group of orderedGroups) {
    if (group.is_enabled === false) {
      continue;
    }

    const groupEntities =
      group.entities || [];

    if (!groupEntities.length) {
      continue;
    }

    const sortedEntities =
      sortByOrder(
        groupEntities,
        cardOrder,
        entityOrderKey,
      );

    const items = [];

    for (const entity of sortedEntities) {
      const hr =
        historyById.get(entity.id);

      items.push(
        hr || {
          item: entity,
          d: {},
        },
      );
    }

    if (items.length) {
      result.push({
        group: {
          id: group.id,
          name: group.name,
          description:
            group.description || "",
          icon_url: group.icon_url,
          tags: group.tags || "",
          check_enabled:
            group.check_enabled !== false,
          notify_enabled:
            group.notify_enabled !== false,
          check_effective:
            group.check_effective,
          notify_effective:
            group.notify_effective,
        },
        items,
      });
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Uptime
// ---------------------------------------------------------------------------

function blockWeight(block) {
  const n = Number(block?.count);

  return Number.isFinite(n) && n > 0
    ? n
    : 1;
}

export function calcUptime(blocks) {
  if (
    !Array.isArray(blocks) ||
    !blocks.length
  ) {
    return 0;
  }

  let total = 0;
  let success = 0;

  for (const block of blocks) {
    const status = Number(block.status);

    if (!Number.isFinite(status)) {
      continue;
    }

    if (
      !UPTIME_STATUS_INCLUDED.has(status)
    ) {
      continue;
    }

    const count = Math.max(
      Number(block.count) || 0,
      0,
    );

    if (count <= 0) {
      continue;
    }

    total += count;

    if (
      UPTIME_STATUS_SUCCESS.has(status)
    ) {
      success += count;
    }
  }

  if (total === 0) {
    return 0;
  }

  if (success >= total) {
    return 100;
  }

  return Math.min(
    Math.floor(
      (success * 100) / total,
    ),
    99,
  );
}

export function calcGroupUptime(items) {
  let total = 0;
  let success = 0;

  for (const { d } of items || []) {
    const blocks = d?.blocks;

    if (!Array.isArray(blocks)) {
      continue;
    }

    for (const block of blocks) {
      const status = Number(block.status);

      if (!Number.isFinite(status)) {
        continue;
      }

      if (
        !UPTIME_STATUS_INCLUDED.has(status)
      ) {
        continue;
      }

      const count = Math.max(
        Number(block.count) || 0,
        0,
      );

      if (count <= 0) {
        continue;
      }

      total += count;

      if (
        UPTIME_STATUS_SUCCESS.has(status)
      ) {
        success += count;
      }
    }
  }

  if (total === 0) {
    return 0;
  }

  if (success >= total) {
    return 100;
  }

  return Math.min(
    Math.floor(
      (success * 100) / total,
    ),
    99,
  );
}

export function calcUptime_old(blocks) {
  if (!blocks || !blocks.length) {
    return 0;
  }

  let total = 0;
  let success = 0;

  for (const block of blocks) {
    const st = Number(block.status);

    if (!Number.isFinite(st)) {
      continue;
    }

    if (
      st === STATUS.MAINTENANCE ||
      st === STATUS.PAUSED ||
      st === STATUS.DND
    ) {
      continue;
    }

    const w = blockWeight(block);

    total += w;

    if (
      st === STATUS.NORMAL ||
      st === STATUS.MUTED ||
      st === STATUS.CHANGE_DETECTED
    ) {
      success += w;
    }
  }

  if (total === 0) {
    return 0;
  }

  if (success >= total) {
    return 100;
  }

  const pct = Math.floor(
    (success * 100) / total,
  );

  return pct >= 100 ? 99 : pct;
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export function getLatest(blocks) {
  if (
    !Array.isArray(blocks) ||
    !blocks.length
  ) {
    return null;
  }

  return blocks[blocks.length - 1];
}

/**
 * Aggregate CURRENT monitoring state of a group (docs/Status & Color System.md, section 9):
 * ABNORMAL > CHANGE_DETECTED > MAINTENANCE > NORMAL. Control states (muted / DND / paused) never hide an
 * actual monitoring condition. Returns null when no member has a usable latest status.
 */
export function getGroupDotStatus(items) {
  let hasAbnormal = false;
  let hasChange = false;
  let hasMaintenance = false;
  let hasNormal = false;

  for (const { d } of items) {
    const blocks = d?.blocks || [];

    if (!blocks.length) {
      continue;
    }

    const st =
      Number(
        blocks[blocks.length - 1]?.status,
      );

    if (st === STATUS.ABNORMAL) {
      hasAbnormal = true;
    } else if (
      st === STATUS.CHANGE_DETECTED
    ) {
      hasChange = true;
    } else if (
      st === STATUS.MAINTENANCE
    ) {
      hasMaintenance = true;
    } else if (
      st === STATUS.NORMAL
    ) {
      hasNormal = true;
    }
  }

  if (hasAbnormal) {
    return STATUS.ABNORMAL;
  }

  if (hasChange) {
    return STATUS.CHANGE_DETECTED;
  }

  if (hasMaintenance) {
    return STATUS.MAINTENANCE;
  }

  if (hasNormal) {
    return STATUS.NORMAL;
  }

  return null;
}

/** CURRENT monitoring state of one target: the status of its latest block, or null without data. */
export function getDotStatus(blocks) {
  const latest = getLatest(blocks);

  if (!latest) {
    return null;
  }

  const st = Number(latest.status);

  return Number.isFinite(st) ? st : null;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/** How long timer refreshes may reuse the groups tree + intervals. */
const STRUCTURE_REUSE_MS = 5 * 60 * 1000;

export function createDataService({
  endpoints,
  latencyRetryDelayMs = 1500,
}) {
  if (!endpoints) {
    throw new Error(
      "[dataService] endpoints is required",
    );
  }

  /**
   * Runtime configuration loaded from backend.
   */
  let runtimeConfig = {
    interval: 120,
    timespan_hours: 6,
    max_blocks: 144,
  };

  async function fetchIntervals(signal) {
    const config =
      await endpoints.getIntervals(signal);

    if (
      config &&
      typeof config === "object"
    ) {
      const timespan =
        Number(config.timespan_hours);

      const maxBlocks =
        Number(config.max_blocks);

      const interval =
        Number(config.interval);

      runtimeConfig = {
        ...runtimeConfig,

        ...(Number.isFinite(interval) &&
          interval > 0
          ? { interval }
          : {}),

        ...(Number.isFinite(timespan) &&
          timespan > 0
          ? {
            timespan_hours:
              timespan,
          }
          : {}),

        ...(Number.isFinite(maxBlocks) &&
          maxBlocks > 0
          ? {
            max_blocks:
              Math.floor(maxBlocks),
          }
          : {}),
      };
    }

    return {
      ...config,
      ...runtimeConfig,
    };
  }

  function getRuntimeConfig() {
    return {
      ...runtimeConfig,
    };
  }

  async function fetchGroupsTree(signal) {
    const groups =
      await endpoints.getEntitiesTree(
        signal,
      );

    if (
      !Array.isArray(groups) ||
      groups.length === 0
    ) {
      const err = new Error(
        "No groups found.",
      );

      err.code = "NO_GROUPS";

      throw err;
    }

    return groups;
  }

  async function fetchEntityHistoriesLegacy(
    entities,
    signal,
  ) {
    if (!entities?.length) {
      return [];
    }

    const entityIds =
      entities.map(
        (item) => item.id,
      );

    try {
      const histories =
        await endpoints.getEntityHistories(
          entityIds,
          signal,
        );

      const historyMap =
        new Map(
          histories.map(
            (history) => [
              history.id,
              history,
            ],
          ),
        );

      return entities.map(
        (item) => ({
          item,
          d:
            historyMap.get(
              item.id,
            ) || {},
        }),
      );
    } catch (e) {
      if (e.name === "AbortError") {
        throw e;
      }

      console.error(
        "[dataService] history fetch failed:",
        e,
      );

      return entities.map(
        (item) => ({
          item,
          d: {},
        }),
      );
    }
  }

  async function fetchEntityHistoriesNew(
    entities,
    startTime,
    endTime,
    signal,
  ) {
    if (!entities?.length) {
      return [];
    }

    const entityIds =
      entities.map(
        (item) => item.id,
      );

    const timespan =
      runtimeConfig.timespan_hours;

    const maxBlocks =
      runtimeConfig.max_blocks;

    try {
      const statusBlocks =
        await endpoints.getStatusBlocksBatchTimespan(
          entityIds,
          timespan,
          maxBlocks,
          signal,
        );

      return entities.map(
        (item) => ({
          item,
          d: {
            blocks:
              statusBlocks[
              String(item.id)
              ] || [],

            timespan_hours:
              timespan,

            max_blocks:
              maxBlocks,
          },
        }),
      );
    } catch (e) {
      if (e.name === "AbortError") {
        throw e;
      }

      console.error(
        "[dataService] new status blocks fetch failed:",
        e,
      );

      return entities.map(
        (item) => ({
          item,
          d: {
            timespan_hours:
              timespan,

            max_blocks:
              maxBlocks,
          },
        }),
      );
    }
  }

  async function fetchEntityHistories(
    entities,
    startTime,
    endTime,
    signal,
  ) {
    if (USE_NEW_STATUS_BLOCKS_API) {
      return fetchEntityHistoriesNew(
        entities,
        startTime,
        endTime,
        signal,
      );
    }

    return fetchEntityHistoriesLegacy(
      entities,
      signal,
    );
  }

  // -------------------------------------------------------------------------
  // Latency
  // -------------------------------------------------------------------------

  /**
   * Fetch latency rows from the dedicated latency API.
   *
   * This is completely independent from status blocks.
   *
   * API response:
   *
   * {
   *   "11": [
   *     {
   *       bucket_start: "...",
   *       status: 1,
   *       latency_avg_ms: 647.6,
   *       latency_max_ms: 2744,
   *       latency_last_ms: 487,
   *       count: 10
   *     }
   *   ],
   *   "12": [...]
   * }
   *
   * IMPORTANT:
   * The canonical frontend name is `latencyRows`.
   * Do not rename this to `latencyData`.
   */
  /**
   * Resolves after `ms`, or rejects with an AbortError as soon as `signal` aborts.
   */
  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }

      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      };

      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);

      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Like fetchLatencySeries(), but reports a failure explicitly. A failed request used to be
   * indistinguishable from "no samples", which blanked every sparkline at once.
   *
   * A transient failure is retried once after a short delay, so a blip costs seconds instead of a
   * whole refresh period.
   *
   * @returns {Promise<{ rows: object, failed: boolean }>}
   */
  async function fetchLatencySeriesChecked(
    entities,
    signal,
  ) {
    if (!entities?.length) {
      return { rows: {}, failed: false };
    }

    const entityIds =
      entities.map(
        (item) => item.id,
      );

    const timespan =
      runtimeConfig.timespan_hours;

    let lastError = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const latencyRows =
          await endpoints.getLatencySeriesBatchTimespan(
            entityIds,
            timespan,
            signal,
          );

        return { rows: latencyRows || {}, failed: false };
      } catch (e) {
        if (e.name === "AbortError") {
          throw e;
        }

        lastError = e;

        if (attempt === 0) {
          await sleep(latencyRetryDelayMs, signal);
        }
      }
    }

    console.error(
      "[dataService] latency fetch failed:",
      lastError,
    );

    return { rows: {}, failed: true };
  }

  async function fetchLatencySeries(
    entities,
    signal,
  ) {
    return (await fetchLatencySeriesChecked(entities, signal)).rows;
  }

  // -------------------------------------------------------------------------
  // Main loader
  // -------------------------------------------------------------------------

  /**
   * Notification-event counts for the Alerts card over the dashboard timespan.
   * Best effort: a failure resolves to null (the card shows "—") and never fails the refresh.
   */
  async function fetchNotifySummary(signal) {
    try {
      return await endpoints.getNotificationEventsSummary(
        { hours: runtimeConfig.timespan_hours },
        signal,
      );
    } catch (e) {
      if (e.name === "AbortError") {
        throw e;
      }

      return null;
    }
  }

  /** @type {{ intervals: object, groups: Array, at: number } | null} */
  let structureCache = null;

  async function loadGroupedData(
    opts = {},
  ) {
    const {
      signal,
      groupOrder = [],
      cardOrder = [],
    } = opts;

    /**
     * Configuration MUST be loaded before
     * status history and latency. The groups
     * tree does not depend on it, so both
     * requests are issued together.
     */
    // Timer ticks only need new status/latency. The groups tree changes when
    // someone edits targets, and every edit path reloads without `reuseStructure`,
    // so a timer tick may reuse the tree for a few minutes instead of refetching it.
    // Intervals (scheduler.interval, timespan, …) are always refetched: they are a
    // cheap config endpoint, and reusing a stale interval locked the dashboard
    // poll period after Settings → Scheduler changes until a full reload.
    const reuse =
      opts.reuseStructure === true &&
      structureCache !== null &&
      Date.now() - structureCache.at < STRUCTURE_REUSE_MS;

    let intervals;
    let groups;
    if (reuse) {
      intervals = await fetchIntervals(signal);
      groups = structureCache.groups;
      structureCache = {
        intervals,
        groups,
        at: structureCache.at,
      };
    } else {
      [intervals, groups] = await Promise.all([
        fetchIntervals(signal),
        fetchGroupsTree(signal),
      ]);
      structureCache = { intervals, groups, at: Date.now() };
    }

    const entities =
      collectEntitiesFromGroups(
        groups,
      );

    if (!entities.length) {
      const err = new Error(
        "No enabled checking targets found.",
      );

      err.code = "NO_ENTITIES";

      throw err;
    }

    const sortedEntities =
      sortByOrder(
        entities,
        cardOrder,
        entityOrderKey,
      );

    /**
     * Status blocks and latency are
     * independent data sources.
     *
     * Fetch both in parallel.
     */
    // Taken before the request leaves: the server resolves its window end
    // ("now") while handling it, so this is the closest client-side stand-in
    // for the end of the window the latency rows cover.
    const latencyFetchedAt = Date.now();

    const [
      historyResults,
      latencyResult,
      notifySummary,
    ] = await Promise.all([
      fetchEntityHistories(
        sortedEntities,
        undefined,
        undefined,
        signal,
      ),

      fetchLatencySeriesChecked(
        sortedEntities,
        signal,
      ),

      fetchNotifySummary(signal),
    ]);

    const latencyRows =
      latencyResult.rows;

    const grouped =
      buildGroupedHistory(
        groups,
        historyResults,
        {
          groupOrder,
          cardOrder,
        },
      );

    return {
      groups,
      entities,
      historyResults,
      grouped,

      /**
       * Dedicated latency rows.
       *
       * Shape:
       *
       * {
       *   "11": [...],
       *   "12": [...],
       * }
       */
      latencyRows,

      /**
       * True when the latency request failed (latencyRows is then an empty placeholder, not
       * "no samples"); callers should keep their previous rows.
       */
      latencyFailed:
        latencyResult.failed,

      /**
       * Epoch ms at which `latencyRows` were requested; the end of the
       * window they cover.
       */
      latencyFetchedAt,

      /**
       * Notification-event counts for the dashboard timespan, or null when unavailable.
       */
      notifySummary,

      /**
       * Authoritative server configuration.
       */
      intervals,

      timespan_hours:
        Number(
          intervals?.timespan_hours,
        ) ||
        runtimeConfig.timespan_hours,

      max_blocks:
        Number(
          intervals?.max_blocks,
        ) ||
        runtimeConfig.max_blocks,
    };
  }

  return {
    fetchIntervals,
    fetchGroupsTree,
    fetchEntityHistories,

    /**
     * Expose latency loader for
     * explicit refreshes if needed.
     */
    fetchLatencySeries,

    loadGroupedData,
    getRuntimeConfig,

    collectEntitiesFromGroups,
    buildGroupedHistory,
    sortByOrder,

    calcGroupUptime,
    calcUptime,
    getLatest,
    getGroupDotStatus,
    getDotStatus,
  };
}