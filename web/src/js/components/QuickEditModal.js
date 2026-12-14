/**
 * QuickEditModal.js
 *
 * In-dashboard edit modal for a single target (entity) or group.
 *
 * This is a trimmed copy of the admin.html entity-modal / group-modal
 * forms (see js/admin/entitiesApp.js, js/admin/groupsApp.js) — same
 * field names, same validation (via entityService/groupService's
 * buildEntityPayload/buildGroupPayload), so a save here behaves
 * identically to saving in the Targets/Groups admin panel.
 *
 * Design:
 * - DOM is injected into document.body once, lazily, on first use.
 * - entityService / groupService are the SAME shared service modules
 *   used by admin.html — no separate API surface to keep in sync.
 * - No table, no filters, no sorting — just "open, edit one row, save".
 */

import { escapeHTML } from "../utils/html.js";
import { t } from "../i18n.js";
import {
  CHECK_TYPES,
  getCheckTypeLabel,
  CRITERIA_TYPES,
  CRITERIA_TYPE_CHECK,
  CHECK_TYPE_CRITERIA_TYPES,
  MAX_AGE_CHECK_TYPES,
  CHECK_TYPE_CRITERIA_PLACEHOLDER,
  CHECK_TYPE_DEFAULT_CRITERIA_TYPE,
  DEFAULT_MAX_AGE_MINUTES,
  PROXY_CAPABLE_CHECK_TYPES,
  CHECK_TYPE_BADGE,
} from "../config/constants.js";

function proxyDisplayName(proxy) {
  const url = String(proxy?.url || "").trim();
  try {
    return new URL(url).host || url || String(proxy?.id || "Unnamed proxy");
  } catch (_) {
    return url || String(proxy?.id || "Unnamed proxy");
  }
}

const ENTITY_DIALOG_ID = "qe-entity-modal";
const GROUP_DIALOG_ID = "qe-group-modal";

function el(id) {
  return typeof document !== "undefined" ? document.getElementById(id) : null;
}

