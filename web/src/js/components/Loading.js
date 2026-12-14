/**
 * Loading overlays. These touch DOM intentionally (UI chrome).
 * Kept isolated so views stay pure strings.
 */

import { escapeHTML } from "../utils/html.js";

const LIGHT_MASK_ID = "light-loading-mask";
const LIGHT_STYLE_ID = "light-spin-style";

export function showLightLoading() {
  if (typeof document === "undefined") return;
  if (document.getElementById(LIGHT_MASK_ID)) return;

  const mask = document.createElement("div");
  mask.id = LIGHT_MASK_ID;
  mask.style.cssText = `
    position: fixed;
    inset: 0;
    z-index: 90;
    background: rgba(0, 0, 0, 0.4);
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: all;
  `;
  mask.innerHTML = `
    <div style="
      width: 44px;
      height: 44px;
      border: 4px solid #3b82f6;
      border-top-color: transparent;
      border-radius: 50%;
      animation: light-spin 0.8s linear infinite;
    "></div>
  `;
  document.body.appendChild(mask);

  if (!document.getElementById(LIGHT_STYLE_ID)) {
    const style = document.createElement("style");
    style.id = LIGHT_STYLE_ID;
    style.textContent = `
      @keyframes light-spin {
        to { transform: rotate(360deg); }
      }
    `;
    document.head.appendChild(style);
  }
}

export function hideLightLoading() {
  if (typeof document === "undefined") return;
  const mask = document.getElementById(LIGHT_MASK_ID);
  if (mask) mask.remove();
}

export function showLoading() {
  if (typeof document === "undefined") return;
  const loading = document.getElementById("loading");
  if (!loading) return;
  loading.style.display = "flex";
  loading.classList.remove("hidden", "opacity-0");
  void loading.offsetWidth;
}

export function hideLoading() {
  if (typeof document === "undefined") return;
  const loading = document.getElementById("loading");
  if (!loading) return;
  loading.classList.add("opacity-0", "transition-opacity", "duration-300");
  setTimeout(() => {
    loading.classList.add("hidden");
    loading.classList.remove("opacity-0");
    loading.style.display = "none";
  }, 300);
}

/**
 * Error alert HTML (pure string).
 * @param {string} msg
 */
export function createErrorMessage(msg) {
  return `
        <div role="alert" class="alert alert-error">
          <svg xmlns="http://www.w3.org/2000/svg" class="h-6 w-6 shrink-0 stroke-current" fill="none" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          <span>${escapeHTML(msg)}</span>
        </div>
      `;
}
