/**
 * Keeps the last good latency samples when a refresh fails or comes back empty.
 *
 * The latency batch is one request for all targets. If that single request fails (or returns nothing)
 * and the result replaces the previous rows, every sparkline switches to "No latency samples" at once
 * and stays blank until a later refresh succeeds. Samples do not vanish within a refresh period, so a
 * failed or empty refresh is treated as "no news": the previous rows are kept for a bounded number of
 * refreshes, after which the data is accepted as it is (so a genuinely empty window still shows up).
 */

/** Consecutive refreshes a FAILED latency request may be bridged with the previous samples. */
export const MAX_STALE_TICKS_ON_FAILURE = 5;

/**
 * Consecutive refreshes an EMPTY (but successful) response may be bridged. The sparkline windows are
 * hours wide, so a few minutes of staleness is negligible; a longer run of empty responses is
 * accepted as the real state.
 */
export const MAX_STALE_TICKS_ON_EMPTY = 5;

/**
 * @param {object|Map|null|undefined} rows latency rows keyed by entity id
 * @returns {boolean} true if at least one entity has at least one sample
 */
export function hasLatencySamples(rows) {
  if (!rows || typeof rows !== "object") return false;
  const values = rows instanceof Map ? rows.values() : Object.values(rows);
  for (const series of values) {
    if (Array.isArray(series) && series.length > 0) return true;
  }
  return false;
}

/**
 * @param {{
 *   previous: object|Map|null,
 *   incoming: object|Map|null,
 *   failed?: boolean,
 *   staleTicks?: number
 * }} args
 *   failed     - the latency request failed (incoming is then only an empty placeholder)
 *   staleTicks - how many refreshes in a row have already been bridged
 * @returns {{ rows: object|Map, staleTicks: number, kept: false|"failed"|"empty" }}
 *   kept - why the previous rows were kept, or false when `incoming` was accepted
 */
export function reconcileLatencyRows({ previous, incoming, failed = false, staleTicks = 0 }) {
  const previousHasSamples = hasLatencySamples(previous);

  if (failed) {
    if (previousHasSamples && staleTicks < MAX_STALE_TICKS_ON_FAILURE) {
      return { rows: previous, staleTicks: staleTicks + 1, kept: "failed" };
    }
    return { rows: incoming || {}, staleTicks: staleTicks + 1, kept: false };
  }

  if (!hasLatencySamples(incoming) && previousHasSamples && staleTicks < MAX_STALE_TICKS_ON_EMPTY) {
    return { rows: previous, staleTicks: staleTicks + 1, kept: "empty" };
  }

  return { rows: incoming || {}, staleTicks: 0, kept: false };
}
