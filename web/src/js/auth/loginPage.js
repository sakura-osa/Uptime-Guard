import { createLanguageMenu, destroyLanguageMenu, onLanguageChange, t } from "../i18n.js";

let activeLogin = null;

function createField(doc, { id, labelText, type, value = "", autocomplete }) {
  const label = doc.createElement("label");
  label.className = "form-control flex flex-col gap-1";

  const caption = doc.createElement("span");
  caption.className = "label py-0 mb-1";
  const captionText = doc.createElement("span");
  captionText.className = "text-caption";
  captionText.textContent = labelText;
  caption.append(captionText);

  const input = doc.createElement("input");
  input.id = id;
  input.name = id;
  input.type = type;
  input.value = value;
  input.autocomplete = autocomplete;
  input.className = "input input-bordered input-sm w-full";
  input.required = type === "password";

  label.append(caption, input);
  return { label, input, caption: captionText };
}

export function requestApiLogin({ invalid = false, onRememberChoice } = {}) {
  const doc = globalThis.document;
  if (!doc?.body) return Promise.resolve("");

  if (activeLogin) {
    doc.body.classList.add("ug-glass");
    if (invalid) activeLogin.setError("Invalid API access token. Please check and try again.");
    return activeLogin.promise;
  }

  const hadGlassOptIn = doc.body.classList.contains("ug-glass");
  const overlay = doc.createElement("main");
  overlay.dataset.apiLogin = "true";
  overlay.className = "modal modal-open z-[9999]";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-labelledby", "api-login-title");

  const panel = doc.createElement("section");
  panel.className = "modal-box max-w-md";

  const body = doc.createElement("div");
  body.className = "flex flex-col gap-3";

  const brand = doc.createElement("p");
  brand.className = "text-caption font-semibold uppercase tracking-wide text-primary";
  brand.textContent = t("Uptime Guard");

  const topbar = doc.createElement("div");
  topbar.className = "flex items-center justify-between gap-4";
  const languageMenu = createLanguageMenu();
  topbar.append(brand, languageMenu);

  const title = doc.createElement("h1");
  title.id = "api-login-title";
  title.className = "text-title font-semibold";
  title.textContent = t("Sign in to Uptime Guard");

  const description = doc.createElement("p");
  description.className = "text-caption text-muted";
  description.textContent = t("Enter the server API access token to continue.");

  const form = doc.createElement("form");
  form.className = "flex flex-col gap-3";
  form.dataset.apiLoginForm = "true";

  const username = createField(doc, {
    id: "api-login-username",
    labelText: t("Username"),
    type: "text",
    value: "admin",
    autocomplete: "username",
  });
  username.input.readOnly = true;
  username.input.setAttribute("aria-describedby", "api-login-help");

  const token = createField(doc, {
    id: "api-login-token",
    labelText: t("API access token"),
    type: "password",
    autocomplete: "current-password",
  });

  const rememberLabel = doc.createElement("label");
  rememberLabel.className = "form-control flex flex-row items-center gap-2";
  const remember = doc.createElement("input");
  remember.id = "api-login-remember";
  remember.name = "remember";
  remember.type = "checkbox";
  remember.className = "checkbox checkbox-primary checkbox-sm";
  const rememberText = doc.createElement("span");
  rememberText.className = "text-body";
  rememberLabel.append(remember, rememberText);

  const help = doc.createElement("p");
  help.id = "api-login-help";
  help.className = "text-caption text-muted mt-1";
  help.textContent = t("The username is fixed to admin; access is granted by the API token.");

  const note = doc.createElement("p");
  note.id = "api-login-note";
  note.className = "text-caption text-muted";
  note.textContent = t("Your API token is kept in this browser tab only.");

  const error = doc.createElement("p");
  error.className = "alert alert-error text-body";
  error.setAttribute("role", "alert");
  error.setAttribute("aria-live", "assertive");
  error.hidden = true;

  const submit = doc.createElement("button");
  submit.type = "submit";
  submit.className = "btn btn-primary btn-sm w-full";
  submit.textContent = t("Sign in");

  const setError = (key) => {
    errorKey = key;
    error.textContent = key ? t(key) : "";
    error.hidden = !key;
  };

  let errorKey = "";
  const updateCopy = () => {
    brand.textContent = t("Uptime Guard");
    title.textContent = t("Sign in to Uptime Guard");
    description.textContent = t("Enter the server API access token to continue.");
    username.caption.textContent = t("Username");
    token.caption.textContent = t("API access token");
    rememberText.textContent = t("Keep me logged in");
    help.textContent = t("The username is fixed to admin; access is granted by the API token.");
    note.textContent = remember.checked
      ? t("Your API token will be saved in this browser and persist after you close it.")
      : t("Your API token is kept in this browser tab only.");
    submit.textContent = t("Sign in");
    if (errorKey) error.textContent = t(errorKey);
  };

  updateCopy();
  remember.addEventListener("change", updateCopy);
  const stopLanguageChange = onLanguageChange(updateCopy);
  form.append(username.label, token.label, rememberLabel, help, note, error, submit);
  body.append(topbar, title, description, form);
  panel.append(body);
  overlay.append(panel);
  doc.body.append(overlay);
  doc.body.classList.add("ug-glass");

  let resolveLogin;
  const promise = new Promise((resolve) => {
    resolveLogin = resolve;
  });
  activeLogin = { promise, resolve: resolveLogin, setError };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const value = token.input.value.trim();
    if (!value) {
      setError("Please enter your API access token.");
      token.input.focus();
      return;
    }

    onRememberChoice?.(remember.checked);
    overlay.remove();
    if (hadGlassOptIn) doc.body.classList.add("ug-glass");
    else doc.body.classList.remove("ug-glass");
    stopLanguageChange();
    destroyLanguageMenu(languageMenu);
    const current = activeLogin;
    activeLogin = null;
    current?.resolve(value);
  });

  if (invalid) setError("Invalid API access token. Please check and try again.");
  token.input.focus();
  return promise;
}