function entityDialogHtml() {
  // Accordion sections: Check type → Identity → Check → Schedule & controls → Advanced
  return `
    <dialog id="${ENTITY_DIALOG_ID}" class="modal">
      <div class="modal-box max-w-md w-11/12 p-0 flex flex-col max-h-[min(90vh,40rem)]">
        <h2 id="qe-modal-title" class="text-title font-semibold px-4 pt-4 pb-2 shrink-0">${t("Edit Target")}</h2>
        <form id="qe-entity-form" class="flex flex-col flex-1 min-h-0" novalidate>
          <div class="flex-1 overflow-y-auto px-4 pb-3 flex flex-col gap-2">

            <!-- 1. Check type -->
            <div class="collapse collapse-arrow border border-base-200 rounded-lg bg-base-100">
              <input type="checkbox" checked aria-label="${t("Check type")}" />
              <div class="collapse-title min-h-0 py-3 text-body font-semibold">${t("Check type")}</div>
              <div class="collapse-content px-3 pb-3">
                <div class="flex flex-col gap-2">
                  <label class="form-control flex flex-col gap-1">
                    <span class="label py-0"><span class="text-caption">${t("Check type")} <span class="text-error">*</span></span></span>
                    <select name="check_type" id="qe-form-check-type" class="select select-bordered select-sm w-full"></select>
                  </label>
                  <p id="qe-check-type-desc" class="text-caption text-muted"></p>
                </div>
              </div>
            </div>

            <!-- 2. Identity -->
            <div class="collapse collapse-arrow border border-base-200 rounded-lg bg-base-100">
              <input type="checkbox" checked aria-label="${t("Identity")}" />
              <div class="collapse-title min-h-0 py-3 text-body font-semibold">${t("Identity")}</div>
              <div class="collapse-content px-3 pb-3">
                <div class="flex flex-col gap-2">
                  <label class="form-control flex flex-col gap-1">
                    <span class="label py-0"><span class="text-caption">${t("Name")}</span></span>
                    <input name="name" type="text" class="input input-bordered input-sm w-full" />
                  </label>
                  <label class="form-control flex flex-col gap-1">
                    <span class="label py-0"><span class="text-caption">${t("Group")}</span></span>
                    <select name="group_id" id="qe-form-group-id" class="select select-bordered select-sm w-full">
                      <option value="">${t("— No group —")}</option>
                    </select>
                  </label>
                  <label class="form-control flex flex-col gap-1">
                    <span class="label py-0"><span class="text-caption">${t("Description")}</span></span>
                    <textarea name="description" rows="2" class="textarea textarea-bordered textarea-sm w-full"></textarea>
                  </label>
                  <label class="form-control flex flex-col gap-1">
                    <span class="label py-0"><span class="text-caption">${t("Tags")}</span></span>
                    <input name="tags" type="text" placeholder="${t("comma,separated")}" class="input input-bordered input-sm w-full" />
                  </label>
                </div>
              </div>
            </div>

            <!-- 3. Check (type-specific target fields) -->
            <div id="qe-sec-check" class="collapse collapse-arrow border border-base-200 rounded-lg bg-base-100">
              <input type="checkbox" checked aria-label="${t("Check")}" />
              <div class="collapse-title min-h-0 py-3 text-body font-semibold">${t("Check")}</div>
              <div class="collapse-content px-3 pb-3">
                <div class="flex flex-col gap-2">

                  <!-- Shared target field (URL / host / connection URI). Hidden for DOCKER. -->
                  <div id="qe-field-target">
                    <label class="form-control flex flex-col gap-1">
                      <span class="label py-0">
                        <span class="text-caption" data-url-label>${t("URL")}</span>
                        <span class="text-error">*</span>
                      </span>
                      <input name="url" id="qe-form-url" type="text" inputmode="url" autocomplete="off"
                        placeholder="${t("https://… or host:port")}" class="input input-bordered input-sm w-full" />
                    </label>
                  </div>

                  <!-- DOCKER: server + container (container stored in url on save) -->
                  <div id="qe-field-docker" class="hidden grid gap-2">
                    <label class="form-control flex flex-col gap-1">
                      <span class="label py-0"><span class="text-caption">${t("Docker server")} <span class="text-error">*</span></span></span>
                      <select id="qe-form-docker-host" class="select select-bordered select-sm w-full"></select>
                    </label>
                    <div id="qe-docker-new-host" class="hidden rounded-lg border border-base-200 p-2 grid gap-2 sm:grid-cols-2">
                      <label class="form-control flex flex-col gap-1 sm:col-span-2">
                        <span class="label py-0"><span class="text-caption">${t("Name")}</span></span>
                        <input id="qe-docker-new-name" type="text" class="input input-bordered input-sm w-full" placeholder="prod-docker" />
                      </label>
                      <label class="form-control flex flex-col gap-1">
                        <span class="label py-0"><span class="text-caption">${t("Connection type")}</span></span>
                        <select id="qe-docker-new-type" class="select select-bordered select-sm w-full">
                          <option value="socket">socket</option>
                          <option value="tcp">tcp</option>
                          <option value="http">http</option>
                          <option value="https">https</option>
                        </select>
                      </label>
                      <label class="form-control flex flex-col gap-1">
                        <span class="label py-0"><span class="text-caption">${t("Endpoint")}</span></span>
                        <input id="qe-docker-new-endpoint" type="text" class="input input-bordered input-sm w-full font-mono"
                          placeholder="${t("/var/run/docker.sock or http://192.0.2.1:2375")}" />
                      </label>
                      <div class="sm:col-span-2 flex flex-wrap gap-2 justify-end">
                        <button type="button" id="qe-docker-new-cancel" class="btn btn-ghost btn-sm">${t("Cancel")}</button>
                        <button type="button" id="qe-docker-new-save" class="btn btn-primary btn-sm">${t("Save Docker server")}</button>
                      </div>
                      <p class="sm:col-span-2 text-caption text-muted">${t("Saved to Settings → Checkers → Docker hosts for reuse.")}</p>
                    </div>
                    <label class="form-control flex flex-col gap-1">
                      <span class="label py-0"><span class="text-caption">${t("Container name / ID")} <span class="text-error">*</span></span></span>
                      <input id="qe-form-container" type="text" autocomplete="off"
                        placeholder="${t("my-nginx or a1b2c3d4e5f6")}" class="input input-bordered input-sm w-full font-mono" />
                    </label>
                    <label class="label cursor-pointer justify-start gap-2 py-0">
                      <input id="qe-docker-expect-running" type="checkbox" class="checkbox checkbox-sm" checked />
                      <span class="text-caption">${t("Require container running")}</span>
                    </label>
                  </div>

                  <div id="qe-field-max-age" class="hidden">
                    <label class="form-control flex flex-col gap-1">
                      <span class="label py-0"><span class="text-caption">${t("Max age (minutes)")}</span></span>
                      <input name="max_age_minutes" type="number" min="1" class="input input-bordered input-sm w-full" />
                    </label>
                  </div>

                  <div id="qe-field-criteria" class="hidden grid gap-2">
                    <label class="form-control flex flex-col gap-1">
                      <span class="label py-0"><span class="text-caption">${t("Criteria type")}</span></span>
                      <select name="criteria_type" id="qe-form-criteria-type" class="select select-bordered select-sm w-full"></select>
                    </label>
                    <label class="form-control flex flex-col gap-1">
                      <span class="label py-0"><span class="text-caption">${t("Criteria")}</span></span>
                      <textarea name="criteria" rows="3" class="textarea textarea-bordered textarea-sm w-full text-caption"
                        placeholder="${t("JSON criteria")}"></textarea>
                    </label>
                  </div>

                  <div id="qe-field-proxy" class="hidden">
                    <label class="form-control flex flex-col gap-1">
                      <span class="label py-0"><span class="text-caption">${t("Proxy")}</span></span>
                      <select name="proxy_id" id="qe-form-proxy" class="select select-bordered select-sm w-full"></select>
                    </label>
                  </div>
                </div>
              </div>
            </div>

            <!-- 4. Schedule & controls -->
            <div class="collapse collapse-arrow border border-base-200 rounded-lg bg-base-100">
              <input type="checkbox" checked aria-label="${t("Schedule & controls")}" />
              <div class="collapse-title min-h-0 py-3 text-body font-semibold">${t("Schedule & controls")}</div>
              <div class="collapse-content px-3 pb-3">
                <div class="flex flex-col gap-2">
                  <label class="form-control flex flex-col gap-1">
                    <span class="label py-0"><span class="text-caption">${t("Check interval (sec)")}</span></span>
                    <input name="interval" type="number" min="10" step="5" class="input input-bordered input-sm w-full" />
                  </label>
                  <label class="label cursor-pointer justify-start gap-3 py-1">
                    <input name="enabled" type="checkbox" class="toggle toggle-sm" checked />
                    <span class="text-body">${t("Active (visible on dashboard)")}</span>
                  </label>
                  <label class="label cursor-pointer justify-start gap-3 py-1">
                    <input name="check_enabled" type="checkbox" class="toggle toggle-sm" checked />
                    <span class="text-body">${t("Check enabled")}</span>
                  </label>
                  <label class="label cursor-pointer justify-start gap-3 py-1">
                    <input name="notify_enabled" type="checkbox" class="toggle toggle-sm" checked />
                    <span class="text-body">${t("Notify enabled")}</span>
                  </label>
                  <label class="label cursor-pointer justify-start gap-3 py-1">
                    <input name="dnd_exempt" type="checkbox" class="toggle toggle-sm toggle-accent" />
                    <span class="text-body">${t("DND exempt (may notify during global DND)")}</span>
                  </label>
                </div>
              </div>
            </div>

            <!-- 5. Advanced (optional) -->
            <div class="collapse collapse-arrow border border-base-200 rounded-lg bg-base-100">
              <input type="checkbox" aria-label="${t("Advanced")}" />
              <div class="collapse-title min-h-0 py-3 text-body font-semibold flex items-center gap-2">
                <span>${t("Advanced")}</span>
                <span class="badge badge-ghost badge-sm font-normal normal-case opacity-70">${t("optional")}</span>
              </div>
              <div class="collapse-content px-3 pb-3">
                <div class="flex flex-col gap-2">
                  <label class="form-control flex flex-col gap-1">
                    <span class="label py-0"><span class="text-caption">${t("Icon URL")}</span></span>
                    <input name="icon_url" type="url" class="input input-bordered input-sm w-full" />
                  </label>
                </div>
              </div>
            </div>

          </div>

          <div class="modal-action shrink-0 border-t border-base-200 bg-base-100 px-4 py-3 mt-0 sticky bottom-0">
            <button type="button" id="qe-btn-delete" class="btn btn-ghost btn-sm text-error hidden mr-auto">${t("Delete")}</button>
            <button type="button" id="qe-btn-clone" class="btn btn-ghost btn-sm hidden">${t("Clone")}</button>
            <button type="button" id="qe-btn-cancel" class="btn btn-ghost btn-sm">${t("Cancel")}</button>
            <button type="submit" id="qe-btn-save" class="btn btn-primary btn-sm">${t("Save")}</button>
          </div>
        </form>
      </div>
      <form method="dialog" class="modal-backdrop"><button>${t("Close")}</button></form>
    </dialog>
  `;
}

