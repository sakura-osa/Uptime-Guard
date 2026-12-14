import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "js");
const load = (rel) => import(pathToFileURL(path.join(SRC, rel)).href);
const { clearApiAuthToken, setApiAuthToken } = await load("api/apiAuth.js");
const { renderSystemLogs, stopSystemLogs } = await load("system/logs.js");

test("log downloads use short-lived tickets and native attachment URLs", async () => {
  const dom = new JSDOM('<main id="system-info-content"></main>', {
    url: "http://localhost/system.html",
    pretendToBeVisual: true,
  });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    fetch: globalThis.fetch,
  };
  const requests = [];
  const navigations = [];
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.sessionStorage = dom.window.sessionStorage;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    requests.push({ url, init });
    if (url.pathname.endsWith("/download-ticket")) {
      return new Response(
        JSON.stringify({
          ticket: url.searchParams.get("archive") === "true" ? "archive-ticket" : "filtered-ticket",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ items: [], count: 0, has_more: false }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  dom.window.HTMLAnchorElement.prototype.click = function click() {
    navigations.push(this.href);
  };
  setApiAuthToken("test-token");

  try {
    renderSystemLogs({
      doc: dom.window.document,
      apiBase: "http://api.test",
      t: (key) => key,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    for (const id of ["system-log-download-filtered", "system-log-download-all"]) {
      dom.window.document.getElementById(id).dispatchEvent(
        new dom.window.Event("click", { bubbles: true, cancelable: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const ticketRequests = requests.filter((request) =>
      request.url.pathname.endsWith("/download-ticket"),
    );
    assert.equal(ticketRequests.length, 2);
    assert.deepEqual(
      ticketRequests.map((request) => request.url.searchParams.get("archive")),
      ["false", "true"],
    );
    assert.ok(
      ticketRequests.every(
        ({ init }) => new Headers(init.headers).get("Authorization") === "Bearer test-token",
      ),
    );

    assert.equal(navigations.length, 2);
    const filteredUrl = new URL(navigations[0]);
    const archiveUrl = new URL(navigations[1]);
    assert.equal(filteredUrl.pathname, "/api/v1/system/logs");
    assert.equal(filteredUrl.searchParams.get("download"), "true");
    assert.equal(filteredUrl.searchParams.get("ticket"), "filtered-ticket");
    assert.equal(archiveUrl.pathname, "/api/v1/system/logs/archive");
    assert.equal(archiveUrl.searchParams.get("ticket"), "archive-ticket");
    assert.ok(navigations.every((url) => !url.startsWith("blob:")));
  } finally {
    stopSystemLogs(dom.window.document);
    clearApiAuthToken();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
    dom.window.close();
  }
});
