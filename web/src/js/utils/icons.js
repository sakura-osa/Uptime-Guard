/**
 * Default target/group icons (SVG data-URIs).
 * Pure helpers — not part of /config.json.
 */

function _svgIcon(paths, stroke = "#64748b") {
  const body = Array.isArray(paths) ? paths.join("") : paths;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" ` +
    `stroke="${stroke}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">` +
    `${body}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export const DEFAULT_GROUP_ICON = _svgIcon(
  ['<path d="M3 7h18"/>', '<path d="M3 12h18"/>', '<path d="M3 17h18"/>'],
  "#6366f1"
);

export const CHECK_TYPE_DEFAULT_ICONS = Object.freeze({
  HTTP: _svgIcon(
    ['<circle cx="12" cy="12" r="9"/>', '<path d="M3 12h18"/>', '<path d="M12 3a15 15 0 0 1 0 18"/>', '<path d="M12 3a15 15 0 0 0 0 18"/>'],
    "#22c55e"
  ),
  HTTP_TIMESTAMP: _svgIcon(
    ['<circle cx="12" cy="12" r="9"/>', '<path d="M12 7v5l3 2"/>'],
    "#0ea5e9"
  ),
  HTTP_PROXY: _svgIcon(
    ['<path d="M7 8h10v8H7z"/>', '<path d="M4 12h3"/>', '<path d="M17 12h3"/>'],
    "#a855f7"
  ),
  CONTENT_MATCH: _svgIcon(
    ['<path d="M6 4h12v16H6z"/>', '<path d="M9 9h6"/>', '<path d="M9 13h6"/>', '<path d="M9 17h4"/>'],
    "#3b82f6"
  ),
  CHANGE_DETECTION: _svgIcon(
    ['<path d="M4 12a8 8 0 0 1 14-5"/>', '<path d="M20 12a8 8 0 0 1-14 5"/>', '<path d="M18 4v5h-5"/>', '<path d="M6 20v-5h5"/>'],
    "#f59e0b"
  ),
  HTTP_STATUS: _svgIcon(
    ['<rect x="6" y="6" width="12" height="12" rx="2"/>', '<path d="M9 12h6"/>'],
    "#16a34a"
  ),
  HTTP_LATENCY: _svgIcon(
    ['<path d="M13 2L4 14h7l-1 8 10-14h-7l1-6z"/>'],
    "#d946ef"
  ),
  HTTP_HEADER: _svgIcon(
    ['<path d="M4 6h16"/>', '<path d="M4 12h10"/>', '<path d="M4 18h14"/>'],
    "#6366f1"
  ),
  TCP_PORT: _svgIcon(
    ['<rect x="3" y="8" width="18" height="10" rx="2"/>', '<path d="M7 8V6a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v2"/>'],
    "#57534e"
  ),
  TLS_CERT: _svgIcon(
    ['<rect x="5" y="11" width="14" height="10" rx="2"/>', '<path d="M8 11V8a4 4 0 0 1 8 0v3"/>'],
    "#06b6d4"
  ),
  DNS: _svgIcon(
    ['<circle cx="12" cy="12" r="3"/>', '<path d="M12 2v3"/>', '<path d="M12 19v3"/>', '<path d="M2 12h3"/>', '<path d="M19 12h3"/>'],
    "#8b5cf6"
  ),
});

/** Resolve target icon: custom icon_url → check_type default → HTTP default */
export function resolveTargetIcon(item = {}, checkType) {
  const custom = item?.icon_url;
  if (custom && String(custom).trim()) return String(custom).trim();
  const t = checkType || item?.check_type || "HTTP";
  return CHECK_TYPE_DEFAULT_ICONS[t] || CHECK_TYPE_DEFAULT_ICONS.HTTP;
}

/** Resolve group icon: custom → DEFAULT_GROUP_ICON */
export function resolveGroupIcon(group = {}) {
  const custom = group?.icon_url;
  if (custom && String(custom).trim()) return String(custom).trim();
  return DEFAULT_GROUP_ICON;
}


/**
 * Small UI icons.
 *
 * Unified:
 * - 12 × 12 px
 * - 24 × 24 viewBox
 * - currentColor
 * - 2px stroke
 * - round caps / joins
 * - aria-hidden
 */

// const iconSvg = (path) =>
//   `<svg width="16" height="16" viewBox="0 0 24 24"
//     fill="none" stroke="currentColor" stroke-width="2"
//     stroke-linecap="round" stroke-linejoin="round"
//     aria-hidden="true">${path}</svg>`;

const iconSvg = (path, px = 16) =>
  `<svg width="${px}" height="${px}" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" stroke-width="2"
    stroke-linecap="round" stroke-linejoin="round"
    aria-hidden="true">${path}</svg>`;


/* -------------------------------------------------------------------------- */
/* Report icons                                                               */
/* -------------------------------------------------------------------------- */
export function iconShowDrawer() {
  return iconSvg(
    `
      <rect x="3" y="3" width="20" height="20" rx="2" ry="2" />
      <line x1="9" y1="3" x2="9" y2="21" />
      <path d="M13 8l4 4-4 4" />
    `
    , 24);

}

export function iconHideDrawer() {
  return iconSvg(
    `
    <rect x="3" y="3" width="20" height="20" rx="2" ry="2" />
    <line x1="9" y1="3" x2="9" y2="21" />
    <path d="M17 16l-4-4 4-4" />
    `
    , 24);
}

/* -------------------------------------------------------------------------- */
/* Notification / control icons                                               */
/* -------------------------------------------------------------------------- */

/** New target — Bootstrap Icons bi-plus-circle (16×16, fill). */
export function iconNewTarget() {
  return `<svg width="16" height="16" viewBox="0 0 16 16"
    fill="currentColor" xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true">
  <path d="M8 15A7 7 0 1 1 8 1a7 7 0 0 1 0 14m0 1A8 8 0 1 0 8 0a8 8 0 0 0 0 16"/>
  <path d="M8 4a.5.5 0 0 1 .5.5v3h3a.5.5 0 0 1 0 1h-3v3a.5.5 0 0 1-1 0v-3h-3a.5.5 0 0 1 0-1h3v-3A.5.5 0 0 1 8 4"/>
</svg>`;
}

/** Muted / notifications off — Bootstrap Icons bi-bell-slash (16×16, fill). */
export function iconMuteOn() {
  return `<svg width="16" height="16" viewBox="0 0 16 16"
    fill="currentColor" xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true">
  <path d="M5.164 14H15c-.299-.199-.557-.553-.78-1-.9-1.8-1.22-5.12-1.22-6q0-.396-.06-.776l-.938.938c.02.708.157 2.154.457 3.58.161.767.377 1.566.663 2.258H6.164zm5.581-9.91a4 4 0 0 0-1.948-1.01L8 2.917l-.797.161A4 4 0 0 0 4 7c0 .628-.134 2.197-.459 3.742q-.075.358-.166.718l-1.653 1.653q.03-.055.059-.113C2.679 11.2 3 7.88 3 7c0-2.42 1.72-4.44 4.005-4.901a1 1 0 1 1 1.99 0c.942.19 1.788.645 2.457 1.284zM10 15a2 2 0 1 1-4 0zm-9.375.625a.53.53 0 0 0 .75.75l14.75-14.75a.53.53 0 0 0-.75-.75z"/>
</svg>`;
}

/** Unmuted / notifications on — Bootstrap Icons bi-bell (16×16, fill). */
export function iconMuteOff() {
  return `<svg width="16" height="16" viewBox="0 0 16 16"
    fill="currentColor" xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true">
  <path d="M8 16a2 2 0 0 0 2-2H6a2 2 0 0 0 2 2M8 1.918l-.797.161A4 4 0 0 0 4 6c0 .628-.134 2.197-.459 3.742-.16.767-.376 1.566-.663 2.258h10.244c-.287-.692-.502-1.49-.663-2.258C12.134 8.197 12 6.628 12 6a4 4 0 0 0-3.203-3.92zM14.22 12c.223.447.481.801.78 1H1c.299-.199.557-.553.78-1C2.68 10.2 3 6.88 3 6c0-2.42 1.72-4.44 4.005-4.901a1 1 0 1 1 1.99 0A5 5 0 0 1 13 6c0 .88.32 4.2 1.22 6"/>
</svg>`;
}

export function iconDndMute() {
  return iconSvg(
    '<path d="M20.354 15.354A9 9 0 1 1 8.646 3.646 9 9 0 0 0 20.354 15.354Z"/>',
  );
}

export function iconPauseOn() {
  return iconSvg(
    '<path d="M7 4v16M17 4v16"/>',
  );
}

export function iconPauseOff() {
  return iconSvg(
    '<path d="m8 5 11 7-11 7V5Z"/>',
  );
}

export function iconRecheck() {
  // Circular arrow centered on 24×24 at (12,12). Spin host is a 16×16 square.
  return iconSvg(
    '<path d="M21 12a9 9 0 1 1-3-6.7"/>' +
    '<path d="M21 3v6h-6"/>',
  );
}


export function iconExternal() {
  return iconSvg(
    `<path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4m-8-2 8-8m0 0v5m0-5h-5"/>`,
    14,
  );
}

/** Enter fullscreen — SVG Repo "full-screen-two" (stroke, matches peer controls). */
export function iconFullscreen() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M30 6H42V18"/>
  <path d="M18 6H6V18"/>
  <path d="M30 42H42V30"/>
  <path d="M18 42H6V30"/>
  <path d="M42 6L29 19"/>
  <path d="M19 29L6 42"/>
</svg>`;
}

/** Exit fullscreen — SVG Repo "off-screen-two" (stroke, matches peer controls). */
export function iconFullscreenExit() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M41 19H29V7"/>
  <path d="M18 6H6V18"/>
  <path d="M30 42H42V30"/>
  <path d="M7 29H19V41"/>
  <path d="M42 6L29 19"/>
  <path d="M19 29L6 42"/>
</svg>`;
}

