#!/usr/bin/env python3
"""End-to-end check of hosting and joining, in headless Chrome (the unhost dev loop).

    python3 -I deploy/test/e2e.py SCRATCH_DIR [ORIGIN]      (needs: google-chrome, python3 aiohttp + PIL)

Three separate browser profiles on this machine stand in for three people:
  host   opens ORIGIN/?host=flok (the documented link, a fresh profile: a cold start)
  A, B   open the join link it prints
Checks, each printed as PASS/FAIL with its time:
  link       the host prints a join link
  joined     A and B show Flok in the same session, with a Strudel and a Hydra pane
  text       what A types appears in B (Flok's /doc socket, over WebRTC, into the host's guest)
  eval       A evaluates a Hydra line (Ctrl+Enter); B's picture changes (Flok's /pubsub socket)
  strudel    A evaluates a Strudel pattern; requests the page's isolation headers blocked are listed
  share      the host shares a second server (host share 8000 hello); B gets a tab for it showing "hello"
Test browsers are muted (--mute-audio): the Strudel check would otherwise play through the speakers.
Known gap: "eval" judges Hydra by B's screenshot. Hydra's frame loads (its canvases exist) but headless
Chrome's picture does not change, even in A, so it fails here; evaluation itself works (unmuted, A's
Strudel pattern played through the speakers). Check Hydra by eye in a real browser.
Limits: all three run on one machine, so NAT traversal (STUN) is not exercised; headless Chrome only.
"""
import asyncio, base64, io, json, re, shutil, subprocess, sys, time
from urllib.parse import quote
import aiohttp
from PIL import Image, ImageStat

SCRATCH = sys.argv[1]
ORIGIN = (sys.argv[2] if len(sys.argv) > 2 else "https://unhost.tim.fish").rstrip("/")
FR = "document.getElementById('uh-frame')"
T0 = time.time()
results = []

def report(name, ok, detail=""):
    results.append((name, ok))
    print(f"{'PASS' if ok else 'FAIL'} {name:8} [{time.time() - T0:5.0f}s] {detail}", flush=True)

class Tab:
    def __init__(self, ws, name):
        self.ws, self.n, self.name, self.pending, self.blocked, self.logs = ws, 0, name, {}, [], []
    async def pump(self):
        async for msg in self.ws:
            m = json.loads(msg.data)
            meth, p = m.get("method"), m.get("params", {})
            if meth == "Network.loadingFailed" and p.get("blockedReason"):
                self.blocked.append(f"{p['blockedReason']} {p.get('errorText', '')}")
            elif meth == "Network.requestWillBeSent":
                self.logs.append(p["request"]["url"][:120])
            if "id" in m and m["id"] in self.pending:
                self.pending.pop(m["id"]).set_result(m)
    async def call(self, method, **params):
        self.n += 1
        f = asyncio.get_event_loop().create_future()
        self.pending[self.n] = f
        await self.ws.send_json({"id": self.n, "method": method, "params": params})
        return await f
    async def ev(self, expr):
        r = await self.call("Runtime.evaluate", expression=expr, awaitPromise=True, returnByValue=True)
        res = r.get("result", {})
        return None if "exceptionDetails" in res else res.get("result", {}).get("value")
    async def key(self, key, code, vk, ctrl=False, mods=None):
        mods = (2 if ctrl else 0) if mods is None else mods  # 1 alt, 2 ctrl, 4 meta, 8 shift
        for t in ("rawKeyDown", "keyUp"):
            await self.call("Input.dispatchKeyEvent", type=t, key=key, code=code, windowsVirtualKeyCode=vk, nativeVirtualKeyCode=vk, modifiers=mods)
    async def click(self, x, y):
        for t in ("mousePressed", "mouseReleased"):
            await self.call("Input.dispatchMouseEvent", type=t, x=x, y=y, button="left", clickCount=1)
    async def shot(self):
        r = await self.call("Page.captureScreenshot", format="png")
        return Image.open(io.BytesIO(base64.b64decode(r["result"]["data"]))).convert("RGB")
    async def frame(self, js):
        """Evaluate js with `d` bound to the Flok iframe's document."""
        return await self.ev(f"(()=>{{try{{const d={FR}.contentDocument; return ({js})}}catch(e){{return null}}}})()")

