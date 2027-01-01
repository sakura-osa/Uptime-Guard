/**
 * Behaviour of a Cron expression field (design 16.6): presets, debounced preview from the server, localized errors.
 *
 * It binds to elements that already exist in the page; it creates no markup. The server is the only place that
 * understands Cron (same rules as saving), so the preview is a request, not a re-implementation.
 */
import { t } from "../i18n.js";
import { describeScheduleError } from "../utils/scheduleErrors.js";

/** Presets offered next to the expression; choosing one only fills the expression field. */
export const CRON_PRESETS = [
  { value: "* * * * *", label: () => t("Every minute") },
  { value: "*/5 * * * *", label: () => t("Every 5 minutes") },
  { value: "0 * * * *", label: () => t("Every hour") },
  { value: "0 */2 * * *", label: () => t("Every 2 hours") },
  { value: "0 2 * * *", label: () => t("Daily at 02:00") },
  { value: "30 3 * * *", label: () => t("Daily at 03:30") },
  { value: "0 8,20 * * *", label: () => t("Daily at 08:00 and 20:00") },
  { value: "0 9 * * 1-5", label: () => t("Weekdays at 09:00") },
  { value: "0 9-17 * * 1-5", label: () => t("Weekdays hourly from 09:00 to 17:00") },
  { value: "*/15 9-17 * * 1-5", label: () => t("Weekdays every 15 minutes from 09:00 to 17:45") },
  { value: "0 0 * * 0", label: () => t("Weekly, Sunday 00:00") },
  { value: "0 10 * * 6,0", label: () => t("Weekends at 10:00") },
  { value: "0 0 1 * *", label: () => t("Monthly, 1st at 00:00") },
  { value: "0 0 1,15 * *", label: () => t("Monthly, 1st and 15th at 00:00") },
  { value: "0 0 1 1,4,7,10 *", label: () => t("Quarterly, 1st at 00:00") },
  { value: "0 0 1 1 *", label: () => t("Yearly, January 1 at 00:00") },
];

const CUSTOM = "";

/**
 * @param {{
 *   input: HTMLInputElement,
 *   preset?: HTMLSelectElement | null,
 *   previewEl?: HTMLElement | null,
 *   errorEl?: HTMLElement | null,
 *   warningEl?: HTMLElement | null,
 *   preview: (cron: string, signal?: AbortSignal) => Promise<any>,
 *   formatTime?: (iso: string) => string,
 *   formatPreview?: (res: any) => string,
 *   delayMs?: number,
 * }} opts
 */
export function mountCronInput({ input, preset, previewEl, errorEl, warningEl, preview, formatTime = (v) => v, formatPreview = null, delayMs = 300 }) {
  let timer = null;
  let ticket = 0;
  let valid = true;
  let controller = null;

  function fillPresets() {
    if (!preset) return;
    preset.innerHTML = "";
    const doc = preset.ownerDocument;
    const custom = doc.createElement("option");
    custom.value = CUSTOM;
    custom.textContent = t("Custom");
    preset.appendChild(custom);
    for (const p of CRON_PRESETS) {
      const o = doc.createElement("option");
      o.value = p.value;
      o.textContent = p.label();
      preset.appendChild(o);
    }
    syncPreset();
  }

  function syncPreset() {
    if (!preset) return;
    const match = CRON_PRESETS.find((p) => p.value === input.value.trim());
    preset.value = match ? match.value : CUSTOM;
  }

  function show(el, text, on = true) {
    if (!el) return;
    el.textContent = on ? text : "";
    el.classList.toggle("hidden", !on || !text);
  }

  function render(res) {
    if (!res || res.valid === false) {
      valid = false;
      const first = res && Array.isArray(res.errors) ? res.errors[0] : null;
      let detail = {};
      if (typeof first === "string") detail = { code: first };
      else if (first && typeof first === "object") detail = first;
      else if (res && res.detail && typeof res.detail === "object") detail = res.detail;
      show(errorEl, describeScheduleError({ detail }));
      show(previewEl, "", false);
      show(warningEl, "", false);
      return;
    }
    valid = true;
    show(errorEl, "", false);
    if (typeof formatPreview === "function") {
      show(previewEl, formatPreview(res) || "", true);
    } else {
      const runs = (res.next || []).slice(0, 3).map((n) => formatTime(n.start));
      show(
        previewEl,
        runs.length ? t("Next runs: {{runs}}", { runs: runs.join(" · ") }) : t("No upcoming run."),
      );
    }
    const warnings = res.warnings || [];
    let warnText = "";
    if (warnings.includes("always_active")) {
      warnText = t("Merged windows cover the whole preview range — this rule is effectively always active.");
    } else if (warnings.includes("high_frequency")) {
      warnText = t("This schedule runs often. Each run is a heavy database operation: check the run duration in the log.");
    }
    show(warningEl, warnText);
  }

  async function run() {
    const mine = ++ticket;
    controller?.abort();
    controller = new AbortController();
    const cron = input.value.trim();
    if (!cron) {
      valid = false;
      show(errorEl, t("Invalid Cron expression."));
      show(previewEl, "", false);
      return;
    }
    try {
      const res = await preview(cron, controller.signal);
      if (mine === ticket) render(res);
    } catch (err) {
      if (mine !== ticket || err?.name === "AbortError") return;
      // The preview is a convenience: a failed request must not block editing.
      valid = true;
      show(previewEl, "", false);
    }
  }

  function schedule() {
    syncPreset();
    clearTimeout(timer);
    timer = setTimeout(run, delayMs);
  }

  input.addEventListener("input", schedule);
  preset?.addEventListener("change", () => {
    if (preset.value === CUSTOM) return;
    input.value = preset.value;
    syncPreset();
    void run();
    // The page saves on "change": let it know the value changed.
    const View = input.ownerDocument?.defaultView;
    input.dispatchEvent(new (View?.Event || Event)("change", { bubbles: true }));
  });
  fillPresets();

  return {
    /** Set the stored value (no save is triggered) and show its preview. */
    setValue(cron) {
      input.value = cron ?? "";
      syncPreset();
      return run();
    },
    getValue: () => input.value.trim(),
    /** False while the last preview said the expression is not acceptable. */
    isValid: () => valid,
    refresh: fillPresets, // re-label the presets after a language change
    /** Resolves when the preview of the current value is shown (tests, and the save that follows an edit). */
    flush: () => {
      clearTimeout(timer);
      return run();
    },
  };
}