/** Modal close — compact × matching control-button glyph size. */
export function iconClose() {
  return iconSvg(
    '<path d="M18 6 6 18M6 6l12 12"/>',
    14,
  );
}

export function iconPrevious() {
  return iconSvg(
    '<path d="m15 18-6-6 6-6"/>',
  );
}

export function iconNext() {
  return iconSvg(
    '<path d="m9 18 6-6-6-6"/>',
  );
}

/* -------------------------------------------------------------------------- */
/* Action icons                                                                */
/* -------------------------------------------------------------------------- */

export function iconEdit() {
  return iconSvg(
    '<path d="M12 20h9"/>' +
    '<path d="m16.5 3.5 4 4L7 21H3v-4L16.5 3.5Z"/>',
  );
}

export function iconEditSmall() {
  return iconSvg(
    '<path d="M12 20h9"/>' +
    '<path d="m16.5 3.5 4 4L7 21H3v-4L16.5 3.5Z"/>',
    12,
  );
}

export function iconInfo() {
  return iconSvg(
    '<circle cx="12" cy="12" r="9"/>' +
    '<path d="M12 11v5m0-8h.01"/>',
  );
}

export function iconInfoSmall() {
  return iconSvg(
    '<circle cx="12" cy="12" r="9"/>' +
    '<path d="M12 11v5m0-8h.01"/>',
    12,
  );
}

export function iconReport() {
  return iconSvg(
    '<path d="M3 3v18h18"/>' +
    '<path d="M7 14l3-3 3 2 5-6"/>',
  );
}

export function iconReportSmall() {
  return iconSvg(
    '<path d="M3 3v18h18"/>' +
    '<path d="M7 14l3-3 3 2 5-6"/>',
    12,
  );
}

/** Horizontal ellipsis — used as the collapsed "more actions" affordance. */
export function iconMoreSmall() {
  return iconSvg(
    '<circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/>' +
    '<circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/>' +
    '<circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none"/>',
    12,
  );
}

