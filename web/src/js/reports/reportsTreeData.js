/**
 * reportsTreeData.js
 *
 * Reports module — tree data layer. Pure: fetch (via the SAME
 * entityService/groupService list() methods admin/entitiesApp.js and
 * admin/groupsApp.js already use — no new listing endpoint) → tree
 * structure. No DOM.
 *
 * Three display modes, mirroring the dashboard's own grouped/flat split
 * (see config/constants.js's GROUPING_MODES and views/FlatView.js) plus
 * a tag mode:
 *   - "group": entities nested under their group (Group.UNGROUPED_ID
 *     sentinel row included like anywhere else in the app)
 *   - "tag":   entities nested under each of their tags (an entity with
 *     multiple tags appears once per tag — same tokenizing convention as
 *     utils/tagChips.js: split on [,;], trim, drop empties). Untagged
 *     entities fall into a synthetic "Untagged" bucket.
 *   - "flat":  no nesting, every entity in one alphabetized list.
 */

import { t } from "../i18n.js";

/** @typedef {"group"|"tag"|"flat"} TreeMode */

/**
 * @typedef {{
 *   id: number, name: string, url: string, tags: string,
 *   group_id: number|null,
 *   check_type?: string,
 * }} EntityRow
 */

function splitTags(tags) {
  if (!tags) return [];
  return String(tags)
    .split(/[,;]/)
    .map((t) => t.trim())
    .filter(Boolean);
}

/**
 * @param {object} deps
 * @param {ReturnType<import('../services/entityService.js').createEntityService>} deps.entityService
 * @param {ReturnType<import('../services/groupService.js').createGroupService>} deps.groupService
 */
export function createReportsTreeData({ entityService, groupService }) {
  /** @type {EntityRow[]} */
  let entities = [];
  /** @type {{ id: number, name: string }[]} */
  let groups = [];
  let loaded = false;

  async function load() {
    const [entityList, groupList] = await Promise.all([
      entityService.list(),
      groupService.list(),
    ]);
    entities = entityList || [];
    groups = groupList || [];
    loaded = true;
  }

  function ensureLoaded() {
    if (!loaded) {
      throw new Error("[reportsTreeData] load() must resolve before building a tree");
    }
  }

  /**
   * @param {string} [query] - matched against name/url/tags, case-insensitive
   * @returns {EntityRow[]}
   */
  function filterEntities(query) {
    ensureLoaded();
    const q = String(query || "").trim().toLowerCase();
    if (!q) return entities;
    return entities.filter((e) => {
      const hay = `${e.name || ""} ${e.url || ""} ${e.tags || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }

  /**
   * @param {TreeMode} mode
   * @param {string} [query]
   * @returns {{ id: string, label: string, entities: EntityRow[] }[]}
   *   "flat" mode returns a single unlabeled bucket.
   */
  function buildBuckets(mode, query) {
    const filtered = filterEntities(query);

    if (mode === "flat") {
      return [
        {
          id: "__flat__",
          label: "",
          entities: [...filtered].sort((a, b) => (a.name || "").localeCompare(b.name || "")),
        },
      ];
    }

    if (mode === "tag") {
      const buckets = new Map();
      const untagged = [];
      for (const e of filtered) {
        const tags = splitTags(e.tags);
        if (!tags.length) {
          untagged.push(e);
          continue;
        }
        for (const tag of tags) {
          if (!buckets.has(tag)) buckets.set(tag, []);
          buckets.get(tag).push(e);
        }
      }
      const out = [...buckets.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([tag, list]) => ({
          id: `tag:${tag}`,
          label: tag,
          entities: list.sort((a, b) => (a.name || "").localeCompare(b.name || "")),
        }));
      if (untagged.length) {
        out.push({
          id: "tag:__untagged__",
          label: t("Untagged"),
          entities: untagged.sort((a, b) => (a.name || "").localeCompare(b.name || "")),
        });
      }
      return out;
    }

    // mode === "group"
    ensureLoaded();
    const byGroup = new Map();
    for (const e of filtered) {
      const gid = e.group_id ?? "__none__";
      if (!byGroup.has(gid)) byGroup.set(gid, []);
      byGroup.get(gid).push(e);
    }
    const groupName = (gid) => groups.find((g) => g.id === gid)?.name || t("Group #{{id}}", { id: gid });
    return [...byGroup.entries()]
      .sort(([aId], [bId]) => groupName(aId).localeCompare(groupName(bId)))
      .map(([gid, list]) => ({
        id: `group:${gid}`,
        label: gid === "__none__" ? t("Ungrouped") : groupName(gid),
        entities: list.sort((a, b) => (a.name || "").localeCompare(b.name || "")),
      }));
  }

  /**
   * Which bucket(s) a given entity lives in, for a given mode — used to
   * auto-expand the right branch when landing via a deep link (see
   * reportsPageShell.js). Returns [] if the entity isn't loaded/found.
   *
   * @param {TreeMode} mode
   * @param {number} entityId
   * @returns {string[]} bucket ids (see buildBuckets' `id` field)
   */
  function bucketIdsForEntity(mode, entityId) {
    ensureLoaded();
    const entity = entities.find((e) => e.id === entityId);
    if (!entity) return [];

    if (mode === "flat") return ["__flat__"];

    if (mode === "tag") {
      const tags = splitTags(entity.tags);
      return tags.length ? tags.map((t) => `tag:${t}`) : ["tag:__untagged__"];
    }

    const gid = entity.group_id ?? "__none__";
    return [`group:${gid}`];
  }

  /** @param {number} entityId @returns {EntityRow|undefined} */
  function getEntity(entityId) {
    ensureLoaded();
    return entities.find((e) => e.id === entityId);
  }

  /**
   * Human-readable bucket name(s) an entity sits under, for the report
   * header's "where am I in the tree" line. Distinct from
   * bucketIdsForEntity, which returns internal ids for expanding branches.
   *
   * "flat" has no buckets, so it returns [] — the header then shows no
   * context line at all, which is correct: in flat mode there is no
   * grouping to be contextualized by.
   *
   * @param {TreeMode} mode
   * @param {number} entityId
   * @returns {string[]}
   */
  function bucketLabelsForEntity(mode, entityId) {
    ensureLoaded();
    const entity = entities.find((e) => e.id === entityId);
    if (!entity || mode === "flat") return [];

    if (mode === "tag") {
      const tags = splitTags(entity.tags);
      return tags.length ? tags : [t("Untagged")];
    }

    const gid = entity.group_id ?? "__none__";
    if (gid === "__none__") return [t("Ungrouped")];
    return [groups.find((g) => g.id === gid)?.name || t("Group #{{id}}", { id: gid })];
  }


  /**
   * Return the navigation order for the Reports header prev/next controls,
   * matching whatever the tree itself currently displays for `mode`:
   * bucket order first (group/tag alphabetically, or the single flat
   * bucket), then entity order within each bucket — the same two-level
   * order buildBuckets() renders, just flattened.
   *
   * In "tag" mode an entity can appear in more than one bucket; it's kept
   * only at its first occurrence here so prev/next visits each target once.
   *
   * @param {TreeMode} mode
   * @returns {string[]} ordered "entity-N" keys
   */
  function getEntityOrder(mode) {
    ensureLoaded();
    const seen = new Set();
    const order = [];
    for (const bucket of buildBuckets(mode)) {
      for (const e of bucket.entities) {
        const key = `entity-${e.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        order.push(key);
      }
    }
    return order;
  }

  return {
    load,
    buildBuckets,
    bucketIdsForEntity,
    bucketLabelsForEntity,
    getEntity,
    getEntityOrder,
  };
}
