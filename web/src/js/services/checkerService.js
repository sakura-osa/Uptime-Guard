/**
 * Checker related service.
 * Wraps /api/v1/checkers* endpoints.
 *
 */
import {
  CHECK_TYPES,
  DEFAULT_MAX_AGE_MINUTES,
} from "../config/constants.js";
import { createEndpoints } from "../api/endpoints.js";

export function createCheckerService({endpoints}) {
  // console.log("checker endpoints:", endpoints);
  // console.log("checkAll:", endpoints.checkAll);
  return {
    checkAll: (signal) => endpoints.checkAll(signal),
    // TODO: add more for checking a group or a single targets
    checkGroups: (ids, signal) => endpoints.checkGroups(ids, signal),
    checkTarget: (ids, signal) => endpoints.checkTargets(ids, signal),
  }
}