/* -------------------------------------------------------------------------- */
/* Dashboard list toolbar extras (groups / charts / chevron)                  */
/* Mode/layout icons: use existing iconRelaxed|Compact|Aggregated|Grouped|Flat */
/* -------------------------------------------------------------------------- */

/** Expand / collapse all groups. */
export function iconGroups(px = 16) {
  return iconSvg(
    '<path d="M4 6h6v6H4V6Zm10 0h6v6h-6V6ZM4 16h6v4H4v-4Zm10 0h6v4h-6v-4Z"/>',
    px,
  );
}

/** Expand all. Used by Groups / Charts action segments. */
export function iconExpandAll(px = 16) {
  return `<svg xmlns="http://www.w3.org/2000/svg"
    width="${px}" height="${px}" viewBox="0 0 16 16"
    fill="currentColor" aria-hidden="true">
    <path fill-rule="evenodd" d="M1 8a.5.5 0 0 1 .5-.5h13a.5.5 0 0 1 0 1h-13A.5.5 0 0 1 1 8M7.646.146a.5.5 0 0 1 .708 0l2 2a.5.5 0 0 1-.708.708L8.5 1.707V5.5a.5.5 0 0 1-1 0V1.707L6.354 2.854a.5.5 0 1 1-.708-.708zM8 10a.5.5 0 0 1 .5.5v3.793l1.146-1.147a.5.5 0 0 1 .708.708l-2 2a.5.5 0 0 1-.708 0l-2-2a.5.5 0 0 1 .708-.708L7.5 14.293V10.5A.5.5 0 0 1 8 10"/>
  </svg>`;
}

/** Collapse all. Used by Groups / Charts action segments. */
export function iconCollapseAll(px = 16) {
  return `<svg xmlns="http://www.w3.org/2000/svg"
    width="${px}" height="${px}" viewBox="0 0 16 16"
    fill="currentColor" aria-hidden="true">
    <path fill-rule="evenodd" d="M1 8a.5.5 0 0 1 .5-.5h13a.5.5 0 0 1 0 1h-13A.5.5 0 0 1 1 8m7-8a.5.5 0 0 1 .5.5v3.793l1.146-1.147a.5.5 0 0 1 .708.708l-2 2a.5.5 0 0 1-.708 0l-2-2a.5.5 0 1 1 .708-.708L7.5 4.293V.5A.5.5 0 0 1 8 0m-.5 11.707-1.146 1.147a.5.5 0 0 1-.708-.708l2-2a.5.5 0 0 1 .708 0l2 2a.5.5 0 0 1-.708.708L8.5 11.707V15.5a.5.5 0 0 1-1 0z"/>
  </svg>`;
}

/** Pin — keep the View segment panel open. */
export function iconPin(px = 14) {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" ` +
    `fill="currentColor" viewBox="0 0 512 512" aria-hidden="true">` +
    `<path d="m477.8 140.2l-106-106a62.132 62.132 0 0 0-93.617 81.24l-4.913 5.533l-97.654 42.9l-42.611-23.026a24.038 24.038 0 0 0-28.86 4.638L62.6 189.487a23.881 23.881 0 0 0 .479 33.449l101.68 101.679L16 473.373V496h22.627l148.758-148.758L288.6 448.457a23.928 23.928 0 0 0 33.275.642l44.425-41.128a23.978 23.978 0 0 0 4.773-29.092l-23.344-42.858l42.131-90.515l8.6-10.318A62.134 62.134 0 0 0 477.8 140.2Zm-22.628 65.231a30.125 30.125 0 0 1-42.6 0l-16.885-16.886l-33.08 39.678l-50.7 108.933l28.087 51.566l-34.209 31.669L91.2 205.806l32-33.89l50.969 27.543l118.386-52.008l29.177-32.863l-15.158-15.161a30.126 30.126 0 0 1 42.6-42.6l106 106a30.126 30.126 0 0 1 0 42.6Z"/>` +
    `</svg>`
  );
}

/**
 * Latency charts — Bootstrap Icons graph-up (filled).
 * Uses fill, not stroke, so not via iconSvg helper.
 */
export function iconCharts(px = 16) {
  return (
    `<svg width="${px}" height="${px}" viewBox="0 0 16 16" ` +
    `fill="currentColor" aria-hidden="true">` +
    `<path fill-rule="evenodd" d="M0 0h1v15h15v1H0zm14.817 3.113a.5.5 0 0 1 .07.704l-4.5 5.5a.5.5 0 0 1-.74.037L7.06 6.767l-3.656 5.027a.5.5 0 0 1-.808-.588l4-5.5a.5.5 0 0 1 .758-.06l2.609 2.61 4.15-5.073a.5.5 0 0 1 .704-.07"/>` +
    `</svg>`
  );
}

/** Dropdown chevron. */
export function iconChevronDown(px = 12) {
  return iconSvg(
    '<path d="m6 9 6 6 6-6"/>',
    px,
  );
}

export function iconAdd(px = 14) {
  return iconSvg(
    '<path d="M12 5v14M5 12h14"/>',
    px,
  );
}

export function iconDelete(px = 16) {
  return iconSvg(
    '<path d="M4 7h16M10 11v6m4-6v6M9 7V4h6v3m-9 0 1 13h10l1-13"/>',
    px,
  );
}

export function iconDownload(px = 16) {
  return iconSvg(
    '<path d="M12 3v12"/>' +
    '<path d="m7 10 5 5 5-5"/>' +
    '<path d="M5 21h14"/>',
    px,
  );
}

/**
 * Download filtered / current-view log text (single file + arrow).
 * Provided asset; fill uses currentColor so it follows the button theme.
 */
