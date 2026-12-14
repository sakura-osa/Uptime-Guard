import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "js");
const load = (rel) => import(pathToFileURL(path.join(SRC, rel)).href);
const {
  API_AUTH_TOKEN_STORAGE_KEY,
  clearApiAuthToken,
  createApiAuth,
  fetchWithApiAuth,
  setApiAuthToken,
} = await load("api/apiAuth.js");

test("auth dependencies can be injected and concurrent login requests are shared", async () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
  let resolveLogin;
  let loginCalls = 0;
  const auth = createApiAuth({
    storage,
    requestLogin: () => {
      loginCalls += 1;
      return new Promise((resolve) => {
        resolveLogin = resolve;
      });
    },
  });

  const firstLogin = auth.getApiAuthToken();
  const secondLogin = auth.getApiAuthToken();
  assert.equal(loginCalls, 1);
  resolveLogin("injected-token");

  assert.deepEqual(await Promise.all([firstLogin, secondLogin]), [
    "injected-token",
    "injected-token",
  ]);
  assert.equal(storage.getItem(API_AUTH_TOKEN_STORAGE_KEY), "injected-token");
  assert.equal(await auth.getApiAuthToken(), "injected-token");

  let authorization;
  const response = await auth.fetchWithApiAuth(
    "http://api.test:8087/api/v1/entities",
    {},
    async (_url, init) => {
      authorization = init.headers.get("Authorization");
      return new Response("{}", { status: 200 });
    },
  );
  assert.equal(response.status, 200);
  assert.equal(authorization, "Bearer injected-token");

  auth.clearApiAuthToken();
  assert.equal(storage.getItem(API_AUTH_TOKEN_STORAGE_KEY), null);
});

