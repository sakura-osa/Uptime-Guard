/**
 * Bind all UI events once. Returns a single unbind().
 */

import { bindDragDrop } from "./dragDrop.js";
import { bindGroupExpand } from "./groupExpand.js";
import { bindModeSwitch, bindGroupingModeSwitch } from "./modeSwitch.js";
import { bindTheme } from "./theme.js";
import { getAppConfig } from "../config/appConfig.js";
import { bindControlToggles } from "./controls.js";
import { bindRecheckControls } from "./recheck.js";
import { bindDashboardFilter } from "./dashboardFilterBind.js";
import { bindQuickEdit } from "./quickEdit.js";
import { bindReportEntry } from "./reportEntry.js";

/**
 * @param {object} opts
 * @param {Element} opts.root - #app
 * @param {ReturnType<import('../state/store.js').createStore>} opts.store
 * @param {(opts?: object) => Promise<void>} opts.reload
 * @param {() => void} opts.refreshStatusBars
 */
export function bindAllEvents({
  root,
  store,
  reload,
  refreshStatusBars,
  entityService = null,
  groupService = null,
  toast = () => {},
  onFilterChange = null,
  onControlsUpdated = null,
  reportsData = null,
  buildFullReportUrl = null,
  getEntityName = null,
  getEntityCheckType = null,
  getEntityInterval = null,
  getEntityUrl = null,
  getEntityTags = null,
  onHydrateGroup = null,
  getCheckService = null,
  getLatencyRows = null,
}) {
  const filterBinding = bindDashboardFilter({
    store,
    onFilterChange: onFilterChange || (() => reload({ light: true })),
    root: typeof document !== "undefined" ? document : root,
  });

  const groupExpandBinding = bindGroupExpand({
    root,
    store,
    onExpanded: refreshStatusBars,
    onHydrateGroup,
    getLatencyRows,
  });

  // console.log("reload = ", reload);
  const unbinders = [
    () => filterBinding.unbind(),
    bindDragDrop({ root, store, reload }),
    groupExpandBinding,
    bindModeSwitch({ store, reload }),
    bindGroupingModeSwitch({ store, reload }),
    bindTheme({
      store,
      config: getAppConfig(),
    }),
  ];

  if (entityService?.setControls) {
    unbinders.push(
      bindControlToggles({
        root,
        entityService,
        groupService,
        toast,
        reload,
        store,
        onControlsUpdated,
      })
    );
  }

  if (typeof getCheckService === "function") {
    unbinders.push(
      bindRecheckControls({
        root,
        getCheckService,
        toast,
        // After API completes, light-reload so status bars / uptime / stats update
        // without a full-page loading spinner.
        reload,
      })
    );
  }

  if (entityService?.get && groupService?.get) {
    unbinders.push(
      bindQuickEdit({
        root,
        entityService,
        groupService,
        toast,
        // Light reload: re-fetch + repaint without the full-page loading
        // spinner, same treatment as a drag-and-drop reorder.
        onSaved: () => reload({ showLoading: false, light: true }),
      })
    );
  }

  if (reportsData) {
    unbinders.push(
      bindReportEntry({
        root,
        reportsData,
        getEntityOrder: () => store.getCardOrder(),
        buildFullReportUrl,
        getEntityName,
        getEntityCheckType,
        getEntityInterval,
        getEntityUrl,
        getEntityTags,
        toast,
      })
    );
  }

  function unbindAll() {
    for (const u of unbinders) {
      try {
        u();
      } catch {
        /* ignore */
      }
    }
  }

  unbindAll.updateCount = filterBinding.updateCount;
  unbindAll.syncButtons = filterBinding.syncButtons;
  unbindAll.refreshToolbar = groupExpandBinding.refreshToolbar;
  return unbindAll;
}
