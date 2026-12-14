/**
 * Entity admin service — CRUD + validation helpers.
 * No DOM. Injectable endpoints for tests.
 */

import {
  CHECK_TYPES,
  DEFAULT_MAX_AGE_MINUTES,
} from "../config/constants.js";
import { getAppConfig } from "../config/appConfig.js";

import { t } from "../i18n.js";
/**
 * Normalize API list response to a plain array.
 * Accepts either Array or { items: [] } / { data: [] }.
 */
export function normalizeList(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.items)) return payload.items;
  if (payload && Array.isArray(payload.data)) return payload.data;
  return [];
}

/**
 * Build a create/update payload from form values.
 * Strips empty strings to null for optional fields; coerces types.
 * @param {Record<string, any>} form
 * @param {{ isCreate?: boolean }} [opts]
 */
export function buildEntityPayload(form, opts = {}) {
  // console.log("[buildEntityPayload] form =", form);
  // console.log("[buildEntityPayload] interval =", form.interval);

  const checkType = form.check_type || "HTTP";
  const payload = {
    url: String(form.url || "").trim(),
    name: emptyToNull(form.name),
    description: emptyToNull(form.description),
    enabled: form.enabled === true || form.enabled === "true" || form.enabled === "on",
    check_enabled: coerceBool(form.check_enabled, true),
    notify_enabled: coerceBool(form.notify_enabled, true),
    dnd_exempt: coerceBool(form.dnd_exempt, false),
    check_type: checkType,
    interval: form.interval === "" || form.interval == null ? null : Number(form.interval),
    max_age_minutes: toInt(
      form.max_age_minutes,
      getAppConfig().default_max_age_minutes ?? DEFAULT_MAX_AGE_MINUTES
    ),
    group_id: form.group_id === "" || form.group_id == null
      ? null
      : Number(form.group_id),
    tags: emptyToNull(form.tags),
    criteria: emptyToNull(form.criteria),
    criteria_type: emptyToNull(form.criteria_type),
    icon_url: emptyToNull(form.icon_url),
    proxy_mode: form.proxy_mode || "off",
    proxy_id: form.proxy_mode === "custom" ? emptyToNull(form.proxy_id) : null,
  };

  if (!payload.url) {
    const err = new Error("URL is required");
    err.code = "VALIDATION";
    err.field = "url";
    throw err;
  }

  // url is not unique. Allow host:port / bare host / path-like targets.
  // Real schemes use "://" (http/https) or short scheme without dots (tcp:host).
  // "example.com:443" must NOT be treated as scheme "example.com".
  // DB / cache probes use postgresql:// and redis:// (see CHECK_TYPES PING/DOCKER/…).
  const ALLOWED_URL_SCHEMES = [
    "http",
    "https",
    "tcp",
    "ssl",
    "tls",
    "dns",
    "postgresql",
    "postgres",
    "redis",
    "rediss",
  ];
  const schemeMatch = payload.url.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/);
  const rawScheme = schemeMatch ? schemeMatch[1].toLowerCase() : "";
  const isRealScheme =
    payload.url.includes("://") ||
    (rawScheme && !rawScheme.includes(".") && ALLOWED_URL_SCHEMES.includes(rawScheme));
  if (isRealScheme) {
    try {
      const normalized = payload.url.includes("://")
        ? payload.url
        : payload.url.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*):/, "$1://");
      const u = new URL(normalized);
      const scheme = u.protocol.replace(":", "").toLowerCase();
      if (["http", "https"].includes(scheme) && !u.hostname) {
        const err = new Error("URL must include a host");
        err.code = "VALIDATION";
        err.field = "url";
        throw err;
      }
      if (!ALLOWED_URL_SCHEMES.includes(scheme)) {
        const err = new Error("Unsupported URL scheme");
        err.code = "VALIDATION";
        err.field = "url";
        throw err;
      }
      // Connection URIs should include a host (postgresql://user@host/db, redis://host:6379/0)
      if (["postgresql", "postgres", "redis", "rediss"].includes(scheme) && !u.hostname) {
        const err = new Error("URL must include a host");
        err.code = "VALIDATION";
        err.field = "url";
        throw err;
      }
    } catch (e) {
      if (e.code === "VALIDATION") throw e;
      // host:port and opaque targets already allowed above; only hard-fail real schemes
      if (payload.url.includes("://")) {
        const err = new Error("Invalid URL");
        err.code = "VALIDATION";
        err.field = "url";
        throw err;
      }
    }
  }

  if (!CHECK_TYPES.includes(payload.check_type)) {
    const err = new Error(t("check_type must be one of: {{types}}", { types: CHECK_TYPES.join(", ") }));
    err.code = "VALIDATION";
    err.field = "check_type";
    throw err;
  }

  if (payload.proxy_mode === "custom" && !payload.proxy_id) {
    const err = new Error("Select a proxy, or switch proxy mode to off/default");
    err.code = "VALIDATION";
    err.field = "proxy_id";
    throw err;
  }

  if (payload.check_type === "HTTP_TIMESTAMP") {
    const maxAgeMinutes = Number(payload.max_age_minutes);
    const interval = Number(payload.interval);
  
    if (!Number.isFinite(maxAgeMinutes) || maxAgeMinutes < 1) {
      const err = new Error(t("max_age_minutes must be >= 1 for HTTP_TIMESTAMP"));
      err.code = "VALIDATION";
      err.field = "max_age_minutes";
      throw err;
    }
  
    if (Number.isFinite(interval) && interval > 60 * maxAgeMinutes) {
      const err = new Error(
        t("interval must be <= max_age_minutes * 60 for HTTP_TIMESTAMP")
      );
      err.code = "VALIDATION";
      err.field = "interval";
      throw err;
    }
  }

  // console.log("[buildEntityPayload] payload =", payload);
  return payload;
}

