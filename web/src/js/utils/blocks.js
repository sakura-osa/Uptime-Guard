/**
 * Status-block helpers.
 *
 * Responsibilities:
 *   - resolve the CURRENT status-bar density configuration
 *   - calculate width-based block capacity
 *   - provide legacy compression APIs for compatibility
 *
 * IMPORTANT:
 *
 * Frontend block compression is deprecated.
 *
 * Preview measurement is NOT handled here.
 * The StatusBarDensityControl owns its preview.
 * filterPipeline measures real .status-container elements and
 * feeds the selected width into StatusBarDensityControl.setPreviewWidth().
 */

import {
  STATUS,
  DEFAULT_CONFIG,
} from "../config/constants.js";

import {
  getAppConfig,
  APP_CONFIG_DEFAULTS,
} from "../config/appConfig.js";


/*
 * ------------------------------------------------------------
 * Status-bar density configuration
 * ------------------------------------------------------------
 *
 * The preferred configuration is:
 *
 *   {
 *     ui: {
 *       status_bar_density: {
 *         min_blocks,
 *         max_blocks,
 *         footprint_px
 *       }
 *     }
 *   }
 *
 * camelCase names and legacy flat fields remain supported for
 * backward compatibility.
 */


/*
 * Must match the status-bar block footprint used by the
 * actual status bar.
 *
 * This remains a fallback only.
 */
export const BLOCK_FOOTPRINT_PX =
  12;


/**
 * Resolve the density object from configuration.
 */
function resolveDensityObject(
  config,
) {
  const candidates = [
    config?.ui?.status_bar_density,
    config?.ui?.statusBarDensity,
    config?.ui?.density,

    /*
     * Backward compatibility for callers that already pass
     * the UI density object directly.
     */
    config?.status_bar_density,
    config?.statusBarDensity,
    config?.density,
  ];

  for (
    const candidate of candidates
  ) {
    if (
      candidate &&
      typeof candidate ===
        "object" &&
      !Array.isArray(candidate)
    ) {
      return candidate;
    }
  }

  return {};
}


/**
 * Resolve the current status-bar density configuration.
 *
 * The runtime application configuration is the source of truth.
 */
export function getStatusBarDensityConfig(
  config = null,
) {
  const source =
    config &&
    typeof config === "object"
      ? config
      : getAppConfig() || {};

  const density =
    resolveDensityObject(
      source,
    );


  /*
   * ----------------------------------------------------------
   * MIN BLOCKS
   * ----------------------------------------------------------
   */

  const configuredMin =
    [
      density.min_blocks,
      density.minBlocks,

      source.status_bar_min_blocks,
      source.statusBarMinBlocks,

      source.default_min_blocks,
      source.defaultMinBlocks,

      source.min_blocks,
      source.minBlocks,
    ].find(
      (value) => {
        const n =
          Number(value);

        return (
          Number.isFinite(n) &&
          n > 0
        );
      },
    );


  /*
   * ----------------------------------------------------------
   * MAX BLOCKS
   * ----------------------------------------------------------
   */

  const configuredMax =
    [
      density.max_blocks,
      density.maxBlocks,

      source.status_bar_max_blocks,
      source.statusBarMaxBlocks,

      source.default_max_blocks,
      source.defaultMaxBlocks,

      source.max_blocks,
      source.maxBlocks,
    ].find(
      (value) => {
        const n =
          Number(value);

        return (
          Number.isFinite(n) &&
          n > 0
        );
      },
    );


  /*
   * ----------------------------------------------------------
   * FOOTPRINT
   * ----------------------------------------------------------
   */

  const configuredFootprint =
    [
      density.footprint_px,
      density.footprintPx,

      source.status_bar_footprint_px,
      source.statusBarFootprintPx,

      source.block_footprint_px,
      source.blockFootprintPx,

      source.footprint_px,
      source.footprintPx,
    ].find(
      (value) => {
        const n =
          Number(value);

        return (
          Number.isFinite(n) &&
          n > 0
        );
      },
    );


  /*
   * ----------------------------------------------------------
   * Normalize
   * ----------------------------------------------------------
   */

  /*
   * BUG FIX: APP_CONFIG_DEFAULTS.default_max_blocks was trusted
   * blindly here. If it were ever missing/non-numeric, fallbackMax
   * became NaN, and since `minBlocks > NaN` is always false, the
   * "keep the range valid" guard below never fired — maxBlocks
   * silently stayed NaN and every downstream block-count
   * calculation broke. Falls back to the density control's own
   * DEFAULT_CONFIG.maxBlocks as a guaranteed-numeric last resort.
   */
  const fallbackMax =
    Number.isFinite(
      Number(
        APP_CONFIG_DEFAULTS
          ?.default_max_blocks,
      ),
    ) &&
    Number(
      APP_CONFIG_DEFAULTS
        ?.default_max_blocks,
    ) > 0
      ? Number(
          APP_CONFIG_DEFAULTS
            .default_max_blocks,
        )
      : DEFAULT_CONFIG.maxBlocks;


  let minBlocks =
    Number.isFinite(
      Number(configuredMin),
    ) &&
    Number(configuredMin) > 0
      ? Math.floor(
          Number(configuredMin),
        )
      : 1;


  let maxBlocks =
    Number.isFinite(
      Number(configuredMax),
    ) &&
    Number(configuredMax) > 0
      ? Math.floor(
          Number(configuredMax),
        )
      : fallbackMax;


  const footprintPx =
    Number.isFinite(
      Number(configuredFootprint),
    ) &&
    Number(configuredFootprint) > 0
      ? Number(configuredFootprint)
      : BLOCK_FOOTPRINT_PX;


  /*
   * Keep the range valid.
   */
  if (
    minBlocks >
    maxBlocks
  ) {
    maxBlocks =
      minBlocks;
  }


  return {
    minBlocks,
    maxBlocks,
    footprintPx,
  };
}


