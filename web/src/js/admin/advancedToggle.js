/**
 * Settings "Advanced" toggle: shows the advanced-only settings ([data-advanced-setting]) and always says which mode
 * is active: aria-pressed, a filled button and the label "Advanced: On" / "Advanced: Off".
 */
import { onLanguageChange, t } from "../i18n.js";
import { setToggleButtonPressed } from "../utils/toggleButton.js";

/**
 * @param {{button: HTMLElement|null, root?: ParentNode}} options
 * @returns {{isOn: () => boolean, set: (on: boolean) => void, dispose: () => void}|null}
 */
export function bindAdvancedToggle({ button, root = document }) {
  if (!button) return null;
  let on = false;

  const paint = () => {
    root.querySelectorAll("[data-advanced-setting]").forEach((item) => {
      item.classList.toggle("hidden", !on);
    });
    setToggleButtonPressed(button, on);
    // The label is set here, not by the DOM translation layer (the button carries data-i18n-ignore), so it follows
    // both the mode and the language.
    button.textContent = on ? t("Advanced: On") : t("Advanced: Off");
  };

  const onClick = () => {
    on = !on;
    paint();
  };
  button.addEventListener("click", onClick);
  const stopLanguage = onLanguageChange(paint);
  paint();

  return {
    isOn: () => on,
    set(next) {
      on = Boolean(next);
      paint();
    },
    dispose() {
      button.removeEventListener("click", onClick);
      stopLanguage();
    },
  };
}
