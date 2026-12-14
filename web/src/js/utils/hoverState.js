/**
 * Hover / focus state for the dashboard rows without `:has()`.
 *
 * Rules like `.entity-entry:has(.name-actions:hover)` make the browser re-evaluate :has() for every row each
 * time anything below it is inserted (a refresh inserts thousands of status-bar blocks), which was most of the
 * style-recalculation time of a refresh. The same effect is produced by marking the row from here:
 *
 *   HOST:has(.T:hover)         ->  HOST.ug-h-T
 *   HOST:has(.T:focus-within)  ->  HOST.ug-f-T
 *
 * where HOST is the closest dashboard row/card above the trigger `.T`.
 */

/** Trigger classes used by the stylesheet (`.ug-h-<name>` / `.ug-f-<name>`). */
export const HOVER_TRIGGERS = Object.freeze([
  "name-actions",
  "status-container",
  "entity-surface-actions-wrap",
  "entity-surface-actions",
  "type-badge-tooltip",
  "tooltip",
]);

/** Elements that carry the marker classes. */
export const HOVER_HOSTS =
  ".entity-entry, .entity-row, .group-header, .dash-row, .entity-surface, .entity-surface--aggregate-mobile";

/**
 * Marker classes that `target` (and its ancestors acting as triggers) imply, per host.
 * @param {Element | null} target element under the pointer / focused element
 * @param {"h" | "f"} kind
 * @returns {Map<Element, Set<string>>}
 */
export function markersFor(target, kind) {
  /** @type {Map<Element, Set<string>>} */
  const wanted = new Map();
  for (let node = target; node && node.nodeType === 1; node = node.parentElement) {
    for (const trigger of HOVER_TRIGGERS) {
      if (!node.classList.contains(trigger)) continue;
      for (let host = node.parentElement; host; host = host.parentElement) {
        if (!host.matches(HOVER_HOSTS)) continue;
        let set = wanted.get(host);
        if (!set) wanted.set(host, (set = new Set()));
        set.add(`ug-${kind}-${trigger}`);
      }
    }
  }
  return wanted;
}

/** Creates the tracker for one document. */
export function createHoverState(doc = document) {
  /** @type {Record<"h" | "f", Map<Element, Set<string>>>} */
  const current = { h: new Map(), f: new Map() };

  function apply(kind, target) {
    const wanted = markersFor(target, kind);
    for (const [host, classes] of current[kind]) {
      const keep = wanted.get(host);
      for (const cls of classes) if (!keep || !keep.has(cls)) host.classList.remove(cls);
    }
    for (const [host, classes] of wanted) {
      const had = current[kind].get(host);
      for (const cls of classes) if (!had || !had.has(cls)) host.classList.add(cls);
    }
    current[kind] = wanted;
  }

  const onOver = (e) => apply("h", /** @type {Element} */ (e.target));
  const onOut = (e) => apply("h", /** @type {Element | null} */ (e.relatedTarget));
  const onFocus = () => apply("f", doc.activeElement);

  return {
    install() {
      doc.addEventListener("pointerover", onOver, { passive: true });
      doc.addEventListener("pointerout", onOut, { passive: true });
      doc.addEventListener("focusin", onFocus, { passive: true });
      doc.addEventListener("focusout", () => queueMicrotask(onFocus), { passive: true });
    },
    /** Re-applies the markers after the DOM was re-rendered under a stationary pointer / focus. */
    resync() {
      // A re-render rewrites class attributes (and replaces nodes), so what was tracked is gone: start clean.
      current.h = new Map();
      current.f = new Map();
      const hovered = [...doc.querySelectorAll(":hover")].pop() ?? null;
      apply("h", hovered);
      apply("f", doc.activeElement === doc.body ? null : doc.activeElement);
    },
  };
}

let shared = null;

/** Installs the document-level listeners once. */
export function installHoverState() {
  if (typeof document === "undefined") return;
  if (!shared) {
    shared = createHoverState(document);
    shared.install();
  }
}

/** Call after re-rendering rows; a no-op until installHoverState() ran. */
export function resyncHoverState() {
  shared?.resync();
}