export function configuredMinBlocks(
  config = null,
) {
  return getStatusBarDensityConfig(
    config,
  ).minBlocks;
}


export function configuredMaxBlocks(
  config = null,
) {
  return getStatusBarDensityConfig(
    config,
  ).maxBlocks;
}


export function configuredFootprintPx(
  config = null,
) {
  return getStatusBarDensityConfig(
    config,
  ).footprintPx;
}


/*
 * ------------------------------------------------------------
 * Deprecated frontend compression
 * ------------------------------------------------------------
 *
 * These functions are intentionally retained for compatibility.
 *
 * They are NOT used by the new preview width mechanism.
 */

function configuredCompressEnabled() {
  const config =
    getAppConfig() || {};

  const value =
    config.frontend_blocks_compress_enabled;

  if (
    value === true ||
    value === false
  ) {
    return value;
  }

  return (
    APP_CONFIG_DEFAULTS
      .frontend_blocks_compress_enabled ===
    true
  );
}


/**
 * Coerce block.status to a finite integer.
 */
export function normalizeStatus(
  status,
) {
  const n =
    Number(status);

  return Number.isFinite(n)
    ? n
    : STATUS.ABNORMAL;
}


/**
 * Raw sample weight carried by a block.
 */
export function blockWeight(
  block,
) {
  const n =
    Number(block?.count);

  return (
    Number.isFinite(n) &&
    n > 0
  )
    ? n
    : 1;
}


const _MERGE_STATUS_PRIORITY = [
  STATUS.CHANGE_DETECTED,
  STATUS.ABNORMAL,
  STATUS.MAINTENANCE,
  STATUS.PAUSED,
  STATUS.MUTED,
  STATUS.DND,
];


const _MERGE_STATUS_RANK =
  new Map(
    _MERGE_STATUS_PRIORITY.map(
      (status, index) => [
        status,
        index,
      ],
    ),
  );


const _MERGE_STATUS_RANK_DEFAULT =
  _MERGE_STATUS_PRIORITY.length;


const _MERGE_NORMAL_LIKE =
  new Set([
    STATUS.NORMAL,
    STATUS.MUTED,
  ]);


const _LATENCY_SKIP =
  new Set([
    STATUS.MAINTENANCE,
    STATUS.PAUSED,
  ]);


/**
 * Merge one compression group.
 *
 * @deprecated Frontend compression is deprecated.
 */
