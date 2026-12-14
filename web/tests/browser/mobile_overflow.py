"""
Real-browser check that the dashboard never gets wider than a phone screen (needs: python3 + playwright + chromium).

    node tests/browser/stub-server.mjs <dist dir> 8104 40 &
    python3 tests/browser/mobile_overflow.py http://localhost:8104/
    WIDTHS=320,390 CHROMIUM_PATH=/path/to/chromium python3 tests/browser/mobile_overflow.py http://localhost:8104/

On a phone an overflowing child makes mobile Chrome widen the LAYOUT viewport (innerWidth grows past the device
width, the page lays out wider than the screen and its right edge is cut off with no way to scroll to it), even with
`overflow-x: clip` on html and body. For every width this checks, in a mobile-emulated browser:

  1. the layout viewport equals the device width and the page cannot scroll sideways;
  2. with the document guard removed, the page is STILL not wider (no latent overflow hiding behind the guard);
  3. the same after hovering each scheduler icon in the stats strip (their tooltips are laid out while invisible);
  4. the guard itself holds when content overflows on purpose (a 900 px box, an absolutely positioned box
     hanging off the right edge, unbroken nowrap text).

Exits non-zero on any failure. Auth is preseeded (the stub ignores the token).
"""
import asyncio, os, sys
from playwright.async_api import async_playwright

URL = sys.argv[1]
WIDTHS = [int(w) for w in os.environ.get("WIDTHS", "320,360,390,430").split(",")]
UA = ("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) "
      "Version/17.0 Mobile/15E148 Safari/604.1")
NO_GUARD = "html:root, html, body { overflow-x: visible !important }"
OVERFLOWING = {
    "900 px box": '<div style="width:900px;height:20px"></div>',
    "box hanging off the right edge": '<div style="position:relative;height:20px"><div style="position:absolute;right:-120px;width:240px;height:20px"></div></div>',
    "unbroken nowrap text": '<div style="white-space:nowrap">' + "W" * 120 + "</div>",
}


async def sizes(pg):
    return await pg.evaluate("() => { window.scrollTo(300, 0); return { layout: innerWidth, scrollX: Math.round(scrollX), doc: document.documentElement.scrollWidth } }")


async def latent_doc_width(pg):
    """Document width with the guard switched off: what the content itself needs."""
    handle = await pg.add_style_tag(content=NO_GUARD)
    await pg.wait_for_timeout(200)
    width = await pg.evaluate("document.documentElement.scrollWidth")
    await pg.evaluate("(n) => n.remove()", handle)
    return width


async def check_width(browser, width, failures):
    ctx = await browser.new_context(viewport={"width": width, "height": 800}, device_scale_factor=2, is_mobile=True,
                                    has_touch=True, user_agent=UA)
    await ctx.add_init_script("try { sessionStorage.setItem('UG_API_Auth_Token', 'test'); } catch (e) {}")
    pg = await ctx.new_page()
    await pg.goto(URL)
    await pg.wait_for_selector("#dash-stats .stat-title")
    await pg.wait_for_timeout(1200)

    def fail(msg):
        failures.append(f"{width}px: {msg}")
        print(f"FAIL {width}px  {msg}")

    s = await sizes(pg)
    if s["layout"] != width or s["scrollX"] != 0:
        fail(f"layout viewport {s['layout']} (device {width}), can scroll sideways: {s['scrollX'] > 0}")
    latent = await latent_doc_width(pg)
    if latent > width:
        fail(f"page needs {latent}px without the guard (+{latent - width}px of hidden overflow)")

    icons = await pg.query_selector_all("#dash-stats [data-dash-ignore]")
    for i, icon in enumerate(icons):
        await icon.hover()
        await pg.wait_for_timeout(500)
        s = await sizes(pg)
        latent = await latent_doc_width(pg)
        if s["layout"] != width or latent > width:
            fail(f"hovering scheduler icon {i}: layout {s['layout']}, needs {latent}px without the guard")
    await pg.mouse.move(0, 0)

    for name, html in OVERFLOWING.items():
        await pg.evaluate("(h) => document.querySelector('body > div').insertAdjacentHTML('afterbegin', h)", html)
        await pg.wait_for_timeout(300)
        s = await sizes(pg)
        if s["layout"] != width or s["scrollX"] != 0:
            fail(f"guard does not hold for a {name}: layout viewport {s['layout']}")
        await pg.reload()
        await pg.wait_for_selector("#dash-stats .stat-title")
        await pg.wait_for_timeout(600)

    await ctx.close()
    print(f"ok   {width}px  ({len(icons)} scheduler icons hovered)")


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
    print("\nno horizontal overflow at any width")


asyncio.run(main())
