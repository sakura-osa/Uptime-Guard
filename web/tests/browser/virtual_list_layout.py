"""
Real-browser layout checks for the aggregate virtual list (needs: python3 + playwright + chromium).

    node tests/browser/stub-server.mjs <dist dir> 8103 150 split &
    python3 tests/browser/virtual_list_layout.py http://localhost:8103/ [flat|grouped]

Exits non-zero when a row visibly jumps (> 2 px) while scrolling down or up, when the window leaves a gap
or overflows the list, or when a refresh tick moves rows / changes the page height.
"""
import asyncio, os, sys
from playwright.async_api import async_playwright

URL = sys.argv[1]
MODE = sys.argv[2] if len(sys.argv) > 2 else "flat"
SNAP = """() => { const rows={}; document.querySelectorAll('[data-ug-virtual-window] > *').forEach(r=>{const n=r.querySelector('a')?.textContent.match(/Target (\\d+)/)?.[1]; if(n) rows[n]=r.getBoundingClientRect().top;});
  let over=0, gap=0;
  document.querySelectorAll('.ug-virtual-list').forEach(l=>{ const lr=l.getBoundingClientRect(); if(lr.height===0) return;
    const w=l.querySelector('[data-ug-virtual-window]'); const wr=w.getBoundingClientRect(); over=Math.max(over, wr.height? wr.bottom-lr.bottom : 0);
    const visTop=Math.max(lr.top,0), visBottom=Math.min(lr.bottom,innerHeight); if(visBottom<=visTop) return;   // list not on screen
    gap=Math.max(gap, wr.height? Math.max(0,wr.top-visTop)+Math.max(0,visBottom-wr.bottom) : visBottom-visTop); });
  return {rows, sy: scrollY, H: document.documentElement.scrollHeight, over: Math.max(0,over), gap}; }"""

async def scroll_series(pg, targets):
    prev = await pg.evaluate(SNAP); worst = 0; over = 0; gap = 0
    for target in targets:
        # the browser clamps scrollTo to the page end: compare against what was really asked for
        max_scroll = await pg.evaluate("document.documentElement.scrollHeight - innerHeight")
        target = min(target, max_scroll)
        asked = target - prev["sy"]
        await pg.evaluate(f"window.scrollTo(0,{target})"); await pg.wait_for_timeout(150)
        cur = await pg.evaluate(SNAP)
        for k, t in cur["rows"].items():
            if k in prev["rows"]:
                worst = max(worst, abs((t - prev["rows"][k]) + asked))
        over = max(over, cur["over"]); gap = max(gap, cur["gap"]); prev = cur
    return worst, over, gap

async def main():
    failures = []
    async with async_playwright() as p:
        b = await p.chromium.launch(args=["--no-sandbox"])
        vw, vh = (int(x) for x in os.environ.get("VIEWPORT", "1280x800").split("x"))
        pg = await b.new_page(viewport={"width": vw, "height": vh})
        await pg.add_init_script("localStorage.setItem('UG_GroupingMode','%s');" % MODE)
        await pg.goto(URL); await pg.wait_for_selector(".entity-row, .entity-surface, .entity-entry"); await pg.wait_for_timeout(800)
        H = await pg.evaluate("document.documentElement.scrollHeight")
        down = list(range(250, H + 4000, 250))
        w, o, g = await scroll_series(pg, down)
        print(f"scroll down : worst jump {w:.0f}px, overflow {o:.0f}px, gap {g:.0f}px")
        if w > 2 or o > 4 or g > 4: failures.append("scroll down")
        end = await pg.evaluate("document.documentElement.scrollHeight")
        await pg.evaluate(f"window.scrollTo(0,{end})"); await pg.wait_for_timeout(300)
        sy = (await pg.evaluate(SNAP))["sy"]
        w, o, g = await scroll_series(pg, [max(0, sy - 250 * i) for i in range(1, int(sy // 250) + 2)])
        print(f"scroll up   : worst jump {w:.0f}px, overflow {o:.0f}px, gap {g:.0f}px")
        if w > 2 or o > 4 or g > 4: failures.append("scroll up")
        await pg.evaluate("window.scrollTo(0, 3000)"); await pg.wait_for_timeout(300)
        before = await pg.evaluate(SNAP)
        await pg.evaluate("document.dispatchEvent(new Event('visibilitychange'))"); await pg.wait_for_timeout(1500)
        after = await pg.evaluate(SNAP)
        drift = max((abs(before["rows"][k] - after["rows"][k]) for k in before["rows"] if k in after["rows"]), default=0)
        print(f"refresh tick: row drift {drift:.0f}px, page height {before['H']:.0f} -> {after['H']:.0f}")
        if drift > 2 or abs(before["H"] - after["H"]) > 2: failures.append("refresh tick")
        # a row above the viewport changes height after it was mounted (e.g. latency drawer, web font)
        await pg.evaluate("window.scrollTo(0, 3000)"); await pg.wait_for_timeout(400)
        r = await pg.evaluate("""async () => { const rows=[...document.querySelector('[data-ug-virtual-window]').children];
            const vis=rows.find(r=>r.getBoundingClientRect().top>=0), above=rows.find(r=>r.getBoundingClientRect().bottom<0);
            const t=vis.getBoundingClientRect().top; above.style.paddingBottom='60px'; await new Promise(r=>setTimeout(r,300));
            return vis.getBoundingClientRect().top - t; }""")
        print(f"row above viewport grew 60px: visible rows moved {r:.0f}px")
        if abs(r) > 2: failures.append("row resize")
        await b.close()
    print("FAIL: " + ", ".join(failures) if failures else "OK")
    sys.exit(1 if failures else 0)

asyncio.run(main())