export function mergeGroup(
  group,
) {
  const first =
    group[0];

  const last =
    group[group.length - 1];


  let selected =
    last;

  let selectedRank =
    _MERGE_STATUS_RANK_DEFAULT;


  let totalW = 0;
  let abnormalW = 0;
  let cdW = 0;
  let normalW = 0;

  let lastNonEmptyMessage =
    null;


  const avgSamples = [];
  const maxCandidates = [];

  let lastMs;


  for (
    const block of group
  ) {
    const status =
      normalizeStatus(
        block.status,
      );

    const weight =
      blockWeight(
        block,
      );


    /*
     * Status priority.
     */
    const rank =
      _MERGE_STATUS_RANK.has(
        status,
      )
        ? _MERGE_STATUS_RANK.get(
            status,
          )
        : _MERGE_STATUS_RANK_DEFAULT;


    if (
      rank <
      selectedRank
    ) {
      selected =
        block;

      selectedRank =
        rank;
    }


    /*
     * Weighted counters.
     */
    totalW += weight;

    if (
      status ===
      STATUS.ABNORMAL
    ) {
      abnormalW += weight;
    }

    if (
      status ===
      STATUS.CHANGE_DETECTED
    ) {
      cdW += weight;
    }

    if (
      _MERGE_NORMAL_LIKE.has(
        status,
      )
    ) {
      normalW += weight;
    }


    /*
     * Last non-empty message.
     */
    if (
      typeof block.message ===
        "string" &&
      block.message.trim()
    ) {
      lastNonEmptyMessage =
        block.message;
    }


    /*
     * Latency.
     */
    if (
      _LATENCY_SKIP.has(
        status,
      )
    ) {
      continue;
    }


    const avgV =
      Number(
        block.latency_avg_ms ??
        block.response_time_ms ??
        block.latency_last_ms,
      );

    const maxV =
      Number(
        block.latency_max_ms ??
        block.response_time_ms ??
        block.latency_avg_ms,
      );

    const lastV =
      Number(
        block.latency_last_ms ??
        block.response_time_ms ??
        block.latency_avg_ms,
      );


    if (
      Number.isFinite(avgV) &&
      avgV >= 0
    ) {
      avgSamples.push({
        ms: avgV,
        w: weight,
      });
    }


    if (
      Number.isFinite(maxV) &&
      maxV >= 0
    ) {
      maxCandidates.push(
        maxV,
      );
    }


    if (
      Number.isFinite(lastV) &&
      lastV >= 0
    ) {
      lastMs =
        lastV;
    }
  }


  const status =
    normalizeStatus(
      selected.status,
    );


  const message =
    typeof selected.message ===
      "string" &&
    selected.message.trim()
      ? selected.message
      : lastNonEmptyMessage ||
        "";


  const eventTime =
    selected.event_time ||
    selected.time;


  let latency_avg_ms;
  let latency_max_ms;
  let latency_last_ms;


  if (
    avgSamples.length
  ) {
    const weightSum =
      avgSamples.reduce(
        (sum, sample) =>
          sum + sample.w,
        0,
      ) || 1;


    latency_avg_ms =
      Math.round(
        (
          avgSamples.reduce(
            (sum, sample) =>
              sum +
              sample.ms *
                sample.w,
            0,
          ) /
          weightSum
        ) *
          10,
      ) / 10;
  }


  if (
    maxCandidates.length
  ) {
    latency_max_ms =
      Math.round(
        Math.max(
          ...maxCandidates,
        ) *
          10,
      ) / 10;
  }


  if (
    lastMs != null
  ) {
    latency_last_ms =
      Math.round(
        lastMs * 10,
      ) / 10;
  }


  if (
    latency_avg_ms !=
    null
  ) {
    if (
      latency_max_ms ==
      null
    ) {
      latency_max_ms =
        latency_avg_ms;
    }

    if (
      latency_last_ms ==
      null
    ) {
      latency_last_ms =
        latency_avg_ms;
    }
  }


  const merged = {
    status,

    start_time:
      first.start_time ||
      first.time,

    time:
      last.time,

    event_time:
      eventTime,

    message,

    count:
      totalW,

    abnormal_count:
      abnormalW,

    cd_count:
      cdW,

    normal_count:
      normalW,
  };


  if (
    latency_avg_ms !=
    null
  ) {
    merged.latency_avg_ms =
      latency_avg_ms;

    merged.latency_max_ms =
      latency_max_ms;

    merged.latency_last_ms =
      latency_last_ms;

    merged.response_time_ms =
      Math.round(
        latency_last_ms,
      );
  }


  return merged;
}


/**
 * Split blocks into compression groups.
 *
 * @deprecated Frontend compression is deprecated.
 */
