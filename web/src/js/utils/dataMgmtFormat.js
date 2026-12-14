/**
 * Pure presentation helpers for the Data tab: formatting, and the translation of the API's stable codes
 * (statuses, triggers, warnings, errors) into UI text. Every visible string goes through t() with a literal
 * key, so `npm run i18n:extract` and the i18n lint can see it.
 */
import { getLanguage, t } from "../i18n.js";
import { describeScheduleError } from "./scheduleErrors.js";

// ---- numbers and time -----------------------------------------------------------------------------------
const UNITS = ["B", "KB", "MB", "GB", "TB"]; // i18n-ignore

export function formatBytes(n) {
  let v = Number(n);
  if (!Number.isFinite(v) || v < 0) return "-";
  let i = 0;
  while (v >= 1024 && i < UNITS.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${i === 0 ? v : v.toFixed(v >= 100 ? 0 : 1)} ${UNITS[i]}`;
}

export function formatTime(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  try {
    return d.toLocaleString(getLanguage() || undefined, { hour12: false });
  } catch {
    return d.toLocaleString();
  }
}

/** Seconds between two ISO timestamps as a short string; "-" when either is missing. */
export function formatDuration(startIso, endIso) {
  if (!startIso || !endIso) return "-";
  const s = Math.round((new Date(endIso) - new Date(startIso)) / 1000);
  if (!Number.isFinite(s) || s < 0) return "-";
  if (s < 60) return `${s}s`; // i18n-ignore
  return `${Math.floor(s / 60)}m ${s % 60}s`; // i18n-ignore
}

// ---- backups ------------------------------------------------------------------------------------------------
export function backupStatusLabel(status) {
  switch (status) {
    case "completed": return t("Completed");
    case "incomplete": return t("Incomplete");
    case "corrupt": return t("Corrupt");
    default: return t("Unknown");
  }
}

export function backupStatusBadge(status) {
  return { completed: "badge-success", incomplete: "badge-warning", corrupt: "badge-error" }[status] || "badge-ghost";
}

export function checksumLabel(checksum) {
  switch (checksum) {
    case "ok": return t("Checksum verified");
    case "mismatch": return t("Checksum mismatch");
    default: return t("Not verified yet");
  }
}

export function triggerLabel(trigger) {
  switch (trigger) {
    case "cli": return t("Command line");
    case "manual": return t("Manual");
    case "scheduled": return t("Scheduled");
    case "pre-restore": return t("Before restore");
    case "migrate": return t("Migration");
    default: return t("Unknown");
  }
}

/** Why a backup is not "completed" (problems[] of the API). */
export function problemLabel(code) {
  switch (code) {
    case "manifest_missing": return t("The manifest is missing: the backup was interrupted or is very old.");
    case "manifest_invalid": return t("The manifest cannot be read.");
    case "size_mismatch": return t("The file size does not match the manifest.");
    case "checksum_mismatch": return t("The checksum does not match the manifest.");
    default: return code;
  }
}

// ---- tasks --------------------------------------------------------------------------------------------------
export function taskTypeLabel(type) {
  switch (type) {
    case "backup": return t("Backup");
    case "delete": return t("Delete backup");
    case "seed_export": return t("Export seed data");
    case "restore": return t("Restore backup");
    case "cleanup": return t("Retention cleanup");
    default: return type;
  }
}

export function taskStatusLabel(status) {
  switch (status) {
    case "queued": return t("Queued");
    case "running": return t("Running");
    case "validating": return t("Validating");
    case "completed": return t("Completed");
    case "failed": return t("Failed");
    case "finished": return t("Finished");
    case "skipped_misfire": return t("Skipped (too late)");
    case "cancelled": return t("Cancelled");
    default: return status;
  }
}

export function taskStatusBadge(status) {
  return (
    { completed: "badge-success", failed: "badge-error", running: "badge-info", validating: "badge-info", queued: "badge-ghost", cancelled: "badge-ghost" }[status] || "badge-ghost"
  );
}

export function taskStageLabel(stage) {
  switch (stage) {
    case "queued": return t("Waiting for the worker");
    case "starting": return t("Starting");
    case "quiesce": return t("Waiting for the application to go idle");
    case "dumping": return t("Writing the backup");
    case "seed": return t("Exporting seed data");
    case "post_restore_validation": return t("Validating after restore");
    case "restore_started": return t("Restoring schema");
    case "pre_restore_backup": return t("Protective backup");
    case "drain": return t("Draining application sessions");
    case "maintenance_enabled": return t("Enabling maintenance");
    case "preflight": return t("Checking the backup");
    case "cleanup": return t("Removing old backups");
    case "validating": return t("Checking the new backup");
    case "done": return t("Done");
    case "cancelled": return t("Cancelled");
    default: return stage || "-";
  }
}

export const ACTIVE_TASK_STATUSES = ["queued", "running", "validating"];

// ---- warnings and errors ----------------------------------------------------------------------------------
export function warningLabel(code, fallback = "", extra = {}) {
  const ctx = extra && typeof extra === "object" ? extra : {};
  switch (code) {
    case "backup_dir_missing": return t("The backup directory is not mounted into the application.");
    case "no_backup": return t("There is no completed backup yet.");
    case "stale_backup": return t("The latest completed backup is older than the configured limit.");
    case "incomplete_present": return t("Incomplete dump files exist (interrupted or very old backups). You can delete them.");
    case "corrupt_present": return t("Some backups failed integrity checks.");
    case "audit_unwritable": return t("The audit log is not writable, so downloads are refused.");
    case "worker_unavailable": return t("The data-management worker is not running: new backups cannot start.");
    case "env_not_included": return t("Backups contain the database schema only, not the .env file. Keep a copy of .env separately.");
    case "core_api_unauthenticated": return t("Only data management is protected by the token; the rest of the API is open.");
    case "no_seed": return t("No seed data has been exported to the server yet.");
    case "schedule_paused": return t("Scheduled backups are paused after repeated failures. Fix the cause and save the policy again.");
    case "schedule_overrun": return t("A scheduled run took more than 80% of the time between triggers. Increase the interval or reduce the work.");
    case "high_frequency": return t("A schedule fires more often than every 60 minutes. Each run is a heavy database operation.");
    case "schedule_migrated": return t("The old backup interval could not be converted exactly and was set to daily 02:00. Please check it.");
    case "triggers_coalesced": {
      const missed = Number(ctx.missed ?? ctx.count);
      const job = ctx.job ? String(ctx.job) : "";
      if (Number.isFinite(missed) && missed > 0 && job) {
        return t("{{count}} missed {{job}} trigger(s) were merged into one run. Scheduled work may have run less often than planned.", {
          count: missed,
          job,
        });
      }
      if (Number.isFinite(missed) && missed > 0) {
        return t("{{count}} missed schedule trigger(s) were merged into one run. Scheduled work may have run less often than planned.", {
          count: missed,
        });
      }
      return t("Missed schedule triggers were merged into one run. Scheduled work may have run less often than planned.");
    }
    case "latest_backup_without_seed": return t("The latest schema backup has no companion seed data.");
    default: return fallback || code;
  }
}

export function warningBadge(severity) {
  return { error: "badge-error", warning: "badge-warning", info: "badge-info" }[severity] || "badge-ghost";
}

/** API error codes + the failure codes tasks record (error_code). */
export function errorLabel(code) {
  switch (code) {
    case "module_disabled": return t("Data management is switched off on the server (no admin token is configured).");
    case "network": return t("The server cannot be reached.");
    case "unauthorized": return t("The admin token is missing or wrong.");
    case "too_many_attempts": return t("Too many failed attempts. Wait a moment and try again.");
    case "backup_not_found": return t("That backup no longer exists.");
    case "backup_not_downloadable": return t("Only completed backups can be downloaded.");
    case "download_truncated": return t("Download incomplete: the file was cut off before it finished.");
    case "seed_not_found": return t("No such seed data.");
    case "seed_attached": return t("This seed belongs to a schema backup; delete the backup to remove both.");
    case "seed_unwritable": return t("Cannot write seed data to the backup directory. Check that the backup volume is mounted and writable by the API process.");
    case "seed_export_failed": return t("Failed to export seed data.");
    case "seed_invalid": return t("Seed file is not valid JSON.");
    case "seed_import_failed": return t("Seed import failed.");
    case "insufficient_disk": return t("Not enough free disk space for a safe restore.");
    case "restore_inconsistent": return t("Restore finished with possible inconsistency; recovery is required.");
    case "restore_failed": return t("Restore failed; the database was not changed.");
    case "pre_restore_backup_failed": return t("Protective backup before restore failed.");
    case "backup_newer_than_app": return t("This backup is from a newer application version.");
    case "backup_not_restorable": return t("Only completed backups can be restored.");
    case "confirm_mismatch": return t("Confirmation phrase does not match.");
    case "restore_disabled": return t("Restore is disabled on this server.");
    case "audit_unavailable": return t("Downloads are disabled while the audit log cannot be written.");
    case "verify_busy": return t("Another verification is running. Try again shortly.");
    case "maintenance_owned_by_task": return t("Maintenance was set by a data operation and cannot be changed here.");
    case "state_unwritable": return t("The state directory is not writable.");
    case "system_maintenance": return t("The system is in maintenance; changes are temporarily refused.");
    case "worker_unavailable": return t("The data-management worker is not running.");
    case "queue_full": return t("Too many tasks are waiting. Try again in a moment.");
    case "confirmation_mismatch": return t("The confirmation text does not match the backup id.");
    case "task_not_found": return t("That task no longer exists.");
    case "not_cancellable": return t("Only a task that has not started can be cancelled.");
    case "dump_failed": return t("The backup tool failed. See the task log for details.");
    case "verify_failed": return t("The new backup failed its checksum check.");
    case "publish_failed": return t("The backup was not published as a complete backup.");
    case "tool_missing": return t("The backup tool is not available in the worker.");
    case "timeout": return t("The backup took too long and was stopped.");
    case "worker_stopped": return t("The worker was stopped while the task was running.");
    case "worker_lost": return t("The worker stopped while the task was running.");
    case "system_locked": return t("A restore or another write lock is in effect.");
    case "psql_missing": return t("psql is not available in the worker.");
    case "database_unreachable": return t("The database could not be reached.");
    case "quiesce_timeout": return t("The application did not go idle in time.");
    case "backup_in_use": return t("Another task is using this backup.");
    case "delete_failed": return t("The backup files could not be removed.");
    case "unknown_task_type": return t("The task type is not supported.");
    case "backup_corrupt": return t("The backup failed its integrity check.");
    case "seed_delete_failed": return t("The seed file could not be removed.");
    case "admin_token_not_configured": return t("Admin protection is required but no admin token is configured on the server.");
    case "idempotency_key_required": return t("The request is missing its idempotency key.");
    case "range_not_satisfiable": return t("The requested byte range is not valid.");
    case "internal_error": return t("The worker hit an unexpected error.");
    default: return "";
  }
}

/** Text for any error object: translated by code, else the server's message, else a generic line. */
export function describeError(err) {
  // Cron / schedule validation errors carry parameters (min_interval_minutes, ...): reuse the shared messages.
  if (err && err.detail && /^(cron_|duration_|rule)/.test(err.code || "")) return describeScheduleError(err);
  const known = errorLabel(err && err.code);
  if (known) return known;
  if (err && /^http_\d+$/.test(err.code || "")) return t("Request failed (HTTP {{status}}).", { status: err.status });
  return (err && err.message) || t("Something went wrong.");
}

/** Audit actions the log shows. */
export function auditActionLabel(action) {
  switch (action) {
    case "backup.request": return t("Backup requested");
    case "backup.create": return t("Backup created");
    case "backup.scheduled": return t("Scheduled backup");
    case "backup.download": return t("Backup downloaded");
    case "backup.verify": return t("Backup verified");
    case "backup.delete.request": return t("Deletion requested");
    case "backup.delete": return t("Backup deleted");
    case "backup.restore": return t("Restore");
    case "backup.cleanup": return t("Retention cleanup");
    case "seed.export": return t("Seed exported");
    case "seed.import": return t("Seed imported");
    case "seed.download": return t("Seed downloaded");
    case "seed.delete.request": return t("Seed deletion requested");
    case "seed.delete": return t("Seed deleted");
    case "policy.edit": return t("Policy changed");
    case "task.cancel": return t("Task cancelled");
    case "maintenance.enable": return t("Maintenance switched on");
    case "maintenance.disable": return t("Maintenance switched off");
    case "auth.failed": return t("Sign-in failed");
    default: return action;
  }
}

/** Audit results (the `result` field). */
export function auditResultLabel(result) {
  switch (result) {
    case "ok": return t("Succeeded");
    case "queued": return t("Queued");
    case "started": return t("Started");
    case "failed": return t("Failed");
    case "denied": return t("Denied");
    case "mismatch": return t("Checksum mismatch");
    case undefined:
    case null:
    case "": return "-";
    default: return result;
  }
}