function groupDialogHtml() {
  return `
    <dialog id="${GROUP_DIALOG_ID}" class="modal">
      <div class="modal-box max-w-md">
        <h2 id="qe-group-modal-title" class="text-title font-semibold mb-3">${t("Edit Group")}</h2>
        <form id="qe-group-form" class="flex flex-col gap-3">
          <label class="form-control flex flex-col gap-1 mb-2">
            <span class="label py-0 mb-1"><span class="text-caption">${t("Name")} <span class="text-error">*</span></span></span>
            <input name="name" required type="text" class="input input-bordered input-sm w-full mt-1" />
          </label>
          <label class="form-control flex flex-col gap-1 mb-2">
            <span class="label py-0 mb-1"><span class="text-caption">${t("Description")}</span></span>
            <textarea name="description" rows="2" class="textarea textarea-bordered textarea-sm w-full"></textarea>
          </label>
          <label class="label cursor-pointer justify-start gap-3 py-1">
            <input name="is_enabled" type="checkbox" class="toggle toggle-sm " checked />
            <span class="text-body">${t("Active (visible on dashboard)")}</span>
          </label>
          <label class="label cursor-pointer justify-start gap-3 py-1">
            <input name="check_enabled" type="checkbox" class="toggle toggle-sm " checked />
            <span class="text-body">${t("Check enabled")}</span>
          </label>
          <label class="label cursor-pointer justify-start gap-3 py-1">
            <input name="notify_enabled" type="checkbox" class="toggle toggle-sm " checked />
            <span class="text-body">${t("Notify enabled")}</span>
          </label>
          <label class="label cursor-pointer justify-start gap-3 py-1">
            <input name="dnd_exempt" type="checkbox" class="toggle toggle-sm  toggle-accent" />
            <span class="text-body">${t("DND exempt")}</span>
          </label>
          <label class="form-control flex flex-col gap-1 mb-2">
            <span class="label py-0 mb-1"><span class="text-caption">${t("Tags")}</span></span>
            <input name="tags" type="text" placeholder="${t("comma,separated")}" class="input input-bordered input-sm w-full mt-1" />
          </label>
          <label class="form-control flex flex-col gap-1 mb-2">
            <span class="label py-0 mb-1"><span class="text-caption">${t("Icon URL")}</span></span>
            <input name="icon_url" type="url" class="input input-bordered input-sm w-full mt-1" />
          </label>
          <div class="modal-action mt-1">
            <button type="button" id="qe-btn-group-delete" class="btn btn-ghost btn-sm text-error hidden mr-auto">${t("Delete")}</button>
            <button type="button" id="qe-btn-group-clone" class="btn btn-ghost btn-sm hidden">${t("Clone")}</button>
            <button type="button" id="qe-btn-group-cancel" class="btn btn-ghost btn-sm">${t("Cancel")}</button>
            <button type="submit" id="qe-btn-group-save" class="btn btn-primary btn-sm">${t("Save")}</button>
          </div>
        </form>
      </div>
      <form method="dialog" class="modal-backdrop"><button>${t("Close")}</button></form>
    </dialog>
  `;
}

