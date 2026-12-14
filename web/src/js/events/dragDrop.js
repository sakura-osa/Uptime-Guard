/**
 * Drag-and-drop for groups and cards.
 * Uses event delegation on a root element — bind once.
 */

/**
 * Exact ghost (tooltip bubbles stripped via `.drag-ghost--bare` in input.css).
 * Without stripping, Chrome includes DaisyUI tooltip ::before/::after boxes
 * (positioned above the card) in the setDragImage snapshot, which pads the
 * image on top and makes the shadow appear below the real card.
 *
 * Applied to every dashboard surface: compact, relaxed, aggregate-mobile cards,
 * and dense aggregate rows. Exact cursor offset (no DPR scaling) once the
 * snapshot matches the element's own box.
 */
function isBareGhostItem(item) {
  if (!item) return false;
  if (item.matches?.(".entity-row.dash-row")) return true;
  // entity-surface cards stamp data-surface-variant (compact | relaxed | aggregate-mobile)
  if (item.dataset?.surfaceVariant) return true;
  if (item.classList?.contains("entity-surface")) return true;
  return false;
}

/**
 * Cursor anchor inside the drag image, in the units setDragImage expects.
 * @returns {[number, number]}
 */
function getDragImageOffset(item, e, rect) {
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;
  // Bare ghosts match the element's rect — use the true pointer offset.
  if (isBareGhostItem(item)) return [x, y];

  // Fallback for any other draggable (e.g. group headers): leave a mild
  // DPR compensation in case tooltip chrome is still present.
  const dpr = window.devicePixelRatio || 1;
  return [x, y * dpr];
}

/**
 * Build the off-screen clone used by setDragImage().
 *
 * Layout CSS for dense aggregate rows is parent-scoped
 * (`.entity-entry > .dash-row` owns display:grid), so the row clone is
 * wrapped in an `.entity-entry` host. Without it the ghost collapses to
 * block layout: slots stack vertically, content overflows the fixed
 * height, and the drag image no longer matches the real row.
 *
 * @param {Element} item - the draggable source element
 * @param {DOMRect} rect - source bounding rect, measured before any class change
 * @returns {HTMLElement} element to append to document.body
 */
function createDragGhost(item, rect) {
  const clone = item.cloneNode(true);
  clone.classList.remove("dragging", "drop-target");
  clone.style.transform = "none";
  clone.style.transition = "none";
  clone.style.opacity = "1";
  clone.style.margin = "0";
  clone.style.pointerEvents = "none";

  const bare = isBareGhostItem(item);
  if (bare) clone.classList.add("drag-ghost--bare");

  const needsHost = item.parentElement?.classList.contains("entity-entry");
  const ghost = needsHost ? document.createElement("div") : clone;
  if (needsHost) {
    ghost.className = bare ? "entity-entry drag-ghost--bare" : "entity-entry";
    ghost.appendChild(clone);
    clone.style.height = `${rect.height}px`;
  }

  // Render at the row's real on-screen position (not off-screen) so Chrome
  // paints it before setDragImage snapshots it. z-index:-1 keeps it hidden
  // behind the opaque real row.
  ghost.style.position = "fixed";
  ghost.style.top = `${rect.top}px`;
  ghost.style.left = `${rect.left}px`;
  ghost.style.width = `${rect.width}px`;
  ghost.style.height = `${rect.height}px`;
  ghost.style.zIndex = "-1";
  ghost.style.pointerEvents = "none";

  // Global CSS sets `.dash-row { overflow: visible !important }`, which beats
  // a plain inline style — clip with !important on both elements.
  ghost.style.setProperty("overflow", "hidden", "important");
  clone.style.setProperty("overflow", "hidden", "important");
  return ghost;
}

/**
 * @param {object} opts
 * @param {Element} opts.root - usually #app
 * @param {import('../state/store.js').createStore extends Function ? any : any} opts.store
 * @param {(opts?: object) => Promise<void>} opts.reload - light reload after reorder
 */
export function bindDragDrop({ root, store, reload }) {
  if (!root) return () => {};

  function onDragStart(e) {
    const item = e.target.closest('[draggable="true"]');
    if (!item || !root.contains(item)) return;
    if (e.target.closest("button, a, input, select, textarea, label, .latency-sparkline")) {
      e.preventDefault();
      return;
    }
  
    // Build the drag-image clone BEFORE mutating any class on the source
    // element, so `rect` reflects the untouched row.
    const rect = item.getBoundingClientRect();
    const ghost = createDragGhost(item, rect);
    document.body.appendChild(ghost);

    const [ox, oy] = getDragImageOffset(item, e, rect);
    e.dataTransfer.setDragImage(ghost, ox, oy);
    setTimeout(() => ghost.remove(), 0);
  
    store.startDrag();
    item.classList.add("dragging");
  
    try {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", item.dataset.key || item.dataset.groupKey || "");
    } catch {
      /* IE / restricted */
    }
  }

  function onDragEnd(e) {
    const item = e.target.closest('[draggable="true"]');
    if (item) item.classList.remove("dragging");
    root.querySelectorAll(".drop-target").forEach((el) => el.classList.remove("drop-target"));
    store.endDrag();
  }

  function onDragOver(e) {
    const item = e.target.closest('[draggable="true"]');
    if (!item || !root.contains(item)) return;
    e.preventDefault();
    item.classList.add("drop-target");
  }

  function onDragLeave(e) {
    const item = e.target.closest('[draggable="true"]');
    if (item) item.classList.remove("drop-target");
  }

  function onDrop(e) {
    e.preventDefault();
    const target = e.target.closest('[draggable="true"]');
    if (!target || !root.contains(target)) return;
    target.classList.remove("drop-target");

    const dragged = root.querySelector(".dragging");
    if (!dragged || dragged === target) return;

    if (dragged.dataset.groupKey && target.dataset.groupKey) {
      const ok = store.reorderGroup(dragged.dataset.groupKey, target.dataset.groupKey);
      if (ok) reload({ showLoading: false, light: true });
      return;
    }

    if (dragged.dataset.key && target.dataset.key) {
      // Grouped mode: only reorder within the same group (no cross-group moves).
      // Flat mode: every row shares synthetic groupId __flat__ and may move freely;
      // also skip the guard when the store says flat in case DOM attrs lag.
      const isFlat =
        (typeof store.getGroupingMode === "function" && store.getGroupingMode() === "flat") ||
        dragged.dataset.groupBody === "__flat__" ||
        target.dataset.groupBody === "__flat__";
      if (!isFlat) {
        const gDrag = dragged.dataset.groupBody;
        const gTgt = target.dataset.groupBody;
        if (gDrag != null && gTgt != null && String(gDrag) !== String(gTgt)) {
          return;
        }
      }
      // If one side is a group header (groupKey) mixed with a card, ignore
      if (dragged.dataset.groupKey || target.dataset.groupKey) {
        return;
      }
      const ok = store.reorderCard(dragged.dataset.key, target.dataset.key);
      if (ok) reload({ showLoading: false, light: true });
    }
  }

  root.addEventListener("dragstart", onDragStart);
  root.addEventListener("dragend", onDragEnd);
  root.addEventListener("dragover", onDragOver);
  root.addEventListener("dragleave", onDragLeave);
  root.addEventListener("drop", onDrop);

  return function unbind() {
    root.removeEventListener("dragstart", onDragStart);
    root.removeEventListener("dragend", onDragEnd);
    root.removeEventListener("dragover", onDragOver);
    root.removeEventListener("dragleave", onDragLeave);
    root.removeEventListener("drop", onDrop);
  };
}
