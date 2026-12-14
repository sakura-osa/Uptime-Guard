/**
 * Updates a live DOM subtree to match new HTML without replacing nodes that did not change.
 *
 * `parent.innerHTML = html` throws away every node, so each refresh tick re-parses, re-styles and re-lays-out the
 * whole dashboard and loses hover / focus / open-<details> state. Morphing keeps the nodes that are still right.
 * The result is always the same tree `innerHTML = html` would have produced (except inside "opaque" nodes, which
 * the caller promises to refresh itself), so it is safe to use anywhere a full replace was used.
 *
 * Children are matched by a stable key (`data-key`, `data-group-id`, `id`) when they have one, by position otherwise.
 */

const KEY_ATTRS = ["data-key", "data-group-id", "id"];

/** @param {Node} node @returns {string | null} */
function keyOf(node) {
  if (node.nodeType !== 1) return null;
  for (const attr of KEY_ATTRS) {
    const v = /** @type {Element} */ (node).getAttribute(attr);
    if (v) return `${attr}=${v}`;
  }
  return null;
}

/** @param {Element} oldEl @param {Element} newEl */
function syncAttributes(oldEl, newEl) {
  for (const { name } of [...oldEl.attributes]) {
    if (!newEl.hasAttribute(name)) oldEl.removeAttribute(name);
  }
  for (const { name, value } of [...newEl.attributes]) {
    if (oldEl.getAttribute(name) !== value) oldEl.setAttribute(name, value);
  }
}

/** Live form state lives in properties, not attributes: copy it from the new element. */
function syncFormState(oldEl, newEl) {
  const tag = oldEl.nodeName;
  if (tag === "INPUT") {
    const o = /** @type {HTMLInputElement} */ (oldEl);
    const n = /** @type {HTMLInputElement} */ (newEl);
    if (o.checked !== n.checked) o.checked = n.checked;
    if (o.value !== n.value) o.value = n.value;
  } else if (tag === "TEXTAREA") {
    const o = /** @type {HTMLTextAreaElement} */ (oldEl);
    if (o.value !== newEl.textContent) o.value = newEl.textContent ?? "";
  } else if (tag === "OPTION") {
    const o = /** @type {HTMLOptionElement} */ (oldEl);
    const n = /** @type {HTMLOptionElement} */ (newEl);
    if (o.selected !== n.selected) o.selected = n.selected;
  } else if (tag === "DETAILS") {
    const o = /** @type {HTMLDetailsElement} */ (oldEl);
    if (o.open !== newEl.hasAttribute("open")) o.open = newEl.hasAttribute("open");
  }
}

/** Can `oldNode` be turned into `newNode` in place? */
function sameKind(oldNode, newNode) {
  if (oldNode.nodeType !== newNode.nodeType) return false;
  if (oldNode.nodeType === 1) return oldNode.nodeName === newNode.nodeName;
  return true; // text / comment
}

/**
 * @param {Element} oldEl
 * @param {Element} newEl
 * @param {(oldEl: Element, newEl: Element) => boolean} isOpaque
 */
function morphElement(oldEl, newEl, isOpaque) {
  syncAttributes(oldEl, newEl);
  syncFormState(oldEl, newEl);
  if (isOpaque(oldEl, newEl)) return;
  morphChildren(oldEl, newEl, isOpaque);
}

/** @param {Node} oldParent @param {Node} newParent @param {(a: Element, b: Element) => boolean} isOpaque */
function morphChildren(oldParent, newParent, isOpaque) {
  const oldKids = [...oldParent.childNodes];
  const keyed = new Map();
  for (const kid of oldKids) {
    const k = keyOf(kid);
    if (k && !keyed.has(k)) keyed.set(k, kid);
  }
  const used = new Set();
  let cursor = 0; // next unkeyed old child to consider

  /** The old node that should come next in the parent; everything before it is already final. */
  let ref = oldParent.firstChild;

  for (const newKid of [...newParent.childNodes]) {
    const k = keyOf(newKid);
    /** @type {Node | undefined} */
    let match;

    if (k) {
      const candidate = keyed.get(k);
      if (candidate && !used.has(candidate) && sameKind(candidate, newKid)) match = candidate;
    } else {
      while (cursor < oldKids.length) {
        const candidate = oldKids[cursor];
        if (used.has(candidate) || keyOf(candidate)) {
          cursor += 1;
          continue;
        }
        if (sameKind(candidate, newKid)) {
          match = candidate;
          cursor += 1;
        }
        break; // a different kind stays for a later new child; this one gets a fresh node
      }
    }

    if (match) {
      used.add(match);
      if (match === ref) ref = ref.nextSibling;
      else oldParent.insertBefore(match, ref); // moved
      if (match.nodeType === 1) {
        morphElement(/** @type {Element} */ (match), /** @type {Element} */ (newKid), isOpaque);
      } else if (match.nodeValue !== newKid.nodeValue) {
        match.nodeValue = newKid.nodeValue;
      }
    } else {
      oldParent.insertBefore(newKid.cloneNode(true), ref);
    }
  }

  for (const kid of oldKids) {
    if (!used.has(kid) && kid.parentNode === oldParent) oldParent.removeChild(kid);
  }
}

/**
 * Make `parent`'s children equal to `html`.
 *
 * @param {Element} parent
 * @param {string} html
 * @param {{ isOpaque?: (oldEl: Element, newEl: Element) => boolean }} [opts]
 *   isOpaque: elements whose children the caller keeps up to date itself (attributes are still synced).
 */
export function morphInto(parent, html, opts = {}) {
  const tpl = parent.ownerDocument.createElement("template");
  tpl.innerHTML = html;
  morphChildren(parent, tpl.content, opts.isOpaque ?? (() => false));
}
