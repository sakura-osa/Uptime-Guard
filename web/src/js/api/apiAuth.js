import { requestApiLogin } from "../auth/loginPage.js";

export const API_AUTH_TOKEN_STORAGE_KEY = "UG_API_Auth_Token";

function needsApiToken(input) {
  try {
    const url = new URL(
      typeof input === "string" ? input : input.url,
      globalThis.location?.origin || "http://localhost",
    );
    return (
      url.pathname.startsWith("/api/") &&
      url.pathname !== "/api/v1/config/public"
    );
  } catch {
    return false;
  }
}

/**
 * @param {{
 *   requestLogin?: typeof requestApiLogin,
 *   storage?: Storage | (() => Storage | undefined),
 *   persistentStorage?: Storage | (() => Storage | undefined)
 * }} [dependencies]
 */
export function createApiAuth({
  requestLogin = requestApiLogin,
  storage = () => globalThis.sessionStorage,
  persistentStorage = () => globalThis.localStorage,
} = {}) {
  let memoryToken = "";
  let loginPromise = null;

  function resolveStorage(override) {
    if (override !== undefined) return override;
    return typeof storage === "function" ? storage() : storage;
  }

  function resolvePersistentStorage() {
    return typeof persistentStorage === "function"
      ? persistentStorage()
      : persistentStorage;
  }

  function storedToken() {
    try {
      const sessionToken = resolveStorage()?.getItem(API_AUTH_TOKEN_STORAGE_KEY);
      if (sessionToken) return sessionToken;
    } catch {
      // Check persistent storage if session storage is disabled.
    }
    try {
      const persistentToken = resolvePersistentStorage()?.getItem(API_AUTH_TOKEN_STORAGE_KEY);
      if (persistentToken) return persistentToken;
    } catch {
      // Fall back to the in-memory token if persistent storage is disabled.
    }
    return memoryToken;
  }

  function setApiAuthToken(value, storageOverride, remember) {
    memoryToken = String(value || "").trim();
    let sessionStorage;
    try {
      sessionStorage = resolveStorage(storageOverride);
    } catch {
      sessionStorage = undefined;
    }

    if (remember === true) {
      let savedPersistently = false;
      try {
        const target = resolvePersistentStorage();
        if (target) {
          target.setItem(API_AUTH_TOKEN_STORAGE_KEY, memoryToken);
          savedPersistently = true;
        }
      } catch {
        // Fall back to session storage when persistent storage is unavailable.
      }
      try {
        sessionStorage?.removeItem(API_AUTH_TOKEN_STORAGE_KEY);
      } catch {
        try {
          sessionStorage?.setItem(API_AUTH_TOKEN_STORAGE_KEY, memoryToken);
        } catch {
          // Keep the token in memory when session storage is disabled.
        }
      }
      if (!savedPersistently) {
        try {
          sessionStorage?.setItem(API_AUTH_TOKEN_STORAGE_KEY, memoryToken);
        } catch {
          // Keep the token in memory for this page when storage is disabled.
        }
      }
      return;
    }

    try {
      sessionStorage?.setItem(API_AUTH_TOKEN_STORAGE_KEY, memoryToken);
    } catch {
      // Keep the token in memory for this page when storage is disabled.
    }
    if (remember === false) {
      try {
        resolvePersistentStorage()?.removeItem(API_AUTH_TOKEN_STORAGE_KEY);
      } catch {
        // Keep the session token usable if persistent storage is disabled.
      }
    }
  }

  function clearApiAuthToken(storageOverride) {
    memoryToken = "";
    try {
      resolveStorage(storageOverride)?.removeItem(API_AUTH_TOKEN_STORAGE_KEY);
    } catch {
      // Keep the in-memory fallback usable when storage is disabled.
    }
    if (storageOverride === undefined) {
      try {
        resolvePersistentStorage()?.removeItem(API_AUTH_TOKEN_STORAGE_KEY);
      } catch {
        // Keep the in-memory fallback usable when storage is disabled.
      }
    }
  }

  async function getApiAuthToken({ invalid = false } = {}) {
    const saved = storedToken();
    if (saved) return saved;
    if (!loginPromise) {
      let remember = false;
      loginPromise = Promise.resolve(
        requestLogin({
          invalid,
          onRememberChoice: (choice) => {
            remember = choice === true;
          },
        }),
      )
        .then((value) => {
          const token = String(value || "").trim();
          if (token) setApiAuthToken(token, undefined, remember);
          return token;
        })
        .finally(() => {
          loginPromise = null;
        });
    } else if (invalid) {
      requestLogin({ invalid: true });
    }
    return loginPromise;
  }

  async function fetchWithApiAuth(
    input,
    init = {},
    fetchImpl = globalThis.fetch,
    getToken = getApiAuthToken,
  ) {
    const protectedRequest = needsApiToken(input);
    const send = async (token) => {
      const requestInit = { ...init };
      if (protectedRequest) {
        const headers = new Headers(init.headers || {});
        if (token) headers.set("Authorization", `Bearer ${token}`);
        requestInit.headers = headers;
      }
      return fetchImpl(input, requestInit);
    };

    let token = protectedRequest ? await getToken() : "";
    let response = await send(token);
    if (response.status === 401 && protectedRequest) {
      if (storedToken() === token) clearApiAuthToken();
      if (getToken === getApiAuthToken) {
        while (true) {
          token = await getApiAuthToken({ invalid: true });
          if (!token) return response;
          response = await send(token);
          if (response.status !== 401) return response;
          if (storedToken() === token) clearApiAuthToken();
        }
      }
    }
    return response;
  }

  return {
    clearApiAuthToken,
    fetchWithApiAuth,
    getApiAuthToken,
    setApiAuthToken,
  };
}

const defaultApiAuth = createApiAuth();

export const clearApiAuthToken = defaultApiAuth.clearApiAuthToken;
export const fetchWithApiAuth = defaultApiAuth.fetchWithApiAuth;
export const getApiAuthToken = defaultApiAuth.getApiAuthToken;
export const setApiAuthToken = defaultApiAuth.setApiAuthToken;
