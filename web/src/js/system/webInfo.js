/**
 * Build identity of the *web* image, for comparison with the API's.
 *
 * Sources, best first:
 *   /build-info.json   written into the image at build time (web/Dockerfile) - cannot go stale
 *   /config.json       rewritten from environment variables on every container start
 *
 * nginx serves index.html for unknown paths (SPA fallback), so a missing file arrives as HTML with
 * status 200; anything that does not parse into an object counts as "missing".
 */

async function fetchJsonObject(url, fetchImpl, signal) {
  try {
    const response = await fetchImpl(url, { cache: "no-store", signal });
    if (!response.ok) return null;
    const data = JSON.parse(await response.text());
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    return null;
  }
}

/**
 * @returns {Promise<{status: "ok"|"missing", version: string|null, versionSource: string|null,
 *   build_time: string|null, git_commit: string|null, git_branch: string|null, i18n_check: string|null,
 *   configVersion: string|null}>}
 */
export async function loadWebInfo({ fetchImpl = globalThis.fetch, signal } = {}) {
  const [info, config] = await Promise.all([
    fetchJsonObject("/build-info.json", fetchImpl, signal),
    fetchJsonObject("/config.json", fetchImpl, signal),
  ]);
  const pick = (source, key) => (source && typeof source[key] === "string" && source[key].trim() ? source[key].trim() : null);
  const fromImage = pick(info, "version");
  const fromConfig = pick(config, "version");
  return {
    status: info ? "ok" : "missing",
    version: fromImage || fromConfig,
    versionSource: fromImage ? "build-info.json" : fromConfig ? "config.json" : null,
    build_time: pick(info, "build_time") || pick(config, "build_time"),
    git_commit: pick(info, "git_commit"),
    git_branch: pick(info, "git_branch"),
    i18n_check: pick(info, "i18n_check"),
    configVersion: fromConfig,
  };
}
