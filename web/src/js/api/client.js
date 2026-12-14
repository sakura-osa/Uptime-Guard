/**
 * Thin HTTP client for the stats monitor backend.
 *
 * Design goals for integration testing:
 * - baseUrl and fetchImpl are injectable
 * - no global state, no DOM
 * - every request can be aborted via AbortSignal
 * - non-2xx responses throw with status + body snippet
 */

import { takeEarlyResponse } from "./earlyRequests.js";
import { fetchWithApiAuth, getApiAuthToken } from "./apiAuth.js";

/**
 * @typedef {Object} ApiClientOptions
 * @property {string} baseUrl
 * @property {typeof fetch} [fetchImpl]
 * @property {() => Promise<string>} [getToken]
 */

/**
 * @param {ApiClientOptions} options
 */
export function createApiClient({
  baseUrl,
  fetchImpl = globalThis.fetch,
  getToken = getApiAuthToken,
} = {}) {
  if (!baseUrl) {
    throw new Error("[api/client] baseUrl is required");
  }

  const normalizedBase = baseUrl.replace(/\/+$/, "");

  /**
   * @param {string} path  - must start with /
   * @param {{ signal?: AbortSignal, method?: string, body?: unknown }} [opts]
   * @returns {Promise<any>}
   */
  async function request(path, { signal, method = "GET", body } = {}) {
    const url = normalizedBase + path;
    const init = { method, signal };

    if (body !== undefined) {
      init.headers = { "Content-Type": "application/json" };
      init.body = typeof body === "string" ? body : JSON.stringify(body);
    }

    // The first GETs of a page load are started by index.html before this code runs; use them once.
    // Only with the real fetch (tests inject their own) and when the call was not already aborted.
    const early =
      method === "GET" && fetchImpl === globalThis.fetch && !signal?.aborted
        ? await takeEarlyResponse(url)
        : null;
    const resp = early ?? (await fetchWithApiAuth(url, init, fetchImpl, getToken));

    if (!resp.ok) {
      let detail = "";
      let parsed = null;
      try {
        const raw = await resp.text();
        detail = raw.slice(0, 200);
        try {
          parsed = JSON.parse(raw);
        } catch {
          /* not JSON */
        }
      } catch {
        /* ignore */
      }
      const err = new Error(
        `[api] ${method} ${path} → ${resp.status} ${resp.statusText}${detail ? `: ${detail}` : ""}`
      );
      err.status = resp.status;
      err.path = path;
      // Structured API errors ({"detail": {"code": ...}}): callers map `code` to a localized message.
      if (parsed && typeof parsed === "object") err.detail = parsed.detail;
      throw err;
    }

    // 204 / empty body
    if (resp.status === 204) return null;

    const contentType = resp.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      return resp.json();
    }
    return resp.text();
  }

  return {
    baseUrl: normalizedBase,

    get(path, opts = {}) {
      return request(path, { ...opts, method: "GET" });
    },

    post(path, body, opts = {}) {
      return request(path, { ...opts, method: "POST", body });
    },

    put(path, body, opts = {}) {
      return request(path, { ...opts, method: "PUT", body });
    },

    patch(path, body, opts = {}) {
      return request(path, { ...opts, method: "PATCH", body });
    },

    delete(path, opts = {}) {
      return request(path, { ...opts, method: "DELETE" });
    },

    /** Low-level escape hatch */
    request,
  };
}
