/**
 * Pressed look shared by every toggle button (design: Information Architecture & Navigation Design, action bars):
 * aria-pressed for assistive tech, a filled button (daisyUI btn-active) and highlighted text for everyone else.
 * Callers add their own label or icon change on top.
 */
export function setToggleButtonPressed(button, pressed) {
  if (!button) return;
  button.setAttribute("aria-pressed", String(Boolean(pressed)));
  button.classList.toggle("btn-active", Boolean(pressed));
  button.classList.toggle("text-primary", Boolean(pressed));
}
