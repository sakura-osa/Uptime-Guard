/**
 * Group admin service — pure data + validation.
 */

import { t } from "../i18n.js";

export function normalizeList(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.items)) return payload.items;
  if (payload && Array.isArray(payload.data)) return payload.data;
  return [];
}

export function buildGroupPayload(form) {
  const name = String(form.name || "").trim();
  if (!name) {
    const err = new Error(t("Name is required"));
    err.code = "VALIDATION";
    err.field = "name";
    throw err;
  }
  return {
    name,
    is_enabled: coerceBool(form.is_enabled, true),
    check_enabled: coerceBool(form.check_enabled, true),
    notify_enabled: coerceBool(form.notify_enabled, true),
    dnd_exempt: coerceBool(form.dnd_exempt, false),
    description: emptyToNull(form.description),
    icon_url: emptyToNull(form.icon_url),
    tags: emptyToNull(form.tags),
  };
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

export function createGroupService({ endpoints }) {
  if (!endpoints) throw new Error("[groupService] endpoints required");

  async function list(query, signal) {
    const raw = await endpoints.listGroups(query || { admin: true }, signal);
    return normalizeList(raw);
  }

  async function get(id, signal) {
    return endpoints.getGroup(id, signal);
  }

  async function create(form, signal) {
    return endpoints.createGroup(buildGroupPayload(form), signal);
  }

  async function update(id, form, signal) {
    return endpoints.updateGroup(id, buildGroupPayload(form), signal);
  }

  async function patch(id, partial, signal) {
    return endpoints.patchGroup(id, partial, signal);
  }

  async function remove(id, signal) {
    return endpoints.deleteGroup(id, signal);
  }

  async function setAllControls(ids, body, signal) {
    try {
      return await endpoints.patchGroupsControls(ids, body, signal);
    } catch (err) {
      if (err && (err.status === 404 || err.status === 501 || err.status === 405)) {
        err.controlsUnavailable = true;
      }
      throw err;
    }
  }

  async function setControls(id, body, signal) {
    try {
      return await endpoints.patchGroupControls(id, body, signal);
    } catch (err) {
      if (err && (err.status === 404 || err.status === 501 || err.status === 405)) {
        err.controlsUnavailable = true;
      }
      throw err;
    }
  }

  const services = {
    list,
    get,
    create,
    update,
    patch,
    remove,
    setControls,
    setAllControls,
    buildGroupPayload,
    normalizeList,
  };
  
  // console.log("[groupService] service =", services);

  return services;
}
