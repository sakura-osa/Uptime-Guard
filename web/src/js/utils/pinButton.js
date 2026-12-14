/**
 * Pin / unpin toggle shared by the dashboard (View panel) and Analytics (Targets drawer): one icon (icons.js "pin"),
 * one size, one pressed look. Pinned = filled button, primary-coloured icon, full opacity; unpinned = faded.
 */
import { setToggleButtonPressed } from "./toggleButton.js";

/** Classes of a pin button (the markup of both pages uses exactly these, plus positioning). */
export const PIN_BUTTON_CLASSES = "btn btn-ghost btn-xs btn-square opacity-70 hover:opacity-100";

/**
 * @param {HTMLElement|null} button
 * @param {boolean} pinned
 * @param {{pinLabel?: string, unpinLabel?: string}} [labels] when given, title and aria-label name the action the next click does
 */
export function syncPinButton(button, pinned, { pinLabel, unpinLabel } = {}) {
  if (!button) return;
  setToggleButtonPressed(button, pinned);
  button.classList.toggle("opacity-70", !pinned);
  button.classList.toggle("opacity-100", pinned);
  if (pinLabel && unpinLabel) {
    const label = pinned ? unpinLabel : pinLabel;
    button.title = label;
    button.setAttribute("aria-label", label);
  }
}