export function iconDownloadLogFiltered(px = 16) {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" ` +
    `viewBox="0 0 113.79 122.88" fill="currentColor" aria-hidden="true">` +
    `<path fill-rule="evenodd" d="M65.59,67.32h38.82a9.41,9.41,0,0,1,9.38,9.38v36.79a9.41,9.41,0,0,1-9.38,9.39H65.59a9.41,9.41,0,0,1-9.38-9.39V76.7a9.41,9.41,0,0,1,9.38-9.38ZM60,11.56,79.73,30.07H60V11.56ZM20.89,70a2.14,2.14,0,0,0-2,2.23,2.1,2.1,0,0,0,2,2.22H45.67V70Zm0,16a2.14,2.14,0,0,0-2,2.23,2.1,2.1,0,0,0,2,2.23H45.67V85.91Zm0-47.89a2.14,2.14,0,0,0-2,2.23,2.11,2.11,0,0,0,2,2.23H43.81a2.14,2.14,0,0,0,2-2.23,2.11,2.11,0,0,0-2-2.23Zm0-16a2.14,2.14,0,0,0-2,2.23,2.1,2.1,0,0,0,2,2.23h12.6a2.14,2.14,0,0,0,2-2.23,2.11,2.11,0,0,0-2-2.23Zm0,31.93a2.14,2.14,0,0,0-2,2.23,2.12,2.12,0,0,0,2,2.23H59.65a2.14,2.14,0,0,0,2-2.23,2.1,2.1,0,0,0-2-2.23ZM90.72,32.72a3.28,3.28,0,0,0-2.39-3.17L59.23,1.21A3.27,3.27,0,0,0,56.69,0H5.91A5.91,5.91,0,0,0,0,5.91V107.12A5.91,5.91,0,0,0,5.91,113H45.76v-6.6H6.61V6.57H53.37V33.36a3.32,3.32,0,0,0,3.32,3.31H84.12V58.29h6.6V32.72Zm6.45,60.62a2.4,2.4,0,0,1,2.06,1c1.08,1.62-.4,3.22-1.42,4.35-2.91,3.19-9.49,9-10.92,10.66a2.37,2.37,0,0,1-3.72,0c-1.49-1.73-8.43-7.86-11.19-11-1-1.08-2.15-2.56-1.15-4a2.42,2.42,0,0,1,2.07-1h5.17V84.07A2.92,2.92,0,0,1,81,81.15H89.1A2.92,2.92,0,0,1,92,84.07v9.27Z"/>` +
    `</svg>`
  );
}

/**
 * Download all log files including rotated / gzipped archives (stack of files + arrow).
 */
export function iconDownloadLogAll(px = 16) {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" ` +
    `viewBox="0 0 114.06 122.88" fill="currentColor" aria-hidden="true">` +
    `<path fill-rule="evenodd" d="M66,67.42H104.7a9.39,9.39,0,0,1,9.36,9.37v36.72a9.39,9.39,0,0,1-9.36,9.37H66a9.39,9.39,0,0,1-9.37-9.37V76.79A9.4,9.4,0,0,1,66,67.42Zm-45.5.16a2.9,2.9,0,0,1-2.74-3,2.85,2.85,0,0,1,2.74-3H43.88a2.9,2.9,0,0,1,2.74,3,2.85,2.85,0,0,1-2.74,3ZM87.79,18.19h9.83a6.89,6.89,0,0,1,4.94,2.06,7,7,0,0,1,2.07,4.95V58.38h-6V25.2a1,1,0,0,0-.29-.72,1,1,0,0,0-.71-.28H87.76V58.38h-6V7a1,1,0,0,0-1-1H7a1,1,0,0,0-.71.29A1,1,0,0,0,6,7V90.36a1,1,0,0,0,1,1H45.85v6h-23v11.17a1,1,0,0,0,1,1h22v6h-22a7.05,7.05,0,0,1-7-7V97.37H7a7.05,7.05,0,0,1-7-7V7A6.93,6.93,0,0,1,2.06,2.06,7,7,0,0,1,7,0H80.78a6.91,6.91,0,0,1,5,2.06A7,7,0,0,1,87.79,7V18.19ZM20.43,28.65a2.9,2.9,0,0,1-2.74-3,2.84,2.84,0,0,1,2.74-3H67.26a2.9,2.9,0,0,1,2.74,3,2.85,2.85,0,0,1-2.74,3Zm0,19.46a2.89,2.89,0,0,1-2.74-3,2.84,2.84,0,0,1,2.74-3H67.26a2.89,2.89,0,0,1,2.74,3,2.84,2.84,0,0,1-2.74,3Zm77,45.29a2.42,2.42,0,0,1,2.06,1c1.08,1.62-.39,3.22-1.42,4.35-2.9,3.18-9.47,9-10.9,10.63a2.36,2.36,0,0,1-3.71,0C82,107.61,75.09,101.5,72.33,98.4c-1-1.08-2.14-2.55-1.14-4a2.42,2.42,0,0,1,2.06-1h5.16V84.14a2.92,2.92,0,0,1,2.91-2.91h8.1a2.92,2.92,0,0,1,2.91,2.91V93.4Z"/>` +
    `</svg>`
  );
}

export function iconVerify_old(px = 16) {
  return iconSvg(
    '<path d="M12 3 4 6v6c0 5 3.4 9.4 8 11 4.6-1.6 8-6 8-11V6l-8-3Z"/>' +
    '<path d="m9 12 2 2 4-4"/>',
    px,
  );
}
export function iconVerify(px = 24) {
  return iconSvg(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" ` +
    `viewBox="0 0 24 24" fill="none" stroke="currentColor" ` +
    `stroke-width="2" aria-hidden="true">` +
    `<path d="M20,15 C19,16 21.25,18.75 20,20 C18.75,21.25 16,19 15,20 C14,21 13.5,23 12,23 C10.5,23 10,21 9,20 C8,19 5.25,21.25 4,20 C2.75,18.75 5,16 4,15 C3,14 1,13.5 1,12 C1,10.5 3,10 4,9 C5,8 2.75,5.25 4,4 C5.25,2.75 8,5 9,4 C10,3 10.5,1 12,1 C13.5,1 14,3 15,4 C16,5 18.75,2.75 20,4 C21.25,5.25 19,8 20,9 C21,10 23,10.5 23,12 C23,13.5 21,14 20,15 Z M7,12 L10,15 L17,8"/>` +
    `</svg>`
  );
}

