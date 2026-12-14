/**
 * Maps the structured errors of the schedule APIs ({"detail": {"code": ...}}) to localized messages.
 * The backend never sends text meant for people, only stable codes (design 6.2 / 8.2).
 */
import { t } from "../i18n.js";

/**
 * @param {unknown} err an Error from the API client (status + detail) or anything else
 * @returns {string}
 */
export function describeScheduleError(err) {
  const detail = /** @type {any} */ (err)?.detail;
  const code = detail && typeof detail === "object" ? detail.code : undefined;
  switch (code) {
    case "stale_generation":
      return t("Settings were changed elsewhere. Reload the page to see the latest, then apply your change again.");
    case "rules_required_when_enabled":
      return t("At least one rule is required while this is enabled. Add a rule or turn it off.");
    case "cron_syntax_invalid":
      return t("Invalid Cron expression.");
    case "cron_value_invalid":
      return t("A Cron field value is out of range.");
    case "cron_never_fires":
      return t("This Cron expression never fires.");
    case "cron_too_frequent":
      return t("Triggers must be at least {{count}} minutes apart.", { count: detail.min_interval_minutes ?? 1 });
    case "duration_invalid":
      return t("Duration must be a whole number of minutes.");
    case "duration_too_long":
      return t("Duration is too long (maximum {{max}} minutes).", { max: detail.max ?? 10080 });
    case "window_schedule_invalid":
      return t("The time window is not valid.");
    case "rules_too_many":
      return t("Too many rules (maximum {{max}}).", { max: detail.max ?? 50 });
    case "rule_type_invalid":
    case "rule_field_unknown":
    case "rule_id_invalid":
    case "rule_id_duplicate":
      return t("A rule is not valid.");
    default:
      return /** @type {any} */ (err)?.message || t("Save failed");
  }
}

/** @param {unknown} err */
export function isStaleGeneration(err) {
  const e = /** @type {any} */ (err);
  return e?.status === 409 && e?.detail?.code === "stale_generation";
}