async function withLoginDom(run) {
  const dom = new JSDOM("<!doctype html><body></body>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const previousDocument = globalThis.document;
  const previousSessionStorage = globalThis.sessionStorage;
  const previousLocalStorage = globalThis.localStorage;
  const previousPrompt = globalThis.prompt;
  globalThis.document = dom.window.document;
  globalThis.sessionStorage = dom.window.sessionStorage;
  globalThis.localStorage = dom.window.localStorage;
  clearApiAuthToken();

  try {
    await run(dom);
  } finally {
    clearApiAuthToken();
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousSessionStorage === undefined) delete globalThis.sessionStorage;
    else globalThis.sessionStorage = previousSessionStorage;
    if (previousLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousLocalStorage;
    if (previousPrompt === undefined) delete globalThis.prompt;
    else globalThis.prompt = previousPrompt;
    dom.window.close();
  }
}

function submitLogin(dom, token, remember = false) {
  const input = dom.window.document.querySelector("#api-login-token");
  assert.ok(input, "login token input should be rendered");
  dom.window.document.querySelector("#api-login-remember").checked = remember;
  input.value = token;
  const form = dom.window.document.querySelector("[data-api-login-form]");
  assert.ok(form, "login form should be rendered");
  form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
}

test("application API requests carry the bearer token", async () => {
  let request;
  await fetchWithApiAuth(
    "http://api.test:8087/api/v1/entities",
    {},
    async (url, init) => {
      request = { url, init };
      return new Response("{}", { status: 200 });
    },
    async () => "secret-token",
  );

  assert.equal(request.init.headers.get("Authorization"), "Bearer secret-token");
});

test("public config bootstrap does not prompt for or send the API token", async () => {
  let request;
  await fetchWithApiAuth(
    "http://api.test:8087/api/v1/config/public",
    {},
    async (url, init) => {
      request = { url, init };
      return new Response("{}", { status: 200 });
    },
    async () => {
      throw new Error("public bootstrap should not request a token");
    },
  );

  assert.equal(request.init.headers, undefined);
});

test("missing token opens the login form and sends the submitted token", async () => {
  await withLoginDom(async (dom) => {
    globalThis.prompt = () => {
      throw new Error("native prompt should not be used");
    };
    let authorization;
    const request = fetchWithApiAuth(
      "http://api.test:8087/api/v1/entities",
      {},
      async (_url, init) => {
        authorization = init.headers.get("Authorization");
        return new Response("{}", { status: 200 });
      },
    );

    assert.equal(dom.window.document.querySelector("#api-login-username").value, "admin");
    assert.equal(dom.window.document.querySelector("#api-login-username").readOnly, true);
    submitLogin(dom, "submitted-token");

    const response = await request;
    assert.equal(response.status, 200);
    assert.equal(authorization, "Bearer submitted-token");
    assert.equal(globalThis.sessionStorage.getItem(API_AUTH_TOKEN_STORAGE_KEY), "submitted-token");
    assert.equal(globalThis.localStorage.getItem(API_AUTH_TOKEN_STORAGE_KEY), null);
  });
});

test("keep me logged in persists the token and reuses it without prompting", async () => {
  await withLoginDom(async (dom) => {
    let authorization;
    const request = fetchWithApiAuth(
      "http://api.test:8087/api/v1/entities",
      {},
      async (_url, init) => {
        authorization = init.headers.get("Authorization");
        return new Response("{}", { status: 200 });
      },
    );

    submitLogin(dom, "remembered-token", true);
    assert.equal((await request).status, 200);
    assert.equal(authorization, "Bearer remembered-token");
    assert.equal(globalThis.sessionStorage.getItem(API_AUTH_TOKEN_STORAGE_KEY), null);
    assert.equal(globalThis.localStorage.getItem(API_AUTH_TOKEN_STORAGE_KEY), "remembered-token");

    const auth = createApiAuth({
      storage: globalThis.sessionStorage,
      persistentStorage: globalThis.localStorage,
      requestLogin: () => {
        throw new Error("stored token should not prompt");
      },
    });
    assert.equal(await auth.getApiAuthToken(), "remembered-token");
  });
});

test("401 response reopens the login form with an error and retries with the new token", async () => {
  await withLoginDom(async (dom) => {
    setApiAuthToken("expired-token", undefined, true);
    const authorizations = [];
    const request = fetchWithApiAuth(
      "http://api.test:8087/api/v1/entities",
      {},
      async (_url, init) => {
        authorizations.push(init.headers.get("Authorization"));
        return authorizations.length === 1
          ? new Response("{}", { status: 401 })
          : new Response("{}", { status: 200 });
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    const error = dom.window.document.querySelector('[role="alert"]');
    assert.equal(error.hidden, false);
    assert.match(error.textContent, /Invalid API access token/);
    assert.equal(globalThis.localStorage.getItem(API_AUTH_TOKEN_STORAGE_KEY), null);

    submitLogin(dom, "replacement-token");
    const response = await request;

    assert.equal(response.status, 200);
    assert.deepEqual(authorizations, ["Bearer expired-token", "Bearer replacement-token"]);
  });
});

test("stale concurrent 401 responses do not clear a replacement token", async () => {
  await withLoginDom(async (dom) => {
    setApiAuthToken("expired-token");
    const authorizations = [];
    const pendingResponses = [];
    const fetchImpl = async (_url, init) => {
      authorizations.push(init.headers.get("Authorization"));
      return new Promise((resolve) => pendingResponses.push(resolve));
    };

    const firstRequest = fetchWithApiAuth("http://api.test:8087/api/v1/entities", {}, fetchImpl);
    const secondRequest = fetchWithApiAuth("http://api.test:8087/api/v1/entities", {}, fetchImpl);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(pendingResponses.length, 2);

    pendingResponses[0](new Response("{}", { status: 401 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    submitLogin(dom, "replacement-token");
    await new Promise((resolve) => setTimeout(resolve, 0));
    pendingResponses[2](new Response("{}", { status: 200 }));
    assert.equal((await firstRequest).status, 200);

    pendingResponses[1](new Response("{}", { status: 401 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    pendingResponses[3](new Response("{}", { status: 200 }));
    assert.equal((await secondRequest).status, 200);
    assert.deepEqual(authorizations, [
      "Bearer expired-token",
      "Bearer expired-token",
      "Bearer replacement-token",
      "Bearer replacement-token",
    ]);
  });
});