/** Connection / reachability test (plug + check). Used by DockerHostEditor row actions. */
export function iconTest_old(px = 14) {
  return iconSvg(
    '<path d="M12 22v-7"/>' +
    '<path d="M9 9V5a3 3 0 0 1 6 0v4"/>' +
    '<path d="M8 9h8v3a4 4 0 0 1-8 0V9Z"/>' +
    '<path d="m15.5 15.5 1.5 1.5 3-3"/>',
    px,
  );
}

/** Connection / reachability test (plug + check). Used by DockerHostEditor row actions. */
export function iconTest(px = 14) {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" ` +
    `viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">` +
    `<path d="M1.5 8a6.5 6.5 0 0 1 6.744-6.496.75.75 0 1 0 .055-1.499 8 8 0 1 0 7.036 11.193.75.75 0 0 0-1.375-.6 6.722 6.722 0 0 1-.22.453A6.5 6.5 0 0 1 1.5 8zM11.74.926a.75.75 0 1 0-.703 1.326c.144.076.284.157.421.243a.75.75 0 0 0 .8-1.27 7.995 7.995 0 0 0-.519-.299zM14.774 3.743a.75.75 0 0 0-1.27.799c.087.137.168.277.244.42a.75.75 0 0 0 1.326-.701 8.04 8.04 0 0 0-.3-.518zM15.995 7.7a.75.75 0 1 0-1.5.056 6.583 6.583 0 0 1 .002.45.75.75 0 1 0 1.5.047 8.158 8.158 0 0 0-.002-.552z"/>` +
    `<path d="M11.78 5.22a.75.75 0 0 1 0 1.06l-4.5 4.5a.75.75 0 0 1-1.06 0l-2-2a.75.75 0 0 1 1.06-1.06l1.47 1.47 3.97-3.97a.75.75 0 0 1 1.06 0z"/>` +
    `</svg>`
  );
}


export function iconRestore(px = 16) {
  return iconSvg(
    '<path d="M3 12a9 9 0 1 0 3-6.7"/>' +
    '<path d="M3 4v5h5"/>',
    px,
  );
}

export function iconDetail(px = 16) {
  return iconSvg(
    '<circle cx="12" cy="12" r="9"/>' +
    '<path d="M12 11v5m0-8h.01"/>',
    px,
  );
}

/* -------------------------------------------------------------------------- */
/* Status icons                                                                */
/* -------------------------------------------------------------------------- */

export function iconEnabled() {
  return iconSvg(
    '<circle cx="12" cy="12" r="9"/>' +
    '<path d="m8 12 2.5 2.5L16 9"/>',
  );
}

export function iconDisabled() {
  return iconSvg(
    '<circle cx="12" cy="12" r="9"/>' +
    '<path d="m9 9 6 6m0-6-6 6"/>',
  );
}


// Icons for DashboardStats
export function iconBell() {
  return `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" class="h-7 w-7 stroke-current"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9"/></svg>`;
}
export function iconBellOff() {
  return `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" class="h-7 w-7 stroke-current"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13.73 21a2 2 0 01-3.46 0m8.05-4.5V10a6 6 0 10-12 0v6.5l-1.92 1.92A1 1 0 005 20h14a1 1 0 00.71-1.71L18.32 16.5zM3 3l18 18"/></svg>`;
}
export function iconShield() {
  return `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" class="h-6 w-6 stroke-current"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"/></svg>`;
}
export function iconAlert() {
  return `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" class="h-6 w-6 stroke-current"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/></svg>`;
}
export function iconHeart() {
  return `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" class="h-7 w-7 stroke-current"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z"/></svg>`;
}
export function iconSend() {
  return `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" class="h-6 w-6 stroke-current"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 12L3.27 3.13A59.77 59.77 0 0121.49 12 59.77 59.77 0 013.27 20.88L6 12zm0 0h7.5"/></svg>`;
}
export function iconCalendar(size = "h-5 w-5") {
  return `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" class="${size} stroke-current"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"/></svg>`;
}
export function iconMoon(size = "h-5 w-5") {
  return `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" class="${size} stroke-current"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"/></svg>`;
}

/* -------------------------------------------------------------------------- */
/* Admin / maintenance icons (provided SVGs)                                  */
/* -------------------------------------------------------------------------- */
const adminIconSvg = (svg) => svg;

export function iconDownloadSeeddata() {
  return adminIconSvg("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" fill=\"currentColor\" class=\"bi bi-file-earmark-arrow-down\" viewBox=\"0 0 16 16\">\n\n<path d=\"M8.5 6.5a.5.5 0 0 0-1 0v3.793L6.354 9.146a.5.5 0 1 0-.708.708l2 2a.5.5 0 0 0 .708 0l2-2a.5.5 0 0 0-.708-.708L8.5 10.293z\"/>\n\n<path d=\"M14 14V4.5L9.5 0H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2M9.5 3A1.5 1.5 0 0 0 11 4.5h2V14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1h5.5z\"/>\n\n</svg>");
}

export function iconImportSeeddata() {
  return adminIconSvg("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" fill=\"currentColor\" class=\"bi bi-file-earmark-arrow-up\" viewBox=\"0 0 16 16\">\n\n<path d=\"M8.5 11.5a.5.5 0 0 1-1 0V7.707L6.354 8.854a.5.5 0 1 1-.708-.708l2-2a.5.5 0 0 1 .708 0l2 2a.5.5 0 0 1-.708.708L8.5 7.707z\"/>\n\n<path d=\"M14 14V4.5L9.5 0H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2M9.5 3A1.5 1.5 0 0 0 11 4.5h2V14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1h5.5z\"/>\n\n</svg>");
}


