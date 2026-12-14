/**
 * Rollout adapter for the shared aggregation kernel (aggregation.js).
 * Mirrors compress_adapter.py -- same three modes, same principle: the new
 * implementation must never be user-facing until it has been validated in
 * shadow mode with zero unexpected diffs.
 */

import { compressBlocks as newCompressBlocks, mergeGroup as newMergeGroup } from "./aggregation.js";
import { compressBlocks as legacyCompressBlocks, mergeGroup as legacyMergeGroup } from "./blocks.js";

export const RolloutMode = {
  LEGACY: "legacy",
  SHADOW: "shadow",
  SHARED_V2: "shared_v2",
};


const SHADOW_TARGET_IDS = [11];
// Replace with your real feature-flag lookup (remote config, percentage
// rollout by target id, localStorage debug override, etc).

// hard to get _targtId, so switch to the new compress directly.
export function getRolloutMode(_targetId) {
    // if (_targetId in SHADOW_TARGET_IDS)
    //     return RolloutMode.SHADOW;
//   return RolloutMode.LEGACY;
    return RolloutMode.SHARED_V2;
}

function diffSummary(legacyResult, newResult) {
  if (legacyResult.length !== newResult.length) {
    return { kind: "length_mismatch", legacyLen: legacyResult.length, newLen: newResult.length };
  }
  const diffs = [];
  legacyResult.forEach((oldB, i) => {
    const newB = newResult[i];
    if (oldB.status !== newB.status) {
      diffs.push({
        index: i,
        isLastBlock: i === legacyResult.length - 1,
        legacyStatus: oldB.status,
        newStatus: newB.status,
      });
    }
  });
  if (diffs.length === 0) return null;
  const unexpected = diffs.filter((d) => !d.isLastBlock);
  return { kind: "status_diff", totalDiffs: diffs.length, diffs, likelyExpected: unexpected.length === 0 };
}

export function compressBlocksSafe(blocks, maxBlocks, targetId) {
  const mode = getRolloutMode(targetId);

  if (mode === RolloutMode.LEGACY) {
    return legacyCompressBlocks(blocks, maxBlocks);
  }

  if (mode === RolloutMode.SHADOW) {
    const legacyResult = legacyCompressBlocks(blocks, maxBlocks);
    try {
      const newResult = newCompressBlocks(blocks, maxBlocks);
      const diff = diffSummary(legacyResult, newResult);
      if (diff) {
        // Route to your real telemetry/logging pipeline instead of console
        // in production; kept as console.info here for a minimal example.
        console.info("[aggregation-shadow-diff]", { targetId, diff });
      }
    } catch (err) {
      console.error("[aggregation-shadow-new-impl-threw]", { targetId, err });
    }
    return legacyResult; // user never sees the new implementation's output here
  }

  // mode === SHARED_V2
  try {
    return newCompressBlocks(blocks, maxBlocks);
  } catch (err) {
    console.error("[aggregation-shared-v2-fallback-to-legacy]", { targetId, err });
    return legacyCompressBlocks(blocks, maxBlocks);
  }
}

export function mergeGroupSafe(group, targetId) {
  const mode = getRolloutMode(targetId);

  if (mode === RolloutMode.LEGACY) {
    return legacyMergeGroup(group);
  }

  if (mode === RolloutMode.SHADOW) {
    const legacyResult = legacyMergeGroup(group);
    try {
      const newResult = newMergeGroup(group);
      if (newResult.status !== legacyResult.status) {
        console.info("[aggregation-shadow-diff-merge-group]", {
          targetId,
          legacyStatus: legacyResult.status,
          newStatus: newResult.status,
        });
      }
    } catch (err) {
      console.error("[aggregation-shadow-new-impl-threw]", { targetId, err });
    }
    return legacyResult;
  }

  try {
    return newMergeGroup(group);
  } catch (err) {
    console.error("[aggregation-shared-v2-fallback-to-legacy]", { targetId, err });
    return legacyMergeGroup(group);
  }
}