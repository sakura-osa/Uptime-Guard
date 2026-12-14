import { initI18n } from "./i18n.js";

await initI18n();

/**
 * Entry point for the stats monitor frontend.
 *
 * HTML should load this as a module:
 *   <script type="module" src="./js/main.js"></script>
 *
 * Optional: window.configPromise resolves to APP_CONFIG before first paint.
 */

import { createApp } from "./app.js";
import { installHoverState } from "./utils/hoverState.js";

installHoverState();

const app = await createApp({
  configPromise:
    typeof window !== "undefined" ? window.configPromise : undefined,
});

// Expose for debugging / gradual migration of inline handlers
if (typeof window !== "undefined") {
  window.__statsApp = app;
  // legacy: group expand was window.toggleGroupExpand
  window.toggleGroupExpand = (groupId) => {
    app.store.toggleGroupExpand(groupId);
    // DOM sync is handled by delegated click; this is a fallback
    const next = app.store.isGroupExpanded(groupId);
    document.querySelectorAll(`[data-group-body="${groupId}"]`).forEach((el) => {
      el.classList.toggle("hidden", !next);
    });
    document.querySelectorAll(`[data-group-chevron="${groupId}"]`).forEach((el) => {
      el.style.transform = next ? "rotate(90deg)" : "rotate(0deg)";
    });
    if (next) {
      requestAnimationFrame(() => app.refreshStatusBars());
    }
  };
}

app.startFromWindowConfig().catch((e) => {
  console.error("[main] failed to start:", e);
});

export { app };