function flagOn(v) {
  return v === true || v === "true" || v === 1 || v === "1";
}

function setField(form, name, value) {
  const input = form.querySelector(`[name="${name}"]`);
  if (!input) return;
  if (input.type === "checkbox") {
    input.checked = !!value;
  } else {
    input.value = value == null ? "" : String(value);
  }
}

/**
 * @param {{
 *   entityService: ReturnType<import('../services/entityService.js').createEntityService>,
 *   groupService: ReturnType<import('../services/groupService.js').createGroupService>,
 *   toast: (msg: string, type?: string) => void,
 *   onSaved: () => void,
 * }} deps
 */
export function createQuickEditModal({ entityService, groupService, toast, onSaved }) {
  let editingEntity = null;
  let editingGroup = null;
  let groupOptionsLoaded = false;
  let pendingGroupSelection = false;

  let entityFormBound = false;
  let groupFormBound = false;

  function ensureInjected() {
    if (typeof document === "undefined") return;
    if (!el(ENTITY_DIALOG_ID)) {
      document.body.insertAdjacentHTML("beforeend", entityDialogHtml());
      populateEntityStaticOptions();
      if (!entityFormBound) {
        bindEntityForm();
        entityFormBound = true;
      }
    }
    if (!el(GROUP_DIALOG_ID)) {
      document.body.insertAdjacentHTML("beforeend", groupDialogHtml());
      if (!groupFormBound) {
        bindGroupForm();
        groupFormBound = true;
      }
    }
  }

  // Rebuild dialog shell on language change so labels pick up new catalogue.
  if (typeof window !== "undefined") {
    window.addEventListener("ug:languagechange", () => {
      const ed = el(ENTITY_DIALOG_ID);
      const gd = el(GROUP_DIALOG_ID);
      if (ed && typeof ed.open === "boolean" && ed.open) return; // don't tear down while open
      if (gd && typeof gd.open === "boolean" && gd.open) return;
      ed?.remove();
      gd?.remove();
      entityFormBound = false;
      groupFormBound = false;
      groupOptionsLoaded = false;
    });
  }

  function populateEntityStaticOptions() {
    const typeSel = el("qe-form-check-type");
    if (typeSel) {
      typeSel.innerHTML = CHECK_TYPES.map(
        (ct) => `<option value="${ct}">${escapeHTML(getCheckTypeLabel(ct))}</option>`
      ).join("");
    }
    // criteria_type options are filled per check_type (see populateCriteriaTypeOptions)
    populateCriteriaTypeOptions("HTTP");
  }

  /**
   * Fill criteria_type <select> with only types valid for this check_type.
   * Hides the select's parent row when the check type has no criteria_type choices.
   */
  function populateCriteriaTypeOptions(checkType, preferred) {
    const criteriaSel = el("qe-form-criteria-type");
    if (!criteriaSel) return;
    const allowed = CHECK_TYPE_CRITERIA_TYPES[checkType] || [];
    const wrap = criteriaSel.closest("label") || criteriaSel.parentElement;
    const showType = allowed.length > 0;
    if (wrap) wrap.classList.toggle("hidden", !showType);

    if (!showType) {
      criteriaSel.innerHTML = `<option value="">${t("— Select —")}</option>`;
      criteriaSel.value = "";
      return;
    }

    const prev = preferred != null ? preferred : criteriaSel.value;
    criteriaSel.innerHTML =
      (allowed.length > 1
        ? `<option value="">${t("— Select —")}</option>`
        : "") +
      allowed.map((ct) => `<option value="${ct}">${ct}</option>`).join("");

    const pick =
      prev && allowed.includes(prev)
        ? prev
        : CHECK_TYPE_DEFAULT_CRITERIA_TYPE[checkType] || allowed[0] || "";
    if (pick && [...criteriaSel.options].some((o) => o.value === pick)) {
      criteriaSel.value = pick;
    }
  }

  // Populated by refreshProxyOptions(); kept around so fillEntityForm can
  // resolve a legacy proxy_mode="default" entity to a concrete option
  // (this UI only ever writes proxy_mode="off"/"custom" going forward —
  // see readEntityForm).
  let lastLoadedProxies = [];
  let lastLoadedDockerHosts = [];

  async function refreshProxyOptions() {
    const sel = el("qe-form-proxy");
    if (!sel || !entityService?.listProxies) return;
    try {
      const proxies = await entityService.listProxies();
      lastLoadedProxies = Array.isArray(proxies) ? proxies : [];
      const current = sel.value;
      sel.innerHTML =
        `<option value="">${t("No Proxy")}</option>` +
        lastLoadedProxies
          .map((p) => {
            const label =
              (String(p.name || "").trim() || proxyDisplayName(p)) +
              (p.is_default ? " (default)" : "") +
              (p.enabled === false ? " (disabled)" : "");
            return `<option value="${escapeHTML(String(p.id))}">${escapeHTML(label)}</option>`;
          })
          .join("");
      sel.value = current;
    } catch (e) {
      console.warn("[QuickEditModal] listProxies failed", e);
    }
  }

  async function refreshDockerHostOptions() {
    const sel = el("qe-form-docker-host");
    if (!sel) return;
    const prev = sel.value;
    try {
      if (entityService?.listDockerHosts) {
        lastLoadedDockerHosts = await entityService.listDockerHosts();
      } else {
        lastLoadedDockerHosts = [];
      }
    } catch (e) {
      console.warn("[QuickEditModal] listDockerHosts failed", e);
      lastLoadedDockerHosts = [];
    }
    const hosts = Array.isArray(lastLoadedDockerHosts) ? lastLoadedDockerHosts : [];
    sel.innerHTML =
      `<option value="">${t("— Select Docker server —")}</option>` +
      hosts
        .map((h) => {
          const label =
            (String(h.name || "").trim() || h.endpoint || h.id) +
            (h.enabled === false ? " (disabled)" : "") +
            ` [${h.connection_type || "socket"}]`;
          return `<option value="${escapeHTML(String(h.id))}">${escapeHTML(label)}</option>`;
        })
        .join("") +
      `<option value="__new__">${t("+ Add Docker server…")}</option>`;
    if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
    else if (prev === "__new__") sel.value = "__new__";
  }

  function parseDockerCriteria(raw) {
    try {
      const o = typeof raw === "string" ? JSON.parse(raw || "{}") : raw || {};
      return o && typeof o === "object" && !Array.isArray(o) ? o : {};
    } catch {
      return {};
    }
  }

  function buildDockerCriteria(existingRaw) {
    const base = parseDockerCriteria(existingRaw);
    const hostId = el("qe-form-docker-host")?.value || "";
    if (hostId && hostId !== "__new__") base.docker_host_id = hostId;
    else delete base.docker_host_id;
    base.expect_running = el("qe-docker-expect-running")?.checked !== false;
    return JSON.stringify(base);
  }

  async function refreshGroupOptions() {
    const sel = el("qe-form-group-id");
    if (!sel || !entityService?.listGroups) return;
    try {
      const groups = await entityService.listGroups();
      const current = sel.value;
      sel.innerHTML =
        `<option value="">${t("— No group —")}</option>` +
        groups.map((g) => `<option value="${escapeHTML(String(g.id))}">${escapeHTML(g.name || `#${g.id}`)}</option>`).join("") +
        `<option value="__new_group__">${t("＋ Add new group…")}</option>`;
      sel.value = current;
      groupOptionsLoaded = true;
    } catch (e) {
      console.warn("[QuickEditModal] listGroups failed", e);
    }
  }

  function toggleTypeFields(checkType, { scrollProbe = false } = {}) {
    const showMaxAge = MAX_AGE_CHECK_TYPES.has(checkType);
    const showDocker = checkType === "DOCKER";
    // DOCKER uses dedicated server + container fields; criteria JSON is synthesized on save
    const showCriteria = CRITERIA_TYPE_CHECK.has(checkType) && !showDocker;
    const showProxy = PROXY_CAPABLE_CHECK_TYPES.has(checkType);
    el("qe-field-max-age")?.classList.toggle("hidden", !showMaxAge);
    el("qe-field-criteria")?.classList.toggle("hidden", !showCriteria);
    // Restrict criteria_type options to this check_type (hides select when N/A)
    populateCriteriaTypeOptions(checkType);
    el("qe-field-docker")?.classList.toggle("hidden", !showDocker);
    el("qe-field-target")?.classList.toggle("hidden", showDocker);
    el("qe-field-proxy")?.classList.toggle("hidden", !showProxy);

    const criteriaTa = el("qe-entity-form")?.querySelector('[name="criteria"]');
    if (criteriaTa) {
      criteriaTa.placeholder = t(CHECK_TYPE_CRITERIA_PLACEHOLDER[checkType] || "JSON criteria (optional)");
    }

    // Target field label / placeholder by type (non-DOCKER)
    const urlLabel = el("qe-entity-form")?.querySelector("[data-url-label]");
    const urlInput = el("qe-form-url") || el("qe-entity-form")?.querySelector('[name="url"]');
    if (urlLabel) {
      if (checkType === "PING") urlLabel.textContent = t("Hostname / IP");
      else if (checkType === "POSTGRESQL" || checkType === "REDIS")
        urlLabel.textContent = t("Connection URL");
      else if (checkType === "TCP_PORT") urlLabel.textContent = t("Host:port");
      else if (checkType === "DNS") urlLabel.textContent = t("Hostname");
      else urlLabel.textContent = t("URL");
    }
    if (urlInput) {
      urlInput.required = !showDocker;
      if (checkType === "PING") urlInput.placeholder = t("192.0.2.1 or host.example.com");
      else if (checkType === "POSTGRESQL")
        urlInput.placeholder = "postgresql://user:REDACTED@host:5432/db"; // i18n-ignore
      else if (checkType === "REDIS") urlInput.placeholder = "redis://:pass@host:6379/0"; // i18n-ignore
      else if (checkType === "TCP_PORT") urlInput.placeholder = "192.0.2.1:443"; // i18n-ignore
      else if (checkType === "DNS") urlInput.placeholder = "example.com"; // i18n-ignore
      else urlInput.placeholder = t("https://… or host:port");
    }

    // Type description under check_type
    const descEl = el("qe-check-type-desc");
    if (descEl) {
      const badge = CHECK_TYPE_BADGE?.[checkType];
      const desc = badge?.desc ? t(badge.desc) : "";
      descEl.textContent = desc;
      descEl.classList.toggle("hidden", !desc);
    }

    if (showDocker) refreshDockerHostOptions();
    if (scrollProbe && (showMaxAge || showCriteria || showProxy || showDocker)) {
      el("qe-sec-check")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }

  function fillEntityForm(entity) {
    const form = el("qe-entity-form");
    if (!form) return;
    form.reset();
    editingEntity = entity || null;
    el("qe-modal-title").textContent = entity ? t("Edit Target #{{id}}", { id: entity.id }) : t("New Target");
    setField(form, "url", entity?.url);
    const containerInput = el("qe-form-container");
    if (containerInput) containerInput.value = entity?.check_type === "DOCKER" ? (entity?.url || "") : "";
    setField(form, "name", entity?.name);
    setField(form, "description", entity?.description);
    setField(form, "enabled", entity ? flagOn(entity.enabled) : true);
    setField(form, "check_enabled", entity ? flagOn(entity.check_enabled) : true);
    setField(form, "notify_enabled", entity ? flagOn(entity.notify_enabled) : true);
    setField(form, "dnd_exempt", entity ? flagOn(entity.dnd_exempt) : false);
    setField(form, "check_type", entity?.check_type || "HTTP");
    setField(form, "interval", entity?.interval);
    setField(form, "max_age_minutes", entity?.max_age_minutes ?? DEFAULT_MAX_AGE_MINUTES);
    setField(form, "group_id", entity?.group_id);
    setField(form, "tags", entity?.tags);
    setField(form, "criteria", entity?.criteria);
    setField(form, "icon_url", entity?.icon_url);
    setField(form, "proxy_id", resolveProxySelectValue(entity));
    const ct = entity?.check_type || "HTTP";
    toggleTypeFields(ct);
    populateCriteriaTypeOptions(ct, entity?.criteria_type || CHECK_TYPE_DEFAULT_CRITERIA_TYPE[ct]);
    if (ct === "DOCKER") {
      const dc = parseDockerCriteria(entity?.criteria);
      const hostSel = el("qe-form-docker-host");
      if (hostSel && dc.docker_host_id) {
        // options may load async; set after refresh
        refreshDockerHostOptions().then(() => {
          const hid = String(dc.docker_host_id);
          if ([...hostSel.options].some((o) => o.value === hid)) hostSel.value = hid;
        });
      }
      const er = el("qe-docker-expect-running");
      if (er) er.checked = dc.expect_running !== false;
    }
    el("qe-btn-clone")?.classList.toggle("hidden", !entity);
    el("qe-btn-delete")?.classList.toggle("hidden", !entity);
  }

  /**
   * Value for the single "Proxy" select (see the qe-field-proxy markup):
   * "" = No Proxy, otherwise a configured proxy's id. proxy_mode="custom"
   * maps straight across; a legacy proxy_mode="default" (this UI no
   * longer writes that mode — see readEntityForm) is shown as whichever
   * proxy is currently flagged is_default, since there's no dedicated
   * "default" option anymore. Saving without changing the field then
   * pins it to that concrete proxy, same as picking it explicitly.
   */
  function resolveProxySelectValue(entity) {
    if (!entity) return "";
    if (entity.proxy_mode === "custom" && entity.proxy_id) return String(entity.proxy_id);
    if (entity.proxy_mode === "default") {
      const def = lastLoadedProxies.find((p) => p.is_default);
      return def ? String(def.id) : "";
    }
    return "";
  }

  function fillGroupForm(group) {
    const form = el("qe-group-form");
    if (!form) return;
    form.reset();
    editingGroup = group || null;
    el("qe-group-modal-title").textContent = group ? t("Edit Group #{{id}}", { id: group.id }) : t("New Group");
    setField(form, "name", group?.name);
    setField(form, "description", group?.description);
    setField(form, "is_enabled", group ? flagOn(group.is_enabled) : true);
    setField(form, "check_enabled", group ? flagOn(group.check_enabled) : true);
    setField(form, "notify_enabled", group ? flagOn(group.notify_enabled) : true);
    setField(form, "dnd_exempt", group ? flagOn(group.dnd_exempt) : false);
    setField(form, "tags", group?.tags);
    setField(form, "icon_url", group?.icon_url);
    el("qe-btn-group-clone")?.classList.toggle("hidden", !group);
    el("qe-btn-group-delete")?.classList.toggle("hidden", !group);
  }

  function readEntityForm() {
    const form = el("qe-entity-form");
    const fd = new FormData(form);
    const checkType = fd.get("check_type");
    let criteria = fd.get("criteria");
    let criteriaType = fd.get("criteria_type");
    let url = fd.get("url");
    if (checkType === "DOCKER") {
      criteria = buildDockerCriteria(criteria);
      criteriaType = null;
      url = (el("qe-form-container")?.value || "").trim();
    }
    return {
      url,
      name: fd.get("name"),
      description: fd.get("description"),
      enabled: form.elements.namedItem("enabled")?.checked,
      check_enabled: form.elements.namedItem("check_enabled")?.checked,
      notify_enabled: form.elements.namedItem("notify_enabled")?.checked,
      dnd_exempt: form.elements.namedItem("dnd_exempt")?.checked === true,
      check_type: checkType,
      interval: fd.get("interval") === "" ? null : Number(fd.get("interval")),
      max_age_minutes: fd.get("max_age_minutes") === "" ? null : Number(fd.get("max_age_minutes")),
      group_id: fd.get("group_id") === "" ? null : Number(fd.get("group_id")),
      tags: fd.get("tags"),
      criteria,
      criteria_type: criteriaType,
      icon_url: fd.get("icon_url"),
      ...readProxySelection(),
    };
  }

  /**
   * The form only exposes one "Proxy" select (value = proxy id, or "" for
   * No Proxy) — proxy_mode is derived, never chosen directly. When the
   * field is hidden (check_type doesn't support a proxy — see
   * toggleTypeFields/PROXY_CAPABLE_CHECK_TYPES) this always saves as
   * off/null, ignoring whatever the hidden select's value happens to be.
   */
  function readProxySelection() {
    if (el("qe-field-proxy")?.classList.contains("hidden")) {
      return { proxy_mode: "off", proxy_id: null };
    }
    const id = el("qe-form-proxy")?.value || "";
    return id ? { proxy_mode: "custom", proxy_id: id } : { proxy_mode: "off", proxy_id: null };
  }

  function readGroupForm() {
    const form = el("qe-group-form");
    const fd = new FormData(form);
    return {
      name: fd.get("name"),
      description: fd.get("description"),
      is_enabled: form.elements.namedItem("is_enabled")?.checked,
      check_enabled: form.elements.namedItem("check_enabled")?.checked,
      notify_enabled: form.elements.namedItem("notify_enabled")?.checked,
      dnd_exempt: form.elements.namedItem("dnd_exempt")?.checked === true,
      icon_url: fd.get("icon_url"),
      tags: fd.get("tags"),
    };
  }

  function bindEntityForm() {
    el("qe-form-group-id")?.addEventListener("change", async (e) => {
      if (e.target.value !== "__new_group__") return;
      const current = editingEntity?.group_id ?? "";
      e.target.value = current == null ? "" : String(current);
      pendingGroupSelection = true;
      await openGroup(null);
    });

    el("qe-btn-clone")?.addEventListener("click", () => {
      if (!editingEntity) return;
      const copy = { ...editingEntity };
      delete copy.id;
      copy.name = `${editingEntity.name || editingEntity.url || t("Target")} copy`;
      fillEntityForm(copy);
      editingEntity = null;
      el("qe-modal-title").textContent = t("Clone Target");
    });

    el("qe-form-check-type")?.addEventListener("change", (e) => {
      const ct = e.target.value || "HTTP";
      toggleTypeFields(ct, { scrollProbe: true });
      populateCriteriaTypeOptions(ct, CHECK_TYPE_DEFAULT_CRITERIA_TYPE[ct]);
    });

    el("qe-form-docker-host")?.addEventListener("change", (e) => {
      const showNew = e.target.value === "__new__";
      el("qe-docker-new-host")?.classList.toggle("hidden", !showNew);
    });
    el("qe-docker-new-cancel")?.addEventListener("click", () => {
      el("qe-docker-new-host")?.classList.add("hidden");
      const sel = el("qe-form-docker-host");
      if (sel) sel.value = "";
    });
    el("qe-docker-new-save")?.addEventListener("click", async () => {
      const name = el("qe-docker-new-name")?.value?.trim() || "";
      const connection_type = el("qe-docker-new-type")?.value || "socket";
      const endpoint = el("qe-docker-new-endpoint")?.value?.trim() || "";
      if (!endpoint) {
        toast?.(t("Endpoint is required"), "error");
        return;
      }
      if (!entityService?.saveDockerHosts || !entityService?.listDockerHosts) {
        toast?.(t("Cannot save Docker server"), "error");
        return;
      }
      try {
        const existing = await entityService.listDockerHosts();
        const id =
          globalThis.crypto?.randomUUID?.() != null
            ? `dh_${globalThis.crypto.randomUUID()}`
            : `dh_${Date.now().toString(36)}`;
        const next = [
          ...(Array.isArray(existing) ? existing : []),
          {
            id,
            name: name || endpoint,
            connection_type,
            endpoint,
            enabled: true,
          },
        ];
        await entityService.saveDockerHosts(next);
        await refreshDockerHostOptions();
        const sel = el("qe-form-docker-host");
        if (sel) sel.value = id;
        el("qe-docker-new-host")?.classList.add("hidden");
        toast?.(t("Docker server saved"), "success");
      } catch (err) {
        console.warn("[QuickEditModal] saveDockerHosts failed", err);
        toast?.(err?.message || t("Failed to save Docker server"), "error");
      }
    });

    el("qe-entity-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const values = readEntityForm();
      const saveBtn = el("qe-btn-save");
      if (saveBtn) saveBtn.disabled = true;
      try {
        if (editingEntity?.id != null) {
          await entityService.update(editingEntity.id, values);
          toast(t("Updated target #{{id}}", { id: editingEntity.id }), "success");
        } else {
          const created = await entityService.create(values);
          toast(t("Created target #{{id}}", { id: created?.id ?? "" }).trim(), "success");
        }
        el(ENTITY_DIALOG_ID)?.close?.();
        onSaved?.();
      } catch (err) {
        toast(err.message || t("Save failed"), "error");
      } finally {
        if (saveBtn) saveBtn.disabled = false;
      }
    });

    el("qe-btn-cancel")?.addEventListener("click", () => el(ENTITY_DIALOG_ID)?.close?.());

    el("qe-btn-delete")?.addEventListener("click", async () => {
      const id = editingEntity?.id;
      if (id == null) return;
      const label = editingEntity?.name || editingEntity?.url || id;
      if (!confirm(t("Delete target «{{label}}» (#{{id}})?", { label, id }))) return;
      const btn = el("qe-btn-delete");
      if (btn) btn.disabled = true;
      try {
        await entityService.remove(id);
        toast(t("Deleted target #{{id}}", { id }), "success");
        el(ENTITY_DIALOG_ID)?.close?.();
        onSaved?.();
      } catch (err) {
        toast(err.message || t("Delete failed"), "error");
      } finally {
        if (btn) btn.disabled = false;
      }
    });
  }

  function bindGroupForm() {
    el("qe-btn-group-clone")?.addEventListener("click", () => {
      if (!editingGroup) return;
      const copy = { ...editingGroup };
      delete copy.id;
      copy.name = `${editingGroup.name || t("Group")} copy`;
      fillGroupForm(copy);
      editingGroup = null;
      el("qe-group-modal-title").textContent = t("Clone Group");
    });

    el("qe-group-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const values = readGroupForm();
      const saveBtn = el("qe-btn-group-save");
      if (saveBtn) saveBtn.disabled = true;
      try {
        if (editingGroup?.id != null) {
          await groupService.update(editingGroup.id, values);
          toast(t("Updated group #{{id}}", { id: editingGroup.id }), "success");
        } else {
          const created = await groupService.create(values);
          toast(t("Created group #{{id}}", { id: created?.id ?? "" }).trim(), "success");
          if (pendingGroupSelection && created?.id != null) {
            await refreshGroupOptions();
            const groupSel = el("qe-form-group-id");
            if (groupSel) groupSel.value = String(created.id);
            pendingGroupSelection = false;
          }
        }
        el(GROUP_DIALOG_ID)?.close?.();
        onSaved?.();
      } catch (err) {
        toast(err.message || t("Save failed"), "error");
      } finally {
        if (saveBtn) saveBtn.disabled = false;
      }
    });

    el("qe-btn-group-cancel")?.addEventListener("click", () => el(GROUP_DIALOG_ID)?.close?.());

    el("qe-btn-group-delete")?.addEventListener("click", async () => {
      const id = editingGroup?.id;
      if (id == null) return;
      const label = editingGroup?.name || id;
      if (!confirm(t("Delete group «{{label}}» (#{{id}})?\nTargets will be ungrouped (group_id cleared).", { label, id }))) return;
      const btn = el("qe-btn-group-delete");
      if (btn) btn.disabled = true;
      try {
        await groupService.remove(id);
        toast(t("Deleted group #{{id}}", { id }), "success");
        el(GROUP_DIALOG_ID)?.close?.();
        onSaved?.();
      } catch (err) {
        toast(err.message || t("Delete failed"), "error");
      } finally {
        if (btn) btn.disabled = false;
      }
    });
  }

  /**
   * @param {string|number|null} [id] - omit or pass null/undefined to open
   *   in "New Target" (create) mode instead of editing an existing row.
   */
  async function openEntity(id) {
    if (!entityService?.get) return;
    ensureInjected();
    // Always refresh the group/proxy dropdowns so anything created/renamed
    // since the last open shows up correctly (cheap: happens once per open).
    await refreshGroupOptions();
    await refreshProxyOptions();

    if (id == null) {
      fillEntityForm(null);
      el(ENTITY_DIALOG_ID)?.showModal?.();
      return;
    }

    let row = null;
    try {
      row = await entityService.get(id);
    } catch (err) {
      toast(err.message || t("Failed to load target"), "error");
      return;
    }
    fillEntityForm(row);
    el(ENTITY_DIALOG_ID)?.showModal?.();
  }

  /**
   * @param {string|number|null} [id] - omit or pass null/undefined to open
   *   in "New Group" (create) mode instead of editing an existing row.
   */
  async function openGroup(id) {
    if (!groupService?.get) return;
    ensureInjected();

    if (id == null) {
      fillGroupForm(null);
      el(GROUP_DIALOG_ID)?.showModal?.();
      return;
    }

    let row = null;
    try {
      row = await groupService.get(id);
    } catch (err) {
      toast(err.message || t("Failed to load group"), "error");
      return;
    }
    fillGroupForm(row);
    el(GROUP_DIALOG_ID)?.showModal?.();
  }

  return { openEntity, openGroup };
}
