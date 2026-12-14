/**
 * HTTP client for the data-management API (/api/v1/data-mgmt/*).
 *
 * Separate from the shared client on purpose: this API needs a bearer token, returns structured errors
 * ({detail: {code, message}}) that the UI translates by code, and serves files that must be downloaded
 * through fetch (or, for a native browser download, through a short-lived ticket instead of the token).
 *
 * No DOM, no globals: baseUrl, getToken and fetchImpl are injected.
 */

export const MODULE_DISABLED = "module_disabled"; // the API answers 404 "Not Found": no token configured server-side
export const NETWORK_ERROR = "network";

export class DataMgmtError extends Error {
  /**
   * @param {{status?: number, code: string, message?: string, retryAfter?: number|null, taskId?: string|null}} info
   */
  constructor({ status = 0, code, message = "", retryAfter = null, taskId = null, detail = null }) {
    super(message || code);
    this.name = "DataMgmtError";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    this.taskId = taskId;
    this.detail = detail; // the structured error body (e.g. {code, job, min_interval_minutes})
  }
}

/** Turn a failed response into a DataMgmtError (never throws itself). */
async function errorFromResponse(resp) {
  let body = null;
  try {
    body = await resp.json();
  } catch {
    /* not JSON */
  }
  const detail = body && body.detail;
  const retry = Number(resp.headers?.get?.("retry-after"));
  const retryAfter = Number.isFinite(retry) && retry > 0 ? retry : null;
  if (detail && typeof detail === "object" && typeof detail.code === "string") {
    return new DataMgmtError({
      status: resp.status,
      code: detail.code,
      message: String(detail.message || ""),
      retryAfter,
      taskId: detail.task_id || null,
      detail,
    });
  }
  // FastAPI's own "Not Found" for a module that is switched off looks exactly like a missing route
  if (resp.status === 404 && detail === "Not Found") {
    return new DataMgmtError({ status: 404, code: MODULE_DISABLED });
  }
  return new DataMgmtError({ status: resp.status, code: `http_${resp.status}`, retryAfter });
}

/**
 * @param {{baseUrl: string, getToken: () => string, fetchImpl?: typeof fetch}} options
 */
export function createDataMgmtClient({ baseUrl, getToken, fetchImpl = globalThis.fetch } = {}) {
  if (!baseUrl) throw new Error("[api/dataMgmtClient] baseUrl is required");
  const root = `${baseUrl.replace(/\/+$/, "")}/api/v1/data-mgmt`;

  const origin = baseUrl.replace(/\/+$/, "");

  function buildUrl(path, query, core = false) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query || {})) {
      if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
    }
    const s = qs.toString();
    return `${core ? origin : root}${path}${s ? `?${s}` : ""}`;
  }

  async function send(path, { method = "GET", body, headers = {}, query, signal, core = false } = {}) {
    const init = { method, signal, headers: { ...headers } };
    const token = getToken ? getToken() : "";
    if (token) init.headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let resp;
    try {
      resp = await fetchImpl(buildUrl(path, query, core), init);
    } catch (e) {
      if (e && e.name === "AbortError") throw e;
      throw new DataMgmtError({ code: NETWORK_ERROR, message: String(e && e.message) });
    }
    if (!resp.ok) throw await errorFromResponse(resp);
    return resp;
  }

  return {
    baseUrl: root,

    /** JSON in, JSON out. */
    async json(path, opts) {
      const resp = await send(path, opts);
      return resp.status === 204 ? null : resp.json();
    },

    /**
     * Download through fetch: returns the Blob (the token stays in the header).
     * Fully consumes the body so the stream terminates after Content-Length bytes.
     */
    async blob(path, opts) {
      const resp = await send(path, opts);
      const lenHeader = resp.headers?.get?.("content-length");
      const expected = lenHeader != null ? Number(lenHeader) : NaN;
      // Fully buffer the body. Chrome's download UI can sit at 100% if the stream is left open.
      const buf = await resp.arrayBuffer();
      if (
        Number.isFinite(expected) &&
        expected > 0 &&
        buf.byteLength > 0 &&
        buf.byteLength !== expected
      ) {
        throw new DataMgmtError({
          code: "download_truncated",
          // UI maps this code via dataMgmtFormat.errorLabel; message is log-only. // i18n-ignore-next-line
          message: `${buf.byteLength}/${expected}`,
        });
      }
      // Force octet-stream so Chrome saves the file instead of opening JSON/text in a tab.
      const blob = new Blob([buf], { type: "application/octet-stream" });
      const dispo = resp.headers?.get?.("content-disposition") || "";
      const m = /filename\*?=(?:UTF-8''|")?([^";\n]+)/i.exec(dispo);
      if (m) {
        try {
          blob._suggestedName = decodeURIComponent(m[1].replace(/"/g, "").trim());
        } catch {
          blob._suggestedName = m[1].replace(/"/g, "").trim();
        }
      }
      return blob;
    },

    /**
     * Absolute URL for a native browser download (no Authorization header, ticket query).
     * Prefer this on HTTP: Chrome blocks or stalls blob: saves on insecure origins.
     */
    ticketDownloadUrl(path, ticket) {
      const u = new URL(`${root}${path.startsWith("/") ? path : `/${path}`}`, globalThis.location?.origin || "http://localhost");
      u.searchParams.set("ticket", ticket);
      return u.toString();
    },
  };
}
