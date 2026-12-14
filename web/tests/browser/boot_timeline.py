import asyncio, sys
from playwright.async_api import async_playwright
URL=sys.argv[1]; CPU=float(sys.argv[2])
async def main():
    async with async_playwright() as p:
        b=await p.chromium.launch(args=["--no-sandbox"]); ctx=await b.new_context(viewport={"width":1280,"height":800}); pg=await ctx.new_page()
        cdp=await ctx.new_cdp_session(pg); await cdp.send("Network.enable")
        await cdp.send("Network.emulateNetworkConditions",{"offline":False,"latency":80,"downloadThroughput":int(1.6*1024*1024/8),"uploadThroughput":int(750*1024/8)})
        await cdp.send("Emulation.setCPUThrottlingRate",{"rate":CPU})
        await pg.add_init_script("window.__t={}; new MutationObserver(()=>{ if(!window.__t.row && document.querySelector('.entity-row')) window.__t.row=performance.now(); }).observe(document,{childList:true,subtree:true});")
        await pg.goto(URL,wait_until="commit"); await pg.wait_for_function("window.__t&&window.__t.row",timeout=90000)
        r=await pg.evaluate("""()=>({row:Math.round(window.__t.row), res:performance.getEntriesByType('resource').map(e=>[e.name.replace(/https?:\\/\\/localhost:\\d+/,''),Math.round(e.startTime),Math.round(e.responseEnd)]).sort((a,b)=>a[1]-b[1])})""")
        print("first row at", r['row'])
        for n,s,e in r['res']: print(f"  {s:6d} -> {e:6d}  {n[:60]}")
        await b.close()
asyncio.run(main())
