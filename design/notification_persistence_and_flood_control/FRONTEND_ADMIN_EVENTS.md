# Admin Events tab — local patch for `web/src/admin.html`

JS is already on the branch:

- `web/src/js/admin/notificationEventsApp.js`
- `web/src/js/admin/adminMain.js` (Events tab wired)
- `web/src/js/api/endpoints.js` (`listNotificationEvents` / `deleteNotificationEvents`)

`web/src/admin.html` still needs the tab button + panel markup (restore from `master` first if it was overwritten).

```bash
git checkout master -- web/src/admin.html

python3 - <<'PY'
from pathlib import Path
p = Path('web/src/admin.html')
text = p.read_text(encoding='utf-8')
old = '''      <button type="button" role="tab" class="tab" data-tab="notifications" id="tab-notifications">
        Notifications
      </button>
      <button type="button" role="tab" class="tab" data-tab="settings" id="tab-settings">
        Settings
      </button>'''
new = '''      <button type="button" role="tab" class="tab" data-tab="notifications" id="tab-notifications">
        Notifications
      </button>
      <button type="button" role="tab" class="tab" data-tab="events" id="tab-events">
        Events
      </button>
      <button type="button" role="tab" class="tab" data-tab="settings" id="tab-settings">
        Settings
      </button>'''
if old not in text:
    raise SystemExit('tab block not found — abort')
text = text.replace(old, new, 1)
panel = '''
    <!-- ========== NOTIFICATION EVENTS PANEL ========== -->
    <section id="panel-events" class="tab-panel hidden">
      <div class="flex flex-wrap justify-between items-center gap-2 mb-3">
        <p class="text-caption text-muted">
          Notification log · <span id="ne-count">0 events</span>
        </p>
        <div class="flex flex-wrap gap-2 items-center">
          <button type="button" id="ne-refresh" class="btn btn-ghost btn-sm">Refresh</button>
          <label class="flex items-center gap-1 text-caption text-muted">
            <span>Purge older than</span>
            <input id="ne-purge-days" type="number" min="1" value="30" class="input input-bordered input-sm w-20" />
            <span>days</span>
          </label>
          <button type="button" id="ne-purge" class="btn btn-outline btn-error btn-sm">Purge</button>
        </div>
      </div>

      <div class="flex flex-wrap gap-2 items-end mb-4 p-3 rounded-xl bg-base-100/40 border border-base-content/10">
        <label class="form-control w-full max-w-[9rem]">
          <span class="label py-0 mb-1"><span class="text-caption text-muted">Status</span></span>
          <select id="ne-filter-status" class="select select-bordered select-sm w-full mt-1">
            <option value="">All</option>
            <option value="sent">sent</option>
            <option value="failed">failed</option>
            <option value="suppressed">suppressed</option>
          </select>
        </label>
        <label class="form-control w-full max-w-[9rem]">
          <span class="label py-0 mb-1"><span class="text-caption text-muted">Type</span></span>
          <select id="ne-filter-type" class="select select-bordered select-sm w-full mt-1">
            <option value="">All</option>
            <option value="failure">failure</option>
            <option value="recovery">recovery</option>
            <option value="change">change</option>
          </select>
        </label>
        <label class="form-control w-full max-w-[8rem]">
          <span class="label py-0 mb-1"><span class="text-caption text-muted">Entity ID</span></span>
          <input id="ne-filter-entity" type="number" class="input input-bordered input-sm w-full mt-1" placeholder="id" />
        </label>
        <label class="form-control flex-1 min-w-[12rem]">
          <span class="label py-0 mb-1"><span class="text-caption text-muted">Incident ID</span></span>
          <input id="ne-filter-incident" type="text" class="input input-bordered input-sm w-full mt-1 font-mono" placeholder="uuid" />
        </label>
        <button type="button" id="ne-apply" class="btn btn-primary btn-sm">Apply</button>
      </div>

      <div class="overflow-x-auto rounded-xl border border-base-content/10 bg-base-100/30">
        <table class="table table-sm">
          <thead>
            <tr class="text-caption text-muted">
              <th>When</th>
              <th>Status</th>
              <th>Type</th>
              <th>Target</th>
              <th>Title / reason</th>
              <th>Incident</th>
              <th>Check</th>
            </tr>
          </thead>
          <tbody id="ne-tbody"></tbody>
        </table>
        <p id="ne-empty" class="hidden p-6 text-center text-caption text-muted">No notification events</p>
      </div>

      <div class="flex justify-end gap-2 mt-3">
        <button type="button" id="ne-prev" class="btn btn-ghost btn-sm" disabled>Previous</button>
        <button type="button" id="ne-next" class="btn btn-ghost btn-sm" disabled>Next</button>
      </div>
    </section>

'''
marker = '    <section id="panel-data"'
if marker not in text:
    raise SystemExit('panel-data not found — abort')
if 'panel-events' not in text:
    text = text.replace(marker, panel + marker, 1)
p.write_text(text, encoding='utf-8')
print('admin.html patched OK')
PY

git add web/src/admin.html
git commit -m "feat(web): admin Events tab markup for notification history"
git push origin feat/notification_improvement
```

Open: **Configuration → Events** (`/admin.html?tab=events`).
Deep-link filters: `?tab=events&entity_id=12&incident_id=<uuid>`.
