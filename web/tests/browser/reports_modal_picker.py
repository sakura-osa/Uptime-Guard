"""
Real-browser check of the range picker in the dashboard's report dialog (needs: python3 + playwright + chromium).

    sh tests/browser/build_prod.sh "$PWD" /tmp/dist http://localhost:8105
    node tests/browser/stub-server.mjs /tmp/dist 8105 40 &
    python3 tests/browser/reports_modal_picker.py http://localhost:8105/
    WIDTHS=390,895 CHROMIUM_PATH=/path/to/chromium python3 tests/browser/reports_modal_picker.py http://localhost:8105/

jsdom has no layout, no top layer and no CSS cascade, so tests/reportsTimePicker.test.mjs covers the picker's logic and
this script covers what only a browser can: where the panel really ends up.

The bug it guards: in the dialog the range panel (Absolute time range | Quick ranges) opened clipped by the modal, its
left half cut off. daisyUI's focus-within dropdown sets the focused trigger to pointer-events:none, so on a real mouse
press the mouse-up missed the trigger, its click never fired, and the panel was never promoted to the top layer (see
js/reports/reportsTimePicker.js and the @supports block at the end of css/input.css). Playwright's click() reproduces
that, because it presses and releases the real mouse.

For every width this checks, in the real dashboard (preseeded auth, stub API):
  1. a mouse click on the trigger opens the panel in the top layer, fully inside the modal and the viewport;
  2. choosing "Custom" keeps it open (the view re-renders and the panel must be reopened on the new element);
  3. a quick range closes it and changes the trigger label;
  4. keyboard focus alone does not show the CSS-only panel; Enter opens it; Escape closes the panel and not the dialog;
  5. clicking elsewhere in the modal closes it; resizing while open keeps it inside the modal.
Exits non-zero on any failure.
"""
import asyncio, os, sys
from playwright.async_api import async_playwright

URL = sys.argv[1]
WIDTHS = [int(w) for w in os.environ.get("WIDTHS", "390,768,895,1280").split(",")]

STATE = """() => {
  const p = document.querySelector('[data-reports-time-popover]');
  const t = document.querySelector('[data-reports-time-toggle]');
  const mb = document.querySelector('[data-role="modal-box"]').getBoundingClientRect();
  const r = p.getBoundingClientRect();
  return {
    open: p.matches(':popover-open'), display: getComputedStyle(p).display,
    label: t.textContent.trim().replace(/\\s+/g, ' '),
    dialogOpen: [...document.querySelectorAll('dialog')].some((d) => d.open && d.querySelector('[data-reports-time-toggle]')),
    rect: [r.left, r.top, r.right, r.bottom].map(Math.round), modal: [mb.left, mb.top, mb.right, mb.bottom].map(Math.round),
    inside: r.left >= mb.left - 1 && r.right <= mb.right + 1 && r.top >= 0 && r.bottom <= innerHeight + 1,
  };
}"""


async def check_width(browser, width, failures):
    ctx = await browser.new_context(viewport={"width": width, "height": 800}, device_scale_factor=2)
    await ctx.add_init_script("try { sessionStorage.setItem('UG_API_Auth_Token', 'test'); } catch (e) {}")
    pg = await ctx.new_page()
    pg.set_default_timeout(4000)  # a step that cannot be done is a failure to report, not a 30 s hang
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    await pg.goto(URL)
    await pg.wait_for_selector('[data-action="open-report-entity"]', state="attached")
    await pg.wait_for_timeout(800)
    await pg.locator('[data-action="open-report-entity"]').first.evaluate("el => el.click()")
    await pg.wait_for_selector("[data-reports-time-toggle]", state="visible")
    await pg.wait_for_timeout(400)

    def check(cond, msg):
        print(("ok   " if cond else "FAIL ") + f"{width}px  {msg}")
        if not cond:
            failures.append(f"{width}px: {msg}")

    st = lambda: pg.evaluate(STATE)

    async def act(what, fn):
        """Do one interaction; a timeout or error is recorded as a failure and the run goes on."""
        try:
            await fn()
            return True
        except Exception as exc:  # noqa: BLE001 - report anything Playwright raises
            check(False, f"could not {what} ({type(exc).__name__})")
            return False

    s = await st()
    check(not s["open"] and s["display"] == "none", "panel closed at first")

    await act("click the trigger", lambda: pg.click("[data-reports-time-toggle]"))
    await pg.wait_for_timeout(250)
    s = await st()
    check(s["open"], "a mouse click on the trigger opens the panel in the top layer")
    check(s["inside"], f"the panel is fully inside the modal and the viewport (panel {s['rect']}, modal {s['modal']})")

    await act("click Custom", lambda: pg.click('[data-reports-range="custom"]', force=True))
    await pg.wait_for_timeout(400)
    s = await st()
    check(s["open"] and s["inside"], "choosing Custom keeps the panel open and inside the modal")
    custom_label = s["label"]

    await act("click a quick range", lambda: pg.click('[data-reports-range="7d"]', force=True))
    await pg.wait_for_timeout(400)
    s = await st()
    check(not s["open"], "a quick range closes the panel")
    check(s["label"] != custom_label, f"the trigger label changed ({custom_label!r} -> {s['label']!r})")

    await pg.focus("[data-reports-time-toggle]")
    await pg.wait_for_timeout(150)
    check((await st())["display"] == "none", "keyboard focus alone does not show the CSS-only panel")
    await pg.keyboard.press("Enter")
    await pg.wait_for_timeout(250)
    check((await st())["open"], "Enter on the focused trigger opens the panel")
    await pg.keyboard.press("Escape")
    await pg.wait_for_timeout(200)
    s = await st()
    check(not s["open"] and s["dialogOpen"], "Escape closes the panel but not the dialog")

    await act("click the trigger", lambda: pg.click("[data-reports-time-toggle]"))
    await pg.wait_for_timeout(250)
    await act("click inside the modal", lambda: pg.click('[data-role="modal-box"]', position={"x": 20, "y": 20}))
    await pg.wait_for_timeout(250)
    check(not (await st())["open"], "clicking elsewhere in the modal closes the panel")

    await act("click the trigger", lambda: pg.click("[data-reports-time-toggle]"))
    await pg.wait_for_timeout(250)
    await pg.set_viewport_size({"width": max(320, width - 100), "height": 800})
    await pg.wait_for_timeout(300)
    s = await st()
    check(s["open"] and s["inside"], f"after a resize the open panel stays inside the modal (panel {s['rect']}, modal {s['modal']})")

    check(not errors, f"no page errors {errors[:2]}")
    await ctx.close()


async def main():
    failures = []
    async with async_playwright() as p:
        launch = {"args": ["--no-sandbox"]}
        if os.environ.get("CHROMIUM_PATH"):
            launch["executable_path"] = os.environ["CHROMIUM_PATH"]
        browser = await p.chromium.launch(**launch)
        for w in WIDTHS:
            await check_width(browser, w, failures)
        await browser.close()
    if failures:
        print(f"\n{len(failures)} failure(s)")
        sys.exit(1)
    print("\nthe range picker opens fully inside the report dialog at every width")


asyncio.run(main())