function coerceBool(v, defaultValue = true) {
  if (v === undefined || v === null || v === "") return defaultValue;
  if (v === true || v === "true" || v === "on" || v === 1 || v === "1") return true;
  if (v === false || v === "false" || v === "off" || v === 0 || v === "0") return false;
  return defaultValue;
}

function emptyToNull(v) {
  if (v == null) return null;
  const s = String(v).trim();
  return s === "" ? null : s;
}

function toInt(v, fallback) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * @param {{ endpoints: ReturnType<import('../api/endpoints.js').createEndpoints> }} options
 */
export function createEntityService({ endpoints }) {
  if (!endpoints) throw new Error("[entityService] endpoints required");

  async function list(query, signal) {
    const raw = await endpoints.listEntities(query, signal);
    return normalizeList(raw);
  }

  async function get(id, signal) {
    return endpoints.getEntity(id, signal);
  }

  async function create(form, signal) {
    const body = buildEntityPayload(form, { isCreate: true });
    return endpoints.createEntity(body, signal);
  }

  async function update(id, form, signal) {
    const body = buildEntityPayload(form);
    return endpoints.updateEntity(id, body, signal);
  }

  async function patch(id, partial, signal) {
    return endpoints.patchEntity(id, partial, signal);
  }

  async function remove(id, signal) {
    return endpoints.deleteEntity(id, signal);
  }

  async function listGroups(signal) {
    const raw = await endpoints.listGroups(signal);
    return normalizeList(raw);
  }

  /**
   * Configured proxies (checkers.proxies) for the proxy_mode="custom"
   * picker. Reuses the same settings endpoint the Settings > Checkers
   * page reads/writes — proxies have no dedicated CRUD API of their own.
   */
  async function listDockerHosts(signal) {
    if (!endpoints.getSettings) return [];
    try {
      const tree = await endpoints.getSettings(signal);
      const hosts = tree?.checkers?.docker_hosts;
      return Array.isArray(hosts) ? hosts : [];
    } catch (e) {
      console.warn("[entityService] listDockerHosts failed", e);
      return [];
    }
  }

  /**
   * Replace checkers.docker_hosts (used when creating a host on-the-fly
   * from the DOCKER target form). Merges by id when possible.
   */
  async function saveDockerHosts(hosts, signal) {
    if (!endpoints.patchSettings) {
      throw new Error("patchSettings not available");
    }
    return endpoints.patchSettings(
      "checkers",
      { docker_hosts: hosts },
      signal,
    );
  }

  async function listProxies(signal) {
    if (!endpoints.getSettings) return [];
    try {
      const tree = await endpoints.getSettings(signal);
      const proxies = tree?.checkers?.proxies;
      return Array.isArray(proxies) ? proxies : [];
    } catch (e) {
      console.warn("[entityService] listProxies failed", e);
      return [];
    }
  }

  async function setControls(id, body, signal) {
    try {
      return await endpoints.patchEntityControls(id, body, signal);
    } catch (err) {
      if (err && (err.status === 404 || err.status === 501 || err.status === 405)) {
        err.controlsUnavailable = true;
      }
      throw err;
    }
  }

  return {
    list,
    get,
    create,
    update,
    patch,
    remove,
    listGroups,
    listProxies,
    listDockerHosts,
    saveDockerHosts,
    setControls,
    buildEntityPayload,
    normalizeList,
  };
}
