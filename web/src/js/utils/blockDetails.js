/**
 * Turns a block's raw, free-text `message` (plus its already-structured
 * numeric fields) into a short list of labeled details — used by the
 * target-details hover icon in AggregateRow.js.
 *
 * Two sources, always combined:
 *   1. Structured fields already on the block (latency_last_ms,
 *      latency_max_ms, response_time_ms, time, event_time) — no parsing
 *      needed, these are numbers/timestamps straight from the backend.
 *   2. Check-type-specific regex rules (config/constants.js's
 *      CHECK_TYPE_DETAIL_RULES) run against the raw message text, for
 *      the things that only exist as prose today (cert expiry, DNS
 *      answer, diff size, etc.).
 *
 * A rule that doesn't match contributes nothing — this never throws,
 * so an unexpected/未适配 message format just falls back to showing
 * the raw message on its own (see buildBlockDetailTooltip).
 */

import { t } from "../i18n.js";
import { CHECK_TYPE_DETAIL_RULES, STATUS } from "../config/constants.js";
import { formatShanghaiTime } from "./time.js";

function runRules(message, rules) {
  if (!message || !Array.isArray(rules) || !rules.length) return [];

  const out = [];
  const seenLabels = new Set();

  for (const rule of rules) {
    if (!(rule?.regex instanceof RegExp)) continue;

    // Same-label rules are treated as ordered alternatives — e.g.
    // HTTP_STATUS tries the "got X" phrasing before a looser fallback —
    // once one has matched, later rules for that same label are skipped
    // rather than appended as a confusing second line.
    if (seenLabels.has(rule.label)) continue;

    let match;
    try {
      match = rule.regex.exec(message);
    } catch {
      continue;
    }
    if (!match) continue;

    const raw = match[1] ?? match[0];
    if (raw == null) continue;

    let value;
    try {
      value =
        typeof rule.format === "function"
          ? rule.format(String(raw).trim(), match)
          : String(raw).trim();
    } catch {
      value = String(raw).trim();
    }

    if (value != null && value !== "") {
      out.push({ key: rule.key || rule.label, label: rule.label, value });
      seenLabels.add(rule.label);
    }
  }
  return out;
}

/**
 * @param {string} checkType
 * @param {object|null} block - a single status block (typically the
 *   latest one — see services/dataService.js's getLatest())
 * @returns {{ key: string, label: string, value: string }[]}
 */
export function extractBlockDetails(checkType, block) {
  if (!block) return [];

  const type = String(checkType || "HTTP").toUpperCase();
  const message = typeof block.message === "string" ? block.message.trim() : "";

  const details = [];

  // Labeled distinctly from "Latency" in the dedicated latency sparkline
  // (see LatencySparkline.js / the dedicated stats latency API) — this is
  // just whatever this one status block happened to record, not the
  // authoritative latency series AggregateRow.js is explicitly told never
  // to derive from blocks. Different purpose, different label.
  const latencyLast = Number(block.latency_last_ms);
  if (Number.isFinite(latencyLast)) {
    details.push({
      key: "latency_last",
      label: t("Last check latency"),
      value: `${Math.round(latencyLast)} ms`,
    });
  }

  const latencyMax = Number(block.latency_max_ms);
  if (Number.isFinite(latencyMax) && latencyMax !== latencyLast) {
    details.push({
      key: "latency_max",
      label: t("Max latency (this window)"),
      value: `${Math.round(latencyMax)} ms`,
    });
  }

  const responseTime = Number(block.response_time_ms);
  if (Number.isFinite(responseTime) && responseTime !== latencyLast) {
    details.push({
      key: "response_time",
      label: t("Response time"),
      value: `${Math.round(responseTime)} ms`,
    });
  }

  // Window end / last-checked anchor on the compressed status block (not the
  // status-priority representative time — that is Status event time below).
  if (block.time) {
    details.push({
      key: "last_checked",
      label: t("Last checked"),
      value: formatShanghaiTime(block.time),
    });
  }

  details.push(...runRules(message, CHECK_TYPE_DETAIL_RULES[type]));

  // Status event time: timestamp of the status-priority representative sample
  // (drives status + message). Useful for Abnormal / Change Detected / etc.
  // Hidden for Normal — largely redundant with Last checked and easy to confuse
  // with last-check latency timing.
  const statusNum = Number(block.status);
  const isNormal = statusNum === STATUS.NORMAL;
  if (block.event_time && !isNormal) {
    details.push({
      key: "event_time",
      label: t("Status event time"),
      value: formatShanghaiTime(block.event_time),
    });
  }

  return details;
}

/**
 * Plain-text tooltip body: structured details first (one per line), then
 * the raw message as a fallback/full-context line so nothing is ever
 * silently lost if a rule doesn't match.
 *
 * @param {string} checkType
 * @param {object|null} block
 * @returns {string} empty string if there's nothing to show at all
 */
export function buildBlockDetailTooltip(checkType, block) {
  const details = extractBlockDetails(checkType, block);
  const lines = details.map((d) => `${t(d.label, {}, d.label)}: ${d.value}`);

  const message = typeof block?.message === "string" ? block.message.trim() : "";
  if (message) {
    let msg = t(message, {}, message);
    if (msg === message) {
      const m = message.match(/^(\[[^\]]*\]\s*-\s*)([\s\S]+)$/);
      if (m) {
        let rest = m[2].trim();
        const tr = t(rest, {}, rest);
        if (tr !== rest) {
          rest = tr;
        } else {
          // "Reachable (HTTP 204, 1.11s)" / "Proxy: not supported..."
          rest = rest.replace(/^Reachable\b/, t("Reachable"));
          rest = rest.replace(/^Proxy:\s*not supported for\s+(\S+)/, (_, x) => t("Proxy: not supported for {{type}}", { type: x }));
          rest = rest.replace(/^Proxy unavailable \(connection failed or timed out\)/, t("Proxy unavailable (connection failed or timed out)"));
        }
        const labelMatch = m[1].match(/\[\s*[^\]]*\s+([A-Za-z][^\]]*)\s*\]/);
        if (labelMatch) {
          const label = labelMatch[1].trim();
          msg = `${m[1].replace(label, t(label, {}, label))}${rest}`;
        } else {
          msg = `${m[1]}${rest}`;
        }
      } else {
        msg = message
          .replace(/^Reachable\b/, t("Reachable"))
          .replace(/^Proxy:\s*not supported for\s+(\S+)/, (_, x) => t("Proxy: not supported for {{type}}", { type: x }));
      }
    }
    lines.push(lines.length ? `— ${msg}` : msg);
  }

  return lines.join("\n");
}
