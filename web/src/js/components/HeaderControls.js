import {
    iconMuteOn,
    iconMuteOff,
    iconDndMute,
    iconPauseOn,
    iconPauseOff,
    iconRecheck,
    iconNewTarget,
  } from "../utils/icons.js";
import { getAppConfig } from "../config/appConfig.js";

import { escapeHTML } from "../utils/html.js";

import { t } from "../i18n.js";
const boundControlRoots = new WeakSet();

export function createControlButtons({
    paused = false,
    muted = false,
    mode = "toggle",
  } = {}) {
    if (!["toggle", "split"].includes(mode)) {
      throw new Error(
        `[HeaderControls] invalid mode: ${mode}`
      );
    }
  
    // Order matches other control surfaces:
    // new target | mute all | unmute all | pause all | resume all | recheck all
    return `
      ${createNewTargetButton()}
      ${
        mode === "toggle"
          ? createToggleButtons({ paused, muted })
          : createSplitButtons()
      }

      <!-- Re-check (always last) -->
      <button
        type="button"
        class="btn btn-ghost btn-sm btn-square"
        data-action="recheck"
        title="${escapeHTML(t("Recheck All"))}"
      >
        <span
          data-recheck-spin
          class="inline-flex h-4 w-4 shrink-0 items-center justify-center"
          style="transform-origin:50% 50%"
        >${iconRecheck()}</span>
      </button>
    `;
  }
  
  
  function createNewTargetButton() {
    return `
      <button
        type="button"
        class="btn btn-ghost btn-sm btn-square"
        data-action="new-target"
        title="${escapeHTML(t("New Target"))}"
        aria-label="${escapeHTML(t("New Target"))}"
      >
        ${iconNewTarget()}
      </button>
    `;
  }

  /**
   * Toggle mode
   *
   * One button represents the current boolean state.
   * Order: mute | pause (recheck is appended by createControlButtons).
   */
  function createToggleButtons({ paused, muted }) {
    return `
      <button
        type="button"
        class="btn btn-ghost btn-sm btn-square"
        data-action="toggle_mute"
        title="${muted ? t("Unmute All") : t("Mute All")}"
        aria-pressed="${muted}"
      >
        ${muted ? iconMuteOn() : iconMuteOff()}
      </button>
  
      <button
        type="button"
        class="btn btn-ghost btn-sm btn-square"
        data-action="toggle_pause"
        title="${paused ? t("Resume All") : t("Pause All")}"
        aria-pressed="${paused}"
      >
        ${paused ? iconPauseOn() : iconPauseOff()}
      </button>
    `;
  }
  
  
  /**
   * Split mode
   *
   * Every action has its own button.
   * Order: mute | unmute | pause | resume (recheck is appended by createControlButtons).
   *
   * The buttons are ALWAYS visible.
   * There is intentionally no assumption about the current state.
   */
  function createSplitButtons() {
    return `
      <button
        type="button"
        class="btn btn-ghost btn-sm btn-square"
        data-action="mute"
        title="${escapeHTML(t("Mute All"))}"
      >
        ${iconMuteOn()}
      </button>
  
      <button
        type="button"
        class="btn btn-ghost btn-sm btn-square"
        data-action="unmute"
        title="${escapeHTML(t("Unmute All"))}"
      >
        ${iconMuteOff()}
      </button>
  
      <button
        type="button"
        class="btn btn-ghost btn-sm btn-square"
        data-action="pause"
        title="${escapeHTML(t("Pause All"))}"
      >
        ${iconPauseOn()}
      </button>
  
      <button
        type="button"
        class="btn btn-ghost btn-sm btn-square"
        data-action="resume"
        title="${escapeHTML(t("Resume All"))}"
      >
        ${iconPauseOff()}
      </button>
    `;
  }
  
  
  /* ------------------------------------------------------------------
   * Binding
   * ---------------------------------------------------------------- */
  
  export function bindControlButtons(
    root,
    {
      mode = "toggle",
      onRecheck,
      onPause,
      onMute,
      onNewTarget,
    } = {}
  ) {
    if (!(root instanceof Element)) {
      console.warn(
        "[HeaderControls] invalid root:",
        root
      );
      return;
    }
  
    if (!["toggle", "split"].includes(mode)) {
      throw new Error(
        `[HeaderControls] invalid mode: ${mode}`
      );
    }
  
    /*
     * Re-check
     */
    const recheck = root.querySelector(
      '[data-action="recheck"]'
    );
  
    bindOnce(recheck, "recheck", () => {
      if (recheck?.disabled || recheck?.dataset?.recheckBusy === "1") return;
      void Promise.resolve(onRecheck?.()).catch((err) => {
        console.warn("[HeaderControls] onRecheck error", err);
      });
    });

    const newTarget = root.querySelector('[data-action="new-target"]');
    bindOnce(newTarget, "newTarget", () => {
      onNewTarget?.();
    });
  
  
    /*
     * Pause
     */
    if (mode === "toggle") {
      bindTogglePause(root, onPause);
    } else {
      bindSplitPause(root, onPause);
    }
  
  
    /*
     * Mute
     */
    if (mode === "toggle") {
      bindToggleMute(root, onMute);
    } else {
      bindSplitMute(root, onMute);
    }
  }
  
  
  /* ------------------------------------------------------------------
   * Toggle
   * ---------------------------------------------------------------- */
  
  function bindTogglePause(root, onPause) {
    const button = root.querySelector(
      '[data-action="toggle_pause"]'
    );
  
    bindOnce(button, "togglePause", () => {
      const paused =
        button.getAttribute("aria-pressed") !== "true";
  
      updateTogglePauseButton(
        button,
        paused
      );
  
      onPause?.({
        action: paused ? "pause" : "resume",
        value: paused,
      });
    });
  }
  
  
  function bindToggleMute(root, onMute) {
    const button = root.querySelector(
      '[data-action="toggle_mute"]'
    );
  
    bindOnce(button, "toggleMute", () => {
      const muted =
        button.getAttribute("aria-pressed") !== "true";
  
      updateToggleMuteButton(
        button,
        muted
      );
  
      onMute?.({
        action: muted ? "mute" : "unmute",
        value: muted,
      });
    });
  }
  
  
  /* ------------------------------------------------------------------
   * Split
   * ---------------------------------------------------------------- */
  
  function bindSplitPause(root, onPause) {
    const pause = root.querySelector(
      '[data-action="pause"]'
    );
  
    const resume = root.querySelector(
      '[data-action="resume"]'
    );
  
    bindOnce(pause, "pause", () => {
      onPause?.({
        action: "pause",
      });
    });
  
    bindOnce(resume, "resume", () => {
      onPause?.({
        action: "resume",
      });
    });
  }
  
  
  function bindSplitMute(root, onMute) {
    const mute = root.querySelector(
      '[data-action="mute"]'
    );
  
    const unmute = root.querySelector(
      '[data-action="unmute"]'
    );
  
    bindOnce(mute, "mute", () => {
      onMute?.({
        action: "mute",
      });
    });
  
    bindOnce(unmute, "unmute", () => {
      onMute?.({
        action: "unmute",
      });
    });
  }
  
  
  /* ------------------------------------------------------------------
   * Toggle UI
   * ---------------------------------------------------------------- */
  
  function updateTogglePauseButton(
    button,
    paused
  ) {
    button.setAttribute(
      "aria-pressed",
      String(paused)
    );
  
    button.title = paused
      ? t("Resume")
      : t("Pause");
  
    button.innerHTML = paused
      ? iconPauseOn()
      : iconPauseOff();
  }
  
  
  function updateToggleMuteButton(
    button,
    muted
  ) {
    button.setAttribute(
      "aria-pressed",
      String(muted)
    );
  
    button.title = muted
      ? t("Unmute")
      : t("Mute");
  
    button.innerHTML = muted
      ? iconMuteOn()
      : iconMuteOff();
  }
  
  
  /* ------------------------------------------------------------------
   * Bind once
   * ---------------------------------------------------------------- */
  
  function bindOnce(
    button,
    name,
    handler
  ) {
    if (!button) {
      return;
    }
  
    const key = `bound${name}`;
  
    if (button.dataset[key] === "true") {
      return;
    }
  
    button.dataset[key] = "true";
  
    button.addEventListener(
      "click",
      handler
    );
  }
  