export function iconCopy() {
  return adminIconSvg("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" fill=\"currentColor\" class=\"bi bi-copy\" viewBox=\"0 0 16 16\">\n  <path fill-rule=\"evenodd\" d=\"M4 2a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zm2-1a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V2a1 1 0 0 0-1-1zM2 5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1h1v1a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h1v1z\"/>\n</svg>");
}

export function iconDownloadDump() {
  return adminIconSvg("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" fill=\"currentColor\" class=\"bi bi-file-arrow-down\" viewBox=\"0 0 16 16\"><path d=\"M8 5a.5.5 0 0 1 .5.5v3.793l1.146-1.147a.5.5 0 0 1 .708.708l-2 2a.5.5 0 0 1-.708 0l-2-2a.5.5 0 1 1 .708-.708L7.5 9.293V5.5A.5.5 0 0 1 8 5\"/><path d=\"M4 0a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V2a2 2 0 0 0-2-2zm0 1h8a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1\"/></svg>");
}

export function iconDownloadDb() {
  return adminIconSvg("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" fill=\"currentColor\" class=\"bi bi-database-down\" viewBox=\"0 0 16 16\">\n\n<path d=\"M12.5 9a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7m.354 5.854 1.5-1.5a.5.5 0 0 0-.708-.708l-.646.647V10.5a.5.5 0 0 0-1 0v2.793l-.646-.647a.5.5 0 0 0-.708.708l1.5 1.5a.5.5 0 0 0 .708 0\"/>\n\n<path d=\"M12.096 6.223A5 5 0 0 0 13 5.698V7c0 .289-.213.654-.753 1.007a4.5 4.5 0 0 1 1.753.25V4c0-1.007-.875-1.755-1.904-2.223C11.022 1.289 9.573 1 8 1s-3.022.289-4.096.777C2.875 2.245 2 2.993 2 4v9c0 1.007.875 1.755 1.904 2.223C4.978 15.71 6.427 16 8 16c.536 0 1.058-.034 1.555-.097a4.5 4.5 0 0 1-.813-.927Q8.378 15 8 15c-1.464 0-2.766-.27-3.682-.687C3.356 13.875 3 13.373 3 13v-1.302c.271.202.58.378.904.525C4.978 12.71 6.427 13 8 13h.027a4.6 4.6 0 0 1 0-1H8c-1.464 0-2.766-.27-3.682-.687C3.356 10.875 3 10.373 3 10V8.698c.271.202.58.378.904.525C4.978 9.71 6.427 10 8 10q.393 0 .774-.024a4.5 4.5 0 0 1 1.102-1.132C9.298 8.944 8.666 9 8 9c-1.464 0-2.766-.27-3.682-.687C3.356 7.875 3 7.373 3 7V5.698c.271.202.58.378.904.525C4.978 6.711 6.427 7 8 7s3.022-.289 4.096-.777M3 4c0-.374.356-.875 1.318-1.313C5.234 2.271 6.536 2 8 2s2.766.27 3.682.687C12.644 3.125 13 3.627 13 4c0 .374-.356.875-1.318 1.313C10.766 5.729 9.464 6 8 6s-2.766-.27-3.682-.687C3.356 4.875 3 4.373 3 4\"/>\n\n</svg>");
}

export function iconVerifyCheck() {
  return adminIconSvg("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 384 512\"><!--!Font Awesome Free v7.3.1 by @fontawesome - https://fontawesome.com License - https://fontawesome.com/license/free Copyright 2026 Fonticons, Inc.--><path d=\"M249.9 66.8c10.4-14.3 7.2-34.3-7.1-44.7s-34.3-7.2-44.7 7.1l-106 145.7-37.5-37.5c-12.5-12.5-32.8-12.5-45.3 0s-12.5 32.8 0 45.3l64 64c6.6 6.6 15.8 10 25.1 9.3s17.9-5.5 23.4-13.1l128-176zm128 136c10.4-14.3 7.2-34.3-7.1-44.7s-34.3-7.2-44.7 7.1l-170 233.7-69.5-69.5c-12.5-12.5-32.8-12.5-45.3 0s-12.5 32.8 0 45.3l96 96c6.6 6.6 15.8 10 25.1 9.3s17.9-5.5 23.4-13.1l192-264z\"/></svg>");
}

export function iconLock() {
  return adminIconSvg("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" fill=\"currentColor\" class=\"bi bi-lock\" viewBox=\"0 0 16 16\">\n\n<path fill-rule=\"evenodd\" d=\"M8 0a4 4 0 0 1 4 4v2.05a2.5 2.5 0 0 1 2 2.45v5a2.5 2.5 0 0 1-2.5 2.5h-7A2.5 2.5 0 0 1 2 13.5v-5a2.5 2.5 0 0 1 2-2.45V4a4 4 0 0 1 4-4M4.5 7A1.5 1.5 0 0 0 3 8.5v5A1.5 1.5 0 0 0 4.5 15h7a1.5 1.5 0 0 0 1.5-1.5v-5A1.5 1.5 0 0 0 11.5 7zM8 1a3 3 0 0 0-3 3v2h6V4a3 3 0 0 0-3-3\"/>\n\n</svg>");
}

export function iconUnlock() {
  return adminIconSvg("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" fill=\"currentColor\" class=\"bi bi-unlock\" viewBox=\"0 0 16 16\">\n\n<path fill-rule=\"evenodd\" d=\"M12 0a4 4 0 0 1 4 4v2.5h-1V4a3 3 0 1 0-6 0v2h.5A2.5 2.5 0 0 1 12 8.5v5A2.5 2.5 0 0 1 9.5 16h-7A2.5 2.5 0 0 1 0 13.5v-5A2.5 2.5 0 0 1 2.5 6H8V4a4 4 0 0 1 4-4M2.5 7A1.5 1.5 0 0 0 1 8.5v5A1.5 1.5 0 0 0 2.5 15h7a1.5 1.5 0 0 0 1.5-1.5v-5A1.5 1.5 0 0 0 9.5 7z\"/>\n\n</svg>");
}

