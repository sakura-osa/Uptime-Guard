/**
 * Settings / Config admin service.
 * Wraps /api/v1/config* endpoints.
 *
 * Notification schema (M2M):
 *   Create/Update: { name, template_ids[], channel_ids[], enabled }
 *   Out:           { id, name, enabled, templates[], channels[], ... }
 */

export function normalizeList(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload?.items) return payload.items;
  if (payload?.data) return payload.data;
  return [];
}

/**
 * Normalize notification for UI:
 *   template_ids / channel_ids always arrays of ints
 *   templates / channels kept for display names
 */
export function normalizeNotification(n) {
  if (!n || typeof n !== "object") return n;

  let template_ids = [];
  if (Array.isArray(n.template_ids) && n.template_ids.length) {
    template_ids = n.template_ids.map(Number).filter((x) => Number.isFinite(x));
  } else if (Array.isArray(n.templates) && n.templates.length) {
    template_ids = n.templates
      .map((t) => (t && typeof t === "object" ? Number(t.id) : Number(t)))
      .filter((x) => Number.isFinite(x));
  } else if (n.template_id != null && n.template_id !== "") {
    template_ids = [Number(n.template_id)];
  }

  let channel_ids = [];
  if (Array.isArray(n.channel_ids) && n.channel_ids.length) {
    channel_ids = n.channel_ids.map(Number).filter((x) => Number.isFinite(x));
  } else if (Array.isArray(n.channels) && n.channels.length) {
    channel_ids = n.channels
      .map((c) => (c && typeof c === "object" ? Number(c.id) : Number(c)))
      .filter((x) => Number.isFinite(x));
  } else if (n.channel_id != null && n.channel_id !== "") {
    channel_ids = [Number(n.channel_id)];
  }

  const templates = Array.isArray(n.templates) ? n.templates : [];
  const channels = Array.isArray(n.channels) ? n.channels : [];

  return {
    ...n,
    template_ids,
    channel_ids,
    templates,
    channels,
  };
}

export function createConfigService({ endpoints }) {
  if (!endpoints) throw new Error("[configService] endpoints required");

  return {
    getAppConfig: (signal) => endpoints.getAppConfig(signal),
    updateAppConfig: (config, signal) => endpoints.updateAppConfig(config, signal),
    getIntervals: (signal) => endpoints.getIntervals(signal),
    getPublicConfig: (signal) => endpoints.getPublicConfig(signal),
    getSettings: (signal) => endpoints.getSettings(signal),
    getCheckTypes: (signal) => endpoints.getCheckTypes(signal),
    patchSettings: (ns, body, signal, options) => endpoints.patchSettings(ns, body, signal, options),
    getUpdatesStatus: (signal) => endpoints.getUpdatesStatus(signal),
    checkUpdates: (options, signal) => endpoints.checkUpdates(options, signal),
    testDockerHost: (body, signal) => endpoints.testDockerHost(body, signal),
    getProxyUsage: (ids, signal) => endpoints.getProxyUsage(ids, signal),
    applyProxyChanges: (body, signal) => endpoints.applyProxyChanges(body, signal),
    seedExport: (signal) => endpoints.seedExport(signal),
    seedImport: (body, mode, signal) => endpoints.seedImport(body, mode, signal),

    listTemplates: async (signal) => normalizeList(await endpoints.listTemplates(signal)),
    createTemplate: (body, signal) => endpoints.createTemplate(body, signal),
    updateTemplate: (id, body, signal) => endpoints.updateTemplate(id, body, signal),
    deleteTemplate: (id, signal) => endpoints.deleteTemplate(id, signal),

    listChannels: async (signal) => normalizeList(await endpoints.listChannels(signal)),
    createChannel: (body, signal) => endpoints.createChannel(body, signal),
    updateChannel: (id, body, signal) => endpoints.updateChannel(id, body, signal),
    deleteChannel: (id, signal) => endpoints.deleteChannel(id, signal),

    listNotifications: async (signal) =>
      normalizeList(await endpoints.listNotifications(signal)).map(normalizeNotification),
    getNotification: async (id, signal) =>
      normalizeNotification(await endpoints.getNotification(id, signal)),
    createNotification: (body, signal) => endpoints.createNotification(body, signal),
    updateNotification: (id, body, signal) =>
      endpoints.updateNotification(id, body, signal),
    deleteNotification: (id, signal) => endpoints.deleteNotification(id, signal),

    exportConfig: (signal) => endpoints.exportConfig(signal),
    importConfig: (body, mode, signal) => endpoints.importConfig(body, mode, signal),
  };
}