async def open_browser(sess, procs, port, name, url):
    profile = f"{SCRATCH}/e2e-{name}"
    shutil.rmtree(profile, ignore_errors=True)
    procs.append(subprocess.Popen(["google-chrome", "--headless=new", f"--remote-debugging-port={port}", f"--user-data-dir={profile}",
        "--window-size=1400,900", "--no-first-run", "--no-default-browser-check", "--autoplay-policy=no-user-gesture-required", "--mute-audio", "about:blank"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
    for _ in range(100):
        try:
            await sess.get(f"http://127.0.0.1:{port}/json/version"); break
        except Exception:
            await asyncio.sleep(0.2)
    t = await (await sess.put(f"http://127.0.0.1:{port}/json/new?{quote(url, safe='')}")).json()
    ws = await sess.ws_connect(t["webSocketDebuggerUrl"], max_msg_size=0)
    tab = Tab(ws, name)
    asyncio.ensure_future(tab.pump())
    for d in ("Runtime.enable", "Page.enable", "Network.enable"):
        await tab.call(d)
    return tab

async def wait(pred, timeout, every=2):
    end = time.time() + timeout
    while time.time() < end:
        v = await pred()
        if v: return v
        await asyncio.sleep(every)
    return None

async def editor_box(tab, index):
    return await tab.ev(f"(()=>{{const f={FR}.getBoundingClientRect(); const e=[...{FR}.contentDocument.querySelectorAll('.cm-content')][{index}]; if(!e) return null; const r=e.getBoundingClientRect(); return [f.left+r.left+40, f.top+r.top+12]}})()")

EVAL_KEYS = [("ctrl+enter", 2), ("shift+enter", 8), ("alt+enter", 1)]

async def type_and_eval(tab, index, code, evaluated=None):
    """Type code into pane `index` and evaluate it; returns the key combination that worked (or the first, unchecked)."""
    box = await editor_box(tab, index)
    if not box: return None
    await tab.click(*box)
    await tab.key("a", "KeyA", 65, ctrl=True)
    await tab.call("Input.insertText", text=code)
    for name, mods in EVAL_KEYS:
        await tab.click(*box)
        await tab.key("Enter", "Enter", 13, mods=mods)
        if evaluated is None: return name
        if await wait(evaluated, 6, every=1): return name
    return None

# Flok runs each target (Hydra, Strudel) in its own iframe at <prefix>/frames/<target>: Hydra's canvas is in there.
NESTED_CANVAS = "[...d.querySelectorAll('iframe')].some(f => { try { return f.contentDocument.querySelectorAll('canvas').length > 0; } catch (e) { return false; } })"

def colorfulness(img, box):
    region = img.crop(box)
    return sum(ImageStat.Stat(region).stddev)

async def main():
    procs = []
    try:
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=None)) as sess:
            host = await open_browser(sess, procs, 9350, "host", f"{ORIGIN}/?host=flok")
            screen = lambda: host.ev("self.KW && KW.screenText ? KW.screenText() : ''")
            async def got_link():
                m = re.search(re.escape(ORIGIN) + r"/\?join=[0-9a-f]+", await screen() or "")
                return m.group(0) if m else None
            link = await wait(got_link, 900, every=3)
            report("link", bool(link), link or "\n" + "\n".join((await screen() or "").splitlines()[-12:]))
            if not link: return

            a = await open_browser(sess, procs, 9351, "A", link)
            b = await open_browser(sess, procs, 9352, "B", link)
            info = {}
            for t in (a, b):
                info[t.name] = await wait(lambda t=t: t.frame("d.querySelectorAll('.cm-content').length >= 2 && {path: d.location.pathname, text: d.body.innerText.slice(0, 400)}"), 120, every=3)
                await t.frame("[...d.querySelectorAll('button')].filter(x => /^close$/i.test(x.textContent.trim())).forEach(x => x.click()) || true")
            # each joiner's preview has its own /vm/<id>/<port> prefix: compare what follows it
            strip = lambda p: re.sub(r"^/vm/[\w-]+/\d+", "", p or "")
            same = info["A"] and info["B"] and strip(info["A"]["path"]) == strip(info["B"]["path"])
            panes = all(info[k] and "strudel" in info[k]["text"].lower() and "hydra" in info[k]["text"].lower() for k in info)
            report("joined", bool(same and panes), f"A {info['A'] and info['A']['path']}  B {info['B'] and info['B']['path']}  strudel+hydra panes: {panes}")

            marker = f"unhost_check_{int(time.time())}"
            box = await editor_box(a, 0)
            if box:
                await a.click(*box)
                await a.call("Input.insertText", text=f"// {marker}")
            seen = await wait(lambda: b.frame(f"d.body.innerText.includes('{marker}')"), 30)
            report("text", bool(seen), "typed in A, seen in B" if seen else "not seen in B")

            await asyncio.sleep(1)
            fw = await b.ev(f"(()=>{{const r={FR}.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]}})()")
            before = colorfulness(await b.shot(), fw)
            before_a = colorfulness(await a.shot(), fw)
            gl = await a.frame("(() => { const c = document.createElement('canvas'); const g = c.getContext('webgl2') || c.getContext('webgl'); return {webgl: !!g, renderer: g && g.getParameter(g.RENDERER), canvases: d.querySelectorAll('canvas').length}; })()")
            hydra_index = await a.frame("[...d.querySelectorAll('.cm-editor')].findIndex(e => /hydra/i.test(e.closest('[class]')?.parentElement?.innerText || ''))")
            ok = await type_and_eval(a, 1 if hydra_index in (None, -1) else hydra_index, "osc(30, 0.1, 1.4).kaleid(5).out()",
                                     evaluated=lambda: a.frame(NESTED_CANVAS))
            after = before
            for _ in range(10):
                await asyncio.sleep(1.5)
                after = colorfulness(await b.shot(), fw)
                if after > before * 1.5 + 5: break
            after_a = colorfulness(await a.shot(), fw)
            report("eval", bool(ok) and after > before * 1.5 + 5, f"key {ok}; colorfulness B {before:.0f} -> {after:.0f}, A {before_a:.0f} -> {after_a:.0f}; hydra pane index {hydra_index}; {gl}")
            (await a.shot()).save(f"{SCRATCH}/e2e-A-after-eval.png"); (await b.shot()).save(f"{SCRATCH}/e2e-B-after-eval.png")

            a.blocked.clear()
            ok = await type_and_eval(a, 0, 's("bd sd hh sd")')
            await asyncio.sleep(8)
            report("strudel", bool(ok) and not a.blocked, "no blocked requests" if not a.blocked else f"blocked: {sorted(set(a.blocked))[:5]}")

            start = ("cd /tmp && setsid node -e 'require(\"http\").createServer((q,r)=>r.end(\"hello from the host\")).listen(8000)' "
                     "> /tmp/hello.log 2>&1 < /dev/null & sleep 2; host share 8000 hello")
            out = await host.ev("(async()=>{const v=typeof KW.vm==='function'?KW.vm():KW.vm; const r=await v.exec('/bin/sh',['-lc'," + json.dumps(start) + "]); const d=x=>typeof x==='string'?x:new TextDecoder().decode(x); return r.exitCode+' '+d(r.stdout)+d(r.stderr)})()")
            tabs = await wait(lambda: b.ev("document.querySelectorAll('#uh-tabs button').length"), 20)
            if tabs:
                await b.ev("[...document.querySelectorAll('#uh-tabs button')].find(x => x.textContent === 'hello')?.click() || true")
            # 60 s: with Hydra and Strudel running in every joiner, the first load of a new port can take ~35 s here
            hello = await wait(lambda: b.frame("d.body && d.body.innerText.includes('hello from the host')"), 60)
            report("share", bool(tabs and tabs >= 2 and hello), f"tabs in B: {tabs}; hello shown: {bool(hello)}; host said: {(out or '').strip()[-160:]!r}")
    finally:
        for p in procs:
            p.terminate()
        print(f"\n{sum(ok for _, ok in results)}/{len(results)} passed", flush=True)

asyncio.run(main())