export function iconRefresh() {
  return adminIconSvg("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" fill=\"currentColor\" class=\"bi bi-arrow-repeat\" viewBox=\"0 0 16 16\">\n\n<path d=\"M11.534 7h3.932a.25.25 0 0 1 .192.41l-1.966 2.36a.25.25 0 0 1-.384 0l-1.966-2.36a.25.25 0 0 1 .192-.41m-11 2h3.932a.25.25 0 0 0 .192-.41L2.692 6.23a.25.25 0 0 0-.384 0L.342 8.59A.25.25 0 0 0 .534 9\"/>\n\n<path fill-rule=\"evenodd\" d=\"M8 3c-1.552 0-2.94.707-3.857 1.818a.5.5 0 1 1-.771-.636A6.002 6.002 0 0 1 13.917 7H12.9A5 5 0 0 0 8 3M3.1 9a5.002 5.002 0 0 0 8.757 2.182.5.5 0 1 1 .771.636A6.002 6.002 0 0 1 2.083 9z\"/>\n\n</svg>");
}

export function iconAddCircle() {
  return adminIconSvg("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" fill=\"currentColor\" class=\"bi bi-plus-circle\" viewBox=\"0 0 16 16\">\n\n<path d=\"M8 15A7 7 0 1 1 8 1a7 7 0 0 1 0 14m0 1A8 8 0 1 0 8 0a8 8 0 0 0 0 16\"/>\n\n<path d=\"M8 4a.5.5 0 0 1 .5.5v3h3a.5.5 0 0 1 0 1h-3v3a.5.5 0 0 1-1 0v-3h-3a.5.5 0 0 1 0-1h3v-3A.5.5 0 0 1 8 4\"/>\n\n</svg>");
}

export function iconRelaxed() {
  return adminIconSvg("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" fill=\"currentColor\" class=\"bi bi-grid\" viewBox=\"0 0 16 16\">\n\n<path d=\"M1 2.5A1.5 1.5 0 0 1 2.5 1h3A1.5 1.5 0 0 1 7 2.5v3A1.5 1.5 0 0 1 5.5 7h-3A1.5 1.5 0 0 1 1 5.5zM2.5 2a.5.5 0 0 0-.5.5v3a.5.5 0 0 0 .5.5h3a.5.5 0 0 0 .5-.5v-3a.5.5 0 0 0-.5-.5zm6.5.5A1.5 1.5 0 0 1 10.5 1h3A1.5 1.5 0 0 1 15 2.5v3A1.5 1.5 0 0 1 13.5 7h-3A1.5 1.5 0 0 1 9 5.5zm1.5-.5a.5.5 0 0 0-.5.5v3a.5.5 0 0 0 .5.5h3a.5.5 0 0 0 .5-.5v-3a.5.5 0 0 0-.5-.5zM1 10.5A1.5 1.5 0 0 1 2.5 9h3A1.5 1.5 0 0 1 7 10.5v3A1.5 1.5 0 0 1 5.5 15h-3A1.5 1.5 0 0 1 1 13.5zm1.5-.5a.5.5 0 0 0-.5.5v3a.5.5 0 0 0 .5.5h3a.5.5 0 0 0 .5-.5v-3a.5.5 0 0 0-.5-.5zm6.5.5A1.5 1.5 0 0 1 10.5 9h3a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1-1.5 1.5h-3A1.5 1.5 0 0 1 9 13.5zm1.5-.5a.5.5 0 0 0-.5.5v3a.5.5 0 0 0 .5.5h3a.5.5 0 0 0 .5-.5v-3a.5.5 0 0 0-.5-.5z\"/>\n\n</svg>");
}

export function iconCompact() {
  return adminIconSvg("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" fill=\"currentColor\" class=\"bi bi-grid-3x3-gap\" viewBox=\"0 0 16 16\">\n\n<path d=\"M4 2v2H2V2zm1 12v-2a1 1 0 0 0-1-1H2a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1h2a1 1 0 0 0 1-1m0-5V7a1 1 0 0 0-1-1H2a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1h2a1 1 0 0 0 1-1m0-5V2a1 1 0 0 0-1-1H2a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1h2a1 1 0 0 0 1-1m5 10v-2a1 1 0 0 0-1-1H7a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1h2a1 1 0 0 0 1-1m0-5V7a1 1 0 0 0-1-1H7a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1h2a1 1 0 0 0 1-1m0-5V2a1 1 0 0 0-1-1H7a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1h2a1 1 0 0 0 1-1M9 2v2H7V2zm5 0v2h-2V2zM4 7v2H2V7zm5 0v2H7V7zm5 0h-2v2h2zM4 12v2H2v-2zm5 0v2H7v-2zm5 0v2h-2v-2zM12 1a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1h2a1 1 0 0 0 1-1V2a1 1 0 0 0-1-1zm-1 6a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-2a1 1 0 0 1-1-1zm1 4a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1h2a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1z\"/>\n\n</svg>");
}

export function iconAggregated() {
  return adminIconSvg("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" fill=\"currentColor\" class=\"bi bi-list-task\" viewBox=\"0 0 16 16\">\n\n<path fill-rule=\"evenodd\" d=\"M2 2.5a.5.5 0 0 0-.5.5v1a.5.5 0 0 0 .5.5h1a.5.5 0 0 0 .5-.5V3a.5.5 0 0 0-.5-.5zM3 3H2v1h1z\"/>\n\n<path d=\"M5 3.5a.5.5 0 0 1 .5-.5h9a.5.5 0 0 1 0 1h-9a.5.5 0 0 1-.5-.5M5.5 7a.5.5 0 0 0 0 1h9a.5.5 0 0 0 0-1zm0 4a.5.5 0 0 0 0 1h9a.5.5 0 0 0 0-1z\"/>\n\n<path fill-rule=\"evenodd\" d=\"M1.5 7a.5.5 0 0 1 .5-.5h1a.5.5 0 0 1 .5.5v1a.5.5 0 0 1-.5.5H2a.5.5 0 0 1-.5-.5zM2 7h1v1H2zm0 3.5a.5.5 0 0 0-.5.5v1a.5.5 0 0 0 .5.5h1a.5.5 0 0 0 .5-.5v-1a.5.5 0 0 0-.5-.5zm1 .5H2v1h1z\"/>\n\n</svg>");
}

