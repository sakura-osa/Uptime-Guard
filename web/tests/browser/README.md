# Browser checks (optional, not part of `npm test`)

jsdom has no layout engine, so `tests/virtualList.layout.test.mjs` uses a fake one. These scripts run the real
app in Chromium against a stub API (150 targets, two row heights) to check what jsdom cannot.

    sh tests/browser/build_prod.sh "$PWD" /tmp/dist http://localhost:8099     # production bundle
    node tests/browser/stub-server.mjs /tmp/dist 8099 150 split &             # stub API + static files
    python3 tests/browser/virtual_list_layout.py http://localhost:8099/ flat  # jumps / gaps / refresh drift
    python3 tests/browser/boot_timeline.py http://localhost:8099/ 4           # request timeline, 4x CPU throttle
    python3 tests/browser/mobile_overflow.py http://localhost:8099/           # phone widths: no sideways overflow
    python3 tests/browser/reports_modal_picker.py http://localhost:8099/      # report dialog: range panel stays inside the modal

`stub-server.mjs` env: `API_DELAY_MS` adds latency to API calls, `GZIP=1` gzips JSON like the backend does.
Needs `pip install playwright` and a Chromium (`playwright install chromium`).

`mobile_overflow.py` emulates phones (320-430 px; `WIDTHS=...` to change), preseeds the API token, and takes
`CHROMIUM_PATH=/path/to/chromium` to use a Chromium you already have. It fails on any layout wider than the screen,
including overflow that the document guard hides, and on a guard that does not hold.

`reports_modal_picker.py` opens the dashboard's report dialog and checks that the range panel (Absolute time range |
Quick ranges) opens in the browser top layer fully inside the modal at 390 / 768 / 895 / 1280 px (`WIDTHS=...` to
change): a real mouse click on the trigger, Custom keeping the panel open across the view's re-render, a quick range and
Escape closing it, and a resize while open. It exists because the panel used to open clipped by the modal with its left
half cut off, which jsdom cannot show (`tests/reportsTimePicker.test.mjs` covers the logic around it).
