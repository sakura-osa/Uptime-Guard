import { createStore } from "../state/store.js";

/**
 * endpoints.js
 *
 * Endpoint path helpers + typed wrappers around the API client.
 *
 * Keeps URL construction in one place.
 *
 * @param {ReturnType<import('./client.js').createApiClient>} client
 * @param {object} store
 */
export function createEndpoints(client, store) {
  return {
    // ------------------------------------------------------------------
    // System diagnostics
    // ------------------------------------------------------------------

    getSystemInfo(signal) {
      return client.get("/api/v1/system", { signal });
    },

    // ------------------------------------------------------------------
    // Stats
    // ------------------------------------------------------------------

    /**
     * Aggregated stats data for multiple entities.
     *
     * @param {number[]} entityIds
     * @param {string} startTime - ISO 8601 datetime
     * @param {string} endTime - ISO 8601 datetime
     * @param {AbortSignal} signal
     */
    getStatusBlocksBatch(
      entityIds,
      startTime,
      endTime,
      signal,
    ) {
      const params = new URLSearchParams({
        entity_ids: entityIds.join(","),
        start_time: startTime,
        end_time: endTime,
      });

      return client.get(
        `/api/v1/stats/batch?${params.toString()}`,
        { signal },
      );
    },

    /**
     * Get compressed status blocks for multiple entities.
     *
     * `timespan` is measured in hours.
     *
     * When `timespan` is omitted, it is read from:
     *
     *     store.getSvrConfig().timespan_hours
     *
     * Likewise, when `maxBlocks` is omitted, it is read from:
     *
     *     store.getSvrConfig().max_blocks
     *
     * Explicit arguments always take precedence.
     *
     * @param {number[]} entityIds
     * @param {number|undefined} timespan
     * @param {number|undefined} maxBlocks
     * @param {AbortSignal} signal
     */
    getStatusBlocksBatchTimespan(
      entityIds,
      timespan = undefined,
      maxBlocks = undefined,
      signal,
    ) {
      const params = new URLSearchParams({
        entity_ids: entityIds.join(","),
      });

      const svrConfig =
        typeof store?.getSvrConfig === "function"
          ? store.getSvrConfig() || {}
          : {};

      const resolvedTimespan =
        timespan != null
          ? timespan
          : svrConfig.timespan_hours;

      const resolvedMaxBlocks =
        maxBlocks != null
          ? maxBlocks
          : svrConfig.max_blocks;

      if (resolvedTimespan != null) {
        params.set(
          "timespan",
          String(resolvedTimespan),
        );
      }

      if (resolvedMaxBlocks != null) {
        params.set(
          "max_blocks",
          String(resolvedMaxBlocks),
        );
      }

      return client.get(
        `/api/v1/stats/batch/timespan?${params.toString()}`,
        { signal },
      );
    },

    /**
     * Get latency time-series data for multiple entities.
     *
     * IMPORTANT:
     * This is a separate data source from the status blocks.
     *
     * API:
     *
     *   GET /api/v1/stats/latency/batch/timespan
     *
     * Example:
     *
     *   /api/v1/stats/latency/batch/timespan
     *     ?entity_ids=11
     *     &timespan=24
     *
     * @param {number[]} entityIds
     * @param {number} timespan - hours
     * @param {AbortSignal} [signal]
     */
    getLatencySeriesBatchTimespan(
      entityIds,
      timespan,
      signal,
    ) {
      const ids = Array.isArray(entityIds)
        ? entityIds.join(",")
        : String(entityIds);

      const params = new URLSearchParams({
        entity_ids: ids,
        timespan: String(timespan),
      });

      return client.get(
        `/api/v1/stats/latency/batch/timespan?${params.toString()}`,
        { signal },
      );
    },

    /**
     * Reports module: uptime % per bucket, batched across entities, at an
     * explicitly chosen granularity — distinct from the dashboard's
     * getLatencySeriesBatchTimespan above, which auto-picks minute/hour/
     * day from a rolling timespan window instead of an absolute range.
     *
     * API: GET /api/v1/stats/availability/batch
     *
     * @param {number[]|number} entityIds
     * @param {string} startTime - ISO 8601
     * @param {string} endTime - ISO 8601
     * @param {"minute"|"hour"|"day"|"month"|"year"} granularity
     * @param {AbortSignal} [signal]
     */
    getAvailabilitySeriesBatch(
      entityIds,
      startTime,
      endTime,
      granularity,
      signal,
    ) {
      const ids = Array.isArray(entityIds)
        ? entityIds.join(",")
        : String(entityIds);

      const params = new URLSearchParams({
        entity_ids: ids,
        start_time: startTime,
        end_time: endTime,
        granularity,
      });

      return client.get(
        `/api/v1/stats/availability/batch?${params.toString()}`,
        { signal },
      );
    },

    /**
     * Reports module: long-range latency series (avg/max/last per
     * bucket), batched across entities, at an explicitly chosen
     * granularity.
     *
     * API: GET /api/v1/stats/latency/history/batch
     *
     * @param {number[]|number} entityIds
     * @param {string} startTime - ISO 8601
     * @param {string} endTime - ISO 8601
     * @param {"minute"|"hour"|"day"|"month"|"year"} granularity
     * @param {AbortSignal} [signal]
     */
    getLatencyHistorySeriesBatch(
      entityIds,
      startTime,
      endTime,
      granularity,
      signal,
    ) {
      const ids = Array.isArray(entityIds)
        ? entityIds.join(",")
        : String(entityIds);

      const params = new URLSearchParams({
        entity_ids: ids,
        start_time: startTime,
        end_time: endTime,
        granularity,
      });

      return client.get(
        `/api/v1/stats/latency/history/batch?${params.toString()}`,
        { signal },
      );
    },
    /**
     * Precise Abnormal / Maintenance / Paused intervals for Reports charts
     * and summaries.
     *
     * Abnormal is in the server's default set because a bucket counter
     * can't answer "how long was it down" or "how long was the worst
     * outage" — count × interval is only an estimate, and wrong for any
     * entity whose interval changed during the window.
     *
     * @param {number[]|number} entityIds
     * @param {string} startTime
     * @param {string} endTime
     * @param {number[]} [statuses] - status codes to return; omit for the
     *   server default. An empty array is rejected by the server rather
     *   than silently widened back to the default, so it is treated as
     *   "omitted" here and simply not sent.
     * @param {AbortSignal} [signal]
     */
    getStatusSegmentsBatch(entityIds, startTime, endTime, statuses, signal) {
      const ids = Array.isArray(entityIds)
        ? entityIds.join(",")
        : String(entityIds);
      const params = new URLSearchParams({
        entity_ids: ids,
        start_time: startTime,
        end_time: endTime,
      });
      if (Array.isArray(statuses) && statuses.length) {
        params.set("statuses", statuses.join(","));
      }
      return client.get(
        `/api/v1/stats/status-segments/batch?${params.toString()}`,
        { signal },
      );
    },

    /**
     * Configured retention, in days, for the tables the Reports page reads.
     *
     * Needed because the page mixes two sources with different retention:
     * bucketed counters (stat_daily, years) and precise status intervals
     * (entity_status_segment, months). A long report window is fully
     * covered by the former and only partially by the latter, and the
     * numbers are env-tunable, so the page has to ask rather than assume.
     */
    getReportRetention(signal) {
      return client.get("/api/v1/stats/retention", { signal });
    },

    /**
     * Durable Change Detection events for the Reports change-history tab.
     */
    getChangeHistoryBatch(entityIds, startTime, endTime, granularity, signal) {
      const ids = Array.isArray(entityIds)
        ? entityIds.join(",")
        : String(entityIds);
      const params = new URLSearchParams({
        entity_ids: ids,
        start_time: startTime,
        end_time: endTime,
        granularity,
      });
      return client.get(
        `/api/v1/stats/changes/batch?${params.toString()}`,
        { signal },
      );
    },

    // ------------------------------------------------------------------
    // Notification events (send / suppress / fail log)
    // ------------------------------------------------------------------

    /**
     * @param {{
     *   entity_id?: number,
     *   target?: string,
     *   incident_id?: string,
     *   status?: string,
     *   event_type?: string,
     *   reason_class?: "blocked" | "throttled",
     *   hours?: number,
     *   limit?: number,
     *   offset?: number,
     * }} [query]
     * @param {AbortSignal} [signal]
     */
    listNotificationEvents(query = {}, signal) {
      const params = new URLSearchParams();
      if (query.entity_id != null && query.entity_id !== "") {
        params.set("entity_id", String(query.entity_id));
      }
      if (query.target) params.set("target", String(query.target));
      if (query.incident_id) params.set("incident_id", String(query.incident_id));
      if (query.status) params.set("status", String(query.status));
      if (query.event_type) params.set("event_type", String(query.event_type));
      if (query.reason_class) params.set("reason_class", String(query.reason_class));
      if (query.hours != null && query.hours !== "") params.set("hours", String(query.hours));
      if (query.sort) params.set("sort", String(query.sort));
      if (query.order) params.set("order", String(query.order));
      if (query.limit != null) params.set("limit", String(query.limit));
      if (query.offset != null) params.set("offset", String(query.offset));
      const qs = params.toString();
      return client.get(
        `/api/v1/notification-events${qs ? `?${qs}` : ""}`,
        { signal },
      );
    },

    /**
     * Counts of notification events created in the last `hours` (dashboard Alerts card).
     * @param {{ hours?: number }} [query]
     * @param {AbortSignal} [signal]
     */
    getNotificationEventsSummary(query = {}, signal) {
      const params = new URLSearchParams();
      if (query.hours != null) params.set("hours", String(query.hours));
      const qs = params.toString();
      return client.get(
        `/api/v1/notification-events/summary${qs ? `?${qs}` : ""}`,
        { signal },
      );
    },

    getNotificationEvent(id, signal) {
      return client.get(
        `/api/v1/notification-events/${encodeURIComponent(id)}`,
        { signal },
      );
    },

    /**
     * @param {{
     *   ids?: number[],
     *   older_than_days?: number,
     * }} query
     * @param {AbortSignal} [signal]
     */
    deleteNotificationEvents(query = {}, signal) {
      const params = new URLSearchParams();
      if (Array.isArray(query.ids) && query.ids.length) {
        for (const id of query.ids) params.append("ids", String(id));
      }
      if (query.older_than_days != null) {
        params.set("older_than_days", String(query.older_than_days));
      }
      const qs = params.toString();
      return client.delete(
        `/api/v1/notification-events${qs ? `?${qs}` : ""}`,
        { signal },
      );
    },

    // ------------------------------------------------------------------
    // Runtime configuration
    // ------------------------------------------------------------------

    /**
     * Server interval / timespan / maintenance config.
     *
     * Expected response:
     *
     * {
     *   interval: 120,
     *   timespan_hours: 24,
     *   max_blocks: 144,
     *   ...
     * }
     */
    getIntervals(signal) {
      return client.get(
        "/api/v1/config/intervals",
        { signal },
      );
    },

    // ------------------------------------------------------------------
    // Entities
    // ------------------------------------------------------------------

    /**
     * Full groups tree with entities.
     */
    getEntitiesTree(signal) {
      return client.get(
        "/api/v1/entities/tree",
        { signal },
      );
    },

    /**
     * History blocks for a single entity.
     */
    getEntityHistory(entityIds, signal) {
      return client
        .get(
          `/api/v1/entities/${encodeURIComponent(
            entityIds,
          )}/history_in_hours`,
          { signal },
        )
        .then((res) => res?.[0] || {});
    },

    /**
     * History blocks for multiple entities.
     */
    getEntityHistories(entityIds, signal) {
      const ids = Array.isArray(entityIds)
        ? entityIds
        : [entityIds];

      return client.get(
        `/api/v1/entities/${encodeURIComponent(
          ids.join(","),
        )}/history_in_hours`,
        { signal },
      );
    },

    // ------------------------------------------------------------------
    // Entity CRUD
    // ------------------------------------------------------------------

    listEntities(query = {}, signal) {
      const params = new URLSearchParams();

      if (
        query.group_id != null &&
        query.group_id !== ""
      ) {
        params.set(
          "group_id",
          String(query.group_id),
        );
      }

      if (
        query.enabled === true ||
        query.enabled === false
      ) {
        params.set(
          "enabled",
          String(query.enabled),
        );
      }

      if (
        query.check_enabled === true ||
        query.check_enabled === false
      ) {
        params.set(
          "check_enabled",
          String(query.check_enabled),
        );
      }

      if (
        query.notify_enabled === true ||
        query.notify_enabled === false
      ) {
        params.set(
          "notify_enabled",
          String(query.notify_enabled),
        );
      }

      if (query.check_type) {
        params.set(
          "check_type",
          query.check_type,
        );
      }

      if (query.q) {
        params.set("q", query.q);
      }

      const qs = params.toString();

      return client.get(
        `/api/v1/entities${qs ? `?${qs}` : ""}`,
        { signal },
      );
    },

    getEntity(id, signal) {
      return client.get(
        `/api/v1/entities/${encodeURIComponent(id)}`,
        { signal },
      );
    },

    createEntity(body, signal) {
      return client.post(
        "/api/v1/entities",
        body,
        { signal },
      );
    },

    updateEntity(id, body, signal) {
      return client.put(
        `/api/v1/entities/${encodeURIComponent(id)}`,
        body,
        { signal },
      );
    },

    patchEntity(id, body, signal) {
      return client.patch(
        `/api/v1/entities/${encodeURIComponent(id)}`,
        body,
        { signal },
      );
    },

    deleteEntity(id, signal) {
      return client.delete(
        `/api/v1/entities/${encodeURIComponent(id)}`,
        { signal },
      );
    },

    patchEntityControls(id, body, signal) {
      return client.patch(
        `/api/v1/entities/${encodeURIComponent(
          id,
        )}/controls`,
        body,
        { signal },
      );
    },

    // ------------------------------------------------------------------
    // Groups
    // ------------------------------------------------------------------

    listGroups(query = {}, signal) {
      const params = new URLSearchParams();

      if (query.admin) {
        params.set("admin", "true");
      }

      if (
        query.is_enabled === true ||
        query.is_enabled === false
      ) {
        params.set(
          "is_enabled",
          String(query.is_enabled),
        );
      }

      if (
        query.check_enabled === true ||
        query.check_enabled === false
      ) {
        params.set(
          "check_enabled",
          String(query.check_enabled),
        );
      }

      if (
        query.notify_enabled === true ||
        query.notify_enabled === false
      ) {
        params.set(
          "notify_enabled",
          String(query.notify_enabled),
        );
      }

      if (query.q) {
        params.set("q", query.q);
      }

      const qs = params.toString();

      return client.get(
        `/api/v1/groups${qs ? `?${qs}` : ""}`,
        { signal },
      );
    },

    getGroup(id, signal) {
      return client.get(
        `/api/v1/groups/${encodeURIComponent(id)}`,
        { signal },
      );
    },

    createGroup(body, signal) {
      return client.post(
        "/api/v1/groups",
        body,
        { signal },
      );
    },

    updateGroup(id, body, signal) {
      return client.put(
        `/api/v1/groups/${encodeURIComponent(id)}`,
        body,
        { signal },
      );
    },

    patchGroup(id, body, signal) {
      return client.patch(
        `/api/v1/groups/${encodeURIComponent(id)}`,
        body,
        { signal },
      );
    },

    deleteGroup(id, signal) {
      return client.delete(
        `/api/v1/groups/${encodeURIComponent(id)}`,
        { signal },
      );
    },

    patchGroupControls(id, body, signal) {
      return client.patch(
        `/api/v1/groups/${encodeURIComponent(
          id,
        )}/controls`,
        body,
        { signal },
      );
    },

    patchGroupsControls(ids, body, signal) {
      return client.patch(
        `/api/v1/groups/${encodeURIComponent(
          ids,
        )}/new_controls`,
        body,
        { signal },
      );
    },

    // ------------------------------------------------------------------
    // Settings / Config
    // ------------------------------------------------------------------

    getAppConfig(signal) {
      return client.get(
        "/api/v1/config",
        { signal },
      );
    },

    updateAppConfig(config, signal) {
      return client.put(
        "/api/v1/config",
        { config },
        { signal },
      );
    },

    listTemplates(signal) {
      return client.get(
        "/api/v1/config/templates",
        { signal },
      );
    },

    createTemplate(body, signal) {
      return client.post(
        "/api/v1/config/templates",
        body,
        { signal },
      );
    },

    updateTemplate(id, body, signal) {
      return client.put(
        `/api/v1/config/templates/${encodeURIComponent(id)}`,
        body,
        { signal },
      );
    },

    deleteTemplate(id, signal) {
      return client.delete(
        `/api/v1/config/templates/${encodeURIComponent(id)}`,
        { signal },
      );
    },

    listChannels(signal) {
      return client.get(
        "/api/v1/config/channels",
        { signal },
      );
    },

    createChannel(body, signal) {
      return client.post(
        "/api/v1/config/channels",
        body,
        { signal },
      );
    },

    updateChannel(id, body, signal) {
      return client.put(
        `/api/v1/config/channels/${encodeURIComponent(id)}`,
        body,
        { signal },
      );
    },

    deleteChannel(id, signal) {
      return client.delete(
        `/api/v1/config/channels/${encodeURIComponent(id)}`,
        { signal },
      );
    },

    listNotifications(signal) {
      return client.get(
        "/api/v1/config/notifications",
        { signal },
      );
    },

    getNotification(id, signal) {
      return client.get(
        `/api/v1/config/notifications/${encodeURIComponent(id)}`,
        { signal },
      );
    },

    createNotification(body, signal) {
      return client.post(
        "/api/v1/config/notifications",
        body,
        { signal },
      );
    },

    updateNotification(id, body, signal) {
      return client.put(
        `/api/v1/config/notifications/${encodeURIComponent(id)}`,
        body,
        { signal },
      );
    },

    deleteNotification(id, signal) {
      return client.delete(
        `/api/v1/config/notifications/${encodeURIComponent(id)}`,
        { signal },
      );
    },

    getPublicConfig(signal) {
      return client.get(
        "/api/v1/config/public",
        { signal },
      );
    },

    getSettings(signal) {
      return client.get(
        "/api/v1/config/settings",
        { signal },
      );
    },

    /** Supported check types: [{ value, description }]. */
    getCheckTypes(signal) {
      return client.get(
        "/api/v1/config/check-types",
        { signal },
      );
    },

    /**
     * @param {string} namespace
     * @param {object} body
     * @param {AbortSignal} [signal]
     * @param {{ expectedGeneration?: number }} [options] refuse (409 stale_generation) when the settings changed
     */
    patchSettings(namespace, body, signal, options = {}) {
      const gen = options.expectedGeneration;
      const q = gen == null ? "" : `?expected_generation=${encodeURIComponent(gen)}`;
      return client.patch(
        `/api/v1/config/settings/${encodeURIComponent(namespace)}${q}`,
        body,
        { signal },
      );
    },

    getProxyUsage(ids, signal) {
      const query = Array.isArray(ids) && ids.length
        ? `?ids=${encodeURIComponent(ids.join(","))}`
        : "";
      return client.get(`/api/v1/config/proxies/usage${query}`, { signal });
    },

    applyProxyChanges(body, signal) {
      return client.post("/api/v1/config/settings/checkers/proxies/apply-changes", body, { signal });
    },

    testDockerHost(body, signal) {
      return client.post("/api/v1/config/docker-hosts/test", body || {}, { signal });
    },

    seedExport(signal) {
      return client.get(
        "/api/v1/config/seed/export",
        { signal },
      );
    },

    seedImport(body, mode = "merge", signal) {
      const q =
        `?mode=${encodeURIComponent(mode || "merge")}`;

      return client.post(
        `/api/v1/config/seed/import${q}`,
        body || {},
        { signal },
      );
    },

    exportConfig(signal) {
      return client.get(
        "/api/v1/config/seed/export",
        { signal },
      );
    },

    importConfig(body, mode = "merge", signal) {
      const q =
        `?mode=${encodeURIComponent(mode || "merge")}`;

      return client.post(
        `/api/v1/config/seed/import${q}`,
        body || {},
        { signal },
      );
    },

    // ------------------------------------------------------------------
    // Updates (release check; upgrade is phase 2)
    // ------------------------------------------------------------------

    getUpdatesStatus(signal) {
      return client.get("/api/v1/updates/status", { signal });
    },

    checkUpdates(options = {}, signal) {
      const force = options.force !== false;
      const source = options.source || "manual";
      const q = `?force=${force ? "true" : "false"}&source=${encodeURIComponent(source)}`;
      return client.get(`/api/v1/updates/check${q}`, { signal });
    },

    // ------------------------------------------------------------------
    // Checks
    // ------------------------------------------------------------------

    checkAll(signal) {
      return client.get(
        "/api/v1/checkers/all",
        { signal },
      );
    },

    checkTargets(ids, signal) {
      return client.get(
        `/api/v1/checkers/${encodeURIComponent(ids)}`,
        { signal },
      );
    },

    checkGroups(ids, signal) {
      return client.get(
        `/api/v1/checkers/${encodeURIComponent(ids)}/group`,
        { signal },
      );
    },
  };
}