export function iconGrouped() {
  return adminIconSvg("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" fill=\"currentColor\" class=\"bi bi-list-nested\" viewBox=\"0 0 16 16\">\n\n<path fill-rule=\"evenodd\" d=\"M4.5 11.5A.5.5 0 0 1 5 11h10a.5.5 0 0 1 0 1H5a.5.5 0 0 1-.5-.5m-2-4A.5.5 0 0 1 3 7h10a.5.5 0 0 1 0 1H3a.5.5 0 0 1-.5-.5m-2-4A.5.5 0 0 1 1 3h10a.5.5 0 0 1 0 1H1a.5.5 0 0 1-.5-.5\"/>\n\n</svg>");
}

export function iconFlat() {
  return adminIconSvg("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" fill=\"currentColor\" class=\"bi bi-list\" viewBox=\"0 0 16 16\">\n\n<path fill-rule=\"evenodd\" d=\"M2.5 12a.5.5 0 0 1 .5-.5h10a.5.5 0 0 1 0 1H3a.5.5 0 0 1-.5-.5m0-4a.5.5 0 0 1 .5-.5h10a.5.5 0 0 1 0 1H3a.5.5 0 0 1-.5-.5m0-4a.5.5 0 0 1 .5-.5h10a.5.5 0 0 1 0 1H3a.5.5 0 0 1-.5-.5\"/>\n\n</svg>");
}

export function iconReportArrow() {
  return adminIconSvg("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" fill=\"currentColor\" class=\"bi bi-graph-up-arrow\" viewBox=\"0 0 16 16\">\n\n<path fill-rule=\"evenodd\" d=\"M0 0h1v15h15v1H0zm10 3.5a.5.5 0 0 1 .5-.5h4a.5.5 0 0 1 .5.5v4a.5.5 0 0 1-1 0V4.9l-3.613 4.417a.5.5 0 0 1-.74.037L7.06 6.767l-3.656 5.027a.5.5 0 0 1-.808-.588l4-5.5a.5.5 0 0 1 .758-.06l2.609 2.61L13.445 4H10.5a.5.5 0 0 1-.5-.5\"/>\n\n</svg>");
}

export function iconConfiguration() {
  return adminIconSvg("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" fill=\"currentColor\" class=\"bi bi-gear\" viewBox=\"0 0 16 16\">\n\n<path d=\"M8 4.754a3.246 3.246 0 1 0 0 6.492 3.246 3.246 0 0 0 0-6.492M5.754 8a2.246 2.246 0 1 1 4.492 0 2.246 2.246 0 0 1-4.492 0\"/>\n\n<path d=\"M9.796 1.343c-.527-1.79-3.065-1.79-3.592 0l-.094.319a.873.873 0 0 1-1.255.52l-.292-.16c-1.64-.892-3.433.902-2.54 2.541l.159.292a.873.873 0 0 1-.52 1.255l-.319.094c-1.79.527-1.79 3.065 0 3.592l.319.094a.873.873 0 0 1 .52 1.255l-.16.292c-.892 1.64.901 3.434 2.541 2.54l.292-.159a.873.873 0 0 1 1.255.52l.094.319c.527 1.79 3.065 1.79 3.592 0l.094-.319a.873.873 0 0 1 1.255-.52l.292.16c1.64.893 3.434-.902 2.54-2.541l-.159-.292a.873.873 0 0 1 .52-1.255l.319-.094c1.79-.527 1.79-3.065 0-3.592l-.319-.094a.873.873 0 0 1-.52-1.255l.16-.292c.893-1.64-.902-3.433-2.541-2.54l-.292.159a.873.873 0 0 1-1.255-.52zm-2.633.283c.246-.835 1.428-.835 1.674 0l.094.319a1.873 1.873 0 0 0 2.693 1.115l.291-.16c.764-.415 1.6.42 1.184 1.185l-.159.292a1.873 1.873 0 0 0 1.116 2.692l.318.094c.835.246.835 1.428 0 1.674l-.319.094a1.873 1.873 0 0 0-1.115 2.693l.16.291c.415.764-.42 1.6-1.185 1.184l-.291-.159a1.873 1.873 0 0 0-2.693 1.116l-.094.318c-.246.835-1.428.835-1.674 0l-.094-.319a1.873 1.873 0 0 0-2.692-1.115l-.292.16c-.764.415-1.6-.42-1.184-1.185l.159-.291A1.873 1.873 0 0 0 1.945 8.93l-.319-.094c-.835-.246-.835-1.428 0-1.674l.319-.094A1.873 1.873 0 0 0 3.06 4.377l-.16-.292c-.415-.764.42-1.6 1.185-1.184l.292.159a1.873 1.873 0 0 0 2.692-1.115z\"/>\n\n</svg>");
}

export function iconSystemInfo() {
  return adminIconSvg("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" fill=\"currentColor\" class=\"bi bi-info-square\" viewBox=\"0 0 16 16\">\n\n<path d=\"M14 1a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1zM2 0a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V2a2 2 0 0 0-2-2z\"/>\n\n<path d=\"m8.93 6.588-2.29.287-.082.38.45.083c.294.07.352.176.288.469l-.738 3.468c-.194.897.105 1.319.808 1.319.545 0 1.178-.252 1.465-.598l.088-.416c-.2.176-.492.246-.686.246-.275 0-.375-.193-.304-.533zM9 4.5a1 1 0 1 1-2 0 1 1 0 0 1 2 0\"/>\n\n</svg>");
}

