/**
 * In-memory cache of checkers.proxies (see Settings > Checkers > Proxies),
 * loaded once at bootstrap via entityService.listProxies() (see app.js).
 * Exists purely so components that render synchronously — the target-name
 * info tooltip in AggregateRow.js — can resolve an entity's proxy_id to a
 * name/url without awaiting a fetch on every render. Session-only, not
 * persisted; a stale entry just means the tooltip lags a settings edit
 * until the next bootstrap/API-base change re-primes it.
 */

/** @type {Array<{id:string,name:string,url:string,enabled?:boolean,is_default?:boolean}>} */
let proxies = [];

/**
 * @param {Array} list
 */
export function setProxyDirectory(list) {
  proxies = Array.isArray(list) ? list : [];
}

/**
 * @returns {Array}
 */
export function getProxyDirectory() {
  return proxies;
}

/**
 * @param {string} id
 * @returns {object|null}
 */
export function findProxyById(id) {
  if (id == null || id === "") return null;
  return proxies.find((p) => String(p?.id) === String(id)) || null;
}

/**
 * @returns {object|null}
 */
export function findDefaultProxy() {
  return proxies.find((p) => p?.is_default) || null;
}
