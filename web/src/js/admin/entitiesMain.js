/**
 * Entry for entity admin page.
 * HTML: <script type="module" src="./js/admin/entitiesMain.js"></script>
 */

import { createEntitiesApp } from "./entitiesApp.js";

const app = createEntitiesApp({
  configPromise:
    typeof window !== "undefined" ? window.configPromise : undefined,
});

if (typeof window !== "undefined") {
  window.__entitiesApp = app;
}

app.start().catch((e) => {
  console.error("[entitiesMain] start failed:", e);
});