function splitIntoGroups(
  blocks,
  targetGroups,
) {
  const n =
    blocks.length;

  const groups =
    Math.min(
      n,
      Math.max(
        1,
        Math.floor(
          targetGroups,
        ),
      ),
    );


  if (
    groups >= n
  ) {
    return blocks.map(
      (block) => [block],
    );
  }


  const result = [];

  const baseSize =
    Math.floor(
      n / groups,
    );

  const remainder =
    n % groups;


  let offset = 0;


  for (
    let i = 0;
    i < groups;
    i += 1
  ) {
    const size =
      baseSize +
      (
        i < remainder
          ? 1
          : 0
      );


    result.push(
      blocks.slice(
        offset,
        offset + size,
      ),
    );


    offset += size;
  }


  return result;
}


/**
 * Compress blocks.
 *
 * @deprecated Frontend compression is deprecated.
 */
export function compressBlocks(
  blocks,
  maxBlocks =
    configuredMaxBlocks(),
) {
  if (
    !blocks ||
    blocks.length === 0
  ) {
    return [];
  }


  maxBlocks =
    Math.max(
      1,
      Math.floor(
        Number(maxBlocks) ||
          1,
      ),
    );


  if (
    blocks.length <=
    maxBlocks
  ) {
    return blocks;
  }


  const groups =
    splitIntoGroups(
      blocks,
      maxBlocks,
    );


  return groups.map(
    mergeGroup,
  );
}


/**
 * @deprecated Frontend compression is deprecated.
 */
export function compressBlocks_v0(
  blocks,
  maxBlocks =
    configuredMaxBlocks(),
) {
  return compressBlocks(
    blocks,
    maxBlocks,
  );
}


/*
 * ------------------------------------------------------------
 * Width calculation
 * ------------------------------------------------------------
 */


/**
 * Calculate the number of blocks allowed by width.
 *
 * This is used by the REAL status bar.
 *
 * The width passed here must be the width of that particular
 * status-container.
 *
 * It is intentionally independent from the preview-width policy.
 */
export function getMaxBlocksFromWidth(
  width,
  maxBlocks =
    configuredMaxBlocks(),
  blockFootprintPx =
    configuredFootprintPx(),
  minBlocks =
    configuredMinBlocks(),
) {
  const safeMin =
    Math.max(
      1,
      Math.floor(
        Number(minBlocks) || 1,
      ),
    );


  const safeMax =
    Math.max(
      safeMin,
      Math.floor(
        Number(maxBlocks) ||
          safeMin,
      ),
    );


  const footprint =
    Number(
      blockFootprintPx,
    );


  /*
   * If width cannot be measured,
   * use the configured maximum.
   */
  if (
    !Number.isFinite(width) ||
    width <= 0
  ) {
    return safeMax;
  }


  /*
   * Invalid footprint also falls back
   * to configured maximum.
   */
  if (
    !Number.isFinite(
      footprint,
    ) ||
    footprint <= 0
  ) {
    return safeMax;
  }


  const calculated =
    Math.floor(
      width /
        footprint,
    );


  /*
   * minBlocks is a hard lower bound.
   */
  return Math.max(
    safeMin,
    Math.min(
      calculated,
      safeMax,
    ),
  );
}


/**
 * DOM convenience wrapper.
 *
 * clientWidth includes padding.
 * Horizontal padding is removed so that the footprint
 * calculation uses the actual content width.
 */
export function getMaxBlocks(
  container,
) {
  const density =
    getStatusBarDensityConfig();


  if (!container) {
    return density.maxBlocks;
  }


  const style =
    typeof getComputedStyle ===
      "function"
      ? getComputedStyle(
          container,
        )
      : null;


  const paddingLeft =
    style
      ? parseFloat(
          style.paddingLeft ||
            "0",
        ) || 0
      : 0;


  const paddingRight =
    style
      ? parseFloat(
          style.paddingRight ||
            "0",
        ) || 0
      : 0;


  const usableWidth =
    Math.max(
      0,
      Number(
        container.clientWidth,
      ) -
        paddingLeft -
        paddingRight,
    );


  return getMaxBlocksFromWidth(
    usableWidth,
    density.maxBlocks,
    density.footprintPx,
    density.minBlocks,
  );
}


/**
 * @deprecated Frontend compression is deprecated.
 */
export function shouldCompress() {
  return configuredCompressEnabled();
}