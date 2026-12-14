/**
 * Data-management service: one method per API call, nothing else (no DOM, no state).
 */

const enc = encodeURIComponent;

/** A fresh key per user action: the server returns the same task when the same key is sent twice. */
export function newIdempotencyKey(cryptoImpl = globalThis.crypto) {
  if (cryptoImpl && typeof cryptoImpl.randomUUID === "function") return cryptoImpl.randomUUID();
  const bytes = new Uint8Array(16);
  if (cryptoImpl && cryptoImpl.getRandomValues) cryptoImpl.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** @param {{client: ReturnType<import("../api/dataMgmtClient.js").createDataMgmtClient>}} deps */
export function createDataMgmtService({ client }) {
  return {
    overview: (signal) => client.json("/overview", { signal }),
    listBackups: (query, signal) => client.json("/backups", { query, signal }),
    getBackup: (id, signal) => client.json(`/backups/${enc(id)}`, { signal }),
    verifyBackup: (id, signal) => client.json(`/backups/${enc(id)}/verify`, { method: "POST", signal }),
    downloadBackup: (id, signal) => client.blob(`/backups/${enc(id)}/download`, { signal }),
    backupDownloadTicket: (id, signal) =>
      client.json(`/backups/${enc(id)}/download-ticket`, { method: "POST", signal }),
    backupDownloadUrl: (id, ticket) =>
      client.ticketDownloadUrl(`/backups/${enc(id)}/download`, ticket),


    createBackup: ({ note, quiesce, include_seed }, key, signal) =>
      client.json("/backups", {
        method: "POST",
        body: {
          note: note || null,
          quiesce: Boolean(quiesce),
          include_seed: Boolean(include_seed),
        },
        headers: { "Idempotency-Key": key },
        signal,
      }),

    listSeeds: (query, signal) => client.json("/seeds", { query, signal }),
    exportSeedToServer: (key, signal) =>
      client.json("/seeds/export", {
        method: "POST",
        headers: { "Idempotency-Key": key },
        signal,
      }),
    downloadSeed: (id, signal) => client.blob(`/seeds/${enc(id)}/download`, { signal }),
    seedDownloadTicket: (id, signal) =>
      client.json(`/seeds/${enc(id)}/download-ticket`, { method: "POST", signal }),
    seedDownloadUrl: (id, ticket) =>
      client.ticketDownloadUrl(`/seeds/${enc(id)}/download`, ticket),

    importSeedFromServer: (id, mode = "merge", signal) =>
      client.json(`/seeds/${enc(id)}/import`, {
        method: "POST",
        query: { mode },
        signal,
      }),
    importSeedBody: (body, mode = "merge", signal) =>
      client.json("/api/v1/config/seed/import", { method: "POST", body, query: { mode }, signal, core: true }),
    deleteSeed: (id, key, signal) =>
      client.json(`/seeds/${enc(id)}`, {
        method: "DELETE",
        headers: { "Idempotency-Key": key },
        signal,
      }),
    deleteBackup: (id, key, signal) =>
      client.json(`/backups/${enc(id)}`, {
        method: "DELETE",
        query: { confirm: id },
        headers: { "Idempotency-Key": key },
        signal,
      }),

    listTasks: (query, signal) => client.json("/tasks", { query, signal }),
    getTask: (id, signal) => client.json(`/tasks/${enc(id)}`, { signal }),
    cancelTask: (id, signal) => client.json(`/tasks/${enc(id)}/cancel`, { method: "POST", signal }),

    auditEvents: (query, signal) => client.json("/audit-events", { query, signal }),

    state: (signal) => client.json("/state", { signal }),
    setMaintenance: (enabled, note, signal) =>
      client.json("/state/maintenance", { method: "POST", body: { enabled, note: note || null }, signal }),

    restoreBackup: (id, { confirm, note }, key, signal) =>
      client.json(`/backups/${enc(id)}/restore`, {
        method: "POST",
        body: { confirm, note: note || null },
        headers: { "Idempotency-Key": key },
        signal,
      }),

    getPolicy: (signal) => client.json("/policy", { signal }),
    putPolicy: (body, signal) => client.json("/policy", { method: "PUT", body, signal }),
    previewSchedule: (cron, signal) => client.json("/schedule/preview", { method: "POST", body: { cron }, signal }),
    retentionPreview: (signal) => client.json("/policy/retention-preview", { signal }),
    runCleanup: (key, signal) =>
      client.json("/policy/cleanup", {
        method: "POST",
        headers: { "Idempotency-Key": key },
        signal,
      }),
  };
}
