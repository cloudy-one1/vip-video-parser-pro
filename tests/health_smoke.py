"""Exercise endpoint health without any public provider, gateway, or real media request."""
from pathlib import Path
from urllib.parse import urlsplit, parse_qs
from playwright.sync_api import sync_playwright

site = Path(__file__).resolve().parents[1] / "VIP视频解析Pro"
base = "https://ui.test/"
gateway = "https://gateway.test/"
errors, waiting, checks, probes, reports, frames, stalled = [], [], [], [], [], [], []
mode = "checks"
config = """
window.GATEWAY={enabled:true,base:'https://gateway.test'};
window.DEFAULT_LINES=Array.from({length:10},(_,i)=>({
  id:'r'+i,name:'Line '+i,prefix:'https://host'+(i%9)+'.test/play/'+i+'?url='
}));
"""
snapshot = """
window.LINES_STATUS={checkedAt:new Date().toISOString(),daily:{},lines:{
  r0:{status:'down'}, r1:{status:'up'}, r2:{status:'blocked'}
}};
"""
cors = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*"}


def serve(route):
    req = route.request
    dest = urlsplit(req.url)
    path = dest.path
    if req.url.startswith(base):
        f = (site / (path[1:] or "index.html")).resolve()
        if site in f.parents and f.is_file():
            if path == "/js/config.js":
                return route.fulfill(content_type="text/javascript", body=f.read_text("utf8") + config)
            if path == "/js/lines-status.js":
                return route.fulfill(content_type="text/javascript", body=snapshot)
            return route.fulfill(path=str(f))
    if req.url.startswith(gateway):
        if req.method == "OPTIONS":
            return route.fulfill(status=204, headers=cors)
        assert req.headers["x-vvpro-client"] == "vvpro-web"
        assert "referer" not in req.headers
        if path == "/api/lines":
            if mode == "delay":
                waiting.append(route)
                return
            return route.fulfill(json=gw_data, headers=cors)
        if path == "/api/probe":
            probes.append(parse_qs(dest.query))
            return route.fulfill(json={"line": {"id": "r0", "status": "down"}}, headers=cors)
        if path == "/api/report":
            reports.append(req.post_data_json)
            return route.fulfill(json={"ok": True}, headers=cors)
    if dest.hostname.startswith("host") and dest.hostname.endswith(".test"):
        if path == "/":
            assert not dest.query and not ({"referer", "cookie"} & set(req.headers))
            checks.append(dest.hostname)
            waiting.append(route)
            return
        frames.append(dest.hostname)
        if dest.hostname == "host0.test":
            stalled.append(route)
            return
        return route.fulfill(content_type="text/html", body="<p>test frame</p>")
    errors.append(dest.hostname)
    route.abort()


with sync_playwright() as pw:
    b = pw.chromium.launch()
    p = b.new_page(viewport={"width": 390, "height": 844})
    p.set_default_timeout(4500)
    p.add_init_script("if(self===top) Object.defineProperty(navigator,'serviceWorker',{value:{register:async()=>{}}})")
    p.route("**/*", serve)
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.goto(base)

    def wait_for(fn):
        for _ in range(150):
            if fn():
                return
            p.wait_for_timeout(25)
        raise AssertionError((checks, probes, reports, frames, errors))

    def state(i):
        return p.locator("#healthRows [data-id=r%d] summary small" % i).inner_text()

    def toggle():
        p.evaluate("document.querySelector('#gateway').click()")

    p.click("#healthBtn")
    p.click("#probeBtn")
    wait_for(lambda: len(waiting) >= 6)
    p.wait_for_timeout(120)
    assert len(checks) == 6
    while waiting or len(checks) < 9:
        wait_for(lambda: waiting)
        waiting.pop(0).fulfill(status=403, content_type="text/plain", body="Forbidden")
    wait_for(lambda: p.is_enabled("#probeBtn"))
    assert len(set(checks)) == len(checks) == 9
    assert [state(i) for i in range(4)] == ["未连通", "站点可达", "被拦", "状态未知"]
    assert not probes and not frames
    assert p.evaluate("document.querySelector('#health').scrollWidth<=document.querySelector('#health').clientWidth+1")
    print("10 lines, 9 origins, 6 simultaneous checks at most; opaque 403 kept separate")
    gw_data = {
        "checkedAt": p.evaluate("new Date().toISOString()"),
        "lines": {
            "r0": {"status": "up", "prefix": "https://host0.test/play/0?url="},
            "r1": {"status": "down", "prefix": "https://old.test/?url="},
        },
    }
    mode = "delay"
    toggle()
    wait_for(lambda: waiting)
    toggle()
    waiting.pop().fulfill(json=gw_data, headers=cors)
    p.wait_for_timeout(100)
    assert state(0) == "未连通"
    mode = "ready"
    toggle()
    wait_for(lambda: state(0) == "站点可达")
    assert state(1) == "站点可达"
    toggle()
    assert state(0) == "未连通"
    toggle()
    wait_for(lambda: state(0) == "站点可达")
    p.click("#health [data-close]")
    p.click("#parseModeBtn")
    p.locator("#lineList button").first.click()
    p.fill("#cloudInput", "https://video.test/sample")
    p.click("#cloudSearchBtn")
    p.check("#allowSwitch")
    p.click("#acceptRisk")
    wait_for(lambda: len(reports) and len(frames) == 2)
    assert probes == [{"url": ["https://video.test/sample"], "line": ["r0"],
                       "prefix": ["https://host0.test/play/0?url="]}]
    assert frames == ["host0.test", "host1.test"]
    assert len(reports) == 1 and reports[0]["lineId"] == "r0" and reports[0]["ok"] is False
    assert "网关预检未连通" in p.inner_text("#routeTrail")
    assert p.evaluate("JSON.parse(localStorage.getItem('vvpro.routeLog')).events.map(e=>e.kind)") == ["preflight"]
    for route in stalled:
        route.abort()
    print("Late responses ignored; gateway fallback, endpoint match, preflight, feedback and switch OK")
    # Only weak entries remain. A fresh run must wait for an explicit choice;
    # an automatic failure must not pass the video link to another weak provider.
    p.click("#closePlayerBtn")
    toggle()
    snapshot = """
    window.LINES_STATUS={checkedAt:new Date().toISOString(),daily:{},lines:
      Object.fromEntries(window.DEFAULT_LINES.map(x=>[x.id,{status:'down'}]))};
    """
    p.reload()
    p.fill("#cloudInput", "https://video.test/another")
    assert "暂无推荐" in p.inner_text("#recText")
    p.click("#cloudSearchBtn")
    assert len(frames) == 2 and not p.is_visible("#risk")
    p.evaluate("""()=>{const old=setTimeout;
        window.setTimeout=(fn,ms,...args)=>{if(ms===8000)window.deadline=fn;return old(fn,ms,...args)}}""")
    p.locator("#lineList button").first.click()
    p.click("#cloudSearchBtn")
    p.check("#allowSwitch")
    p.click("#acceptRisk")
    wait_for(lambda: len(frames) == 3)
    p.evaluate("window.deadline()")
    p.wait_for_timeout(200)
    assert "仅可手动尝试" in p.inner_text("#routeNote")
    assert len(frames) == 3
    p.click("#switchLineBtn")
    wait_for(lambda: len(frames) == 4)
    assert frames[-1] == "host1.test"
    stalled[-1].abort()
    print("No automatic submission when all candidates are weak; manual override OK")
    assert not errors, errors
    b.close()
