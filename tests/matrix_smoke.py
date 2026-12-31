"""Controlled multi-feed review and platform matrix. All HTTP responses are fixtures."""

import json
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

SITE = Path(__file__).resolve().parents[1] / "VIP视频解析Pro"
base = "https://review.test/"
servers = ["https://feeds.test/a", "https://feeds.test/b", "https://feeds.test/c"]
events = []
errors = []


def serve(route):
    req = route.request
    u = req.url
    if u.startswith(base):
        path = (SITE / (urlsplit(u).path[1:] or "index.html")).resolve()
        if path.is_file() and SITE in path.parents:
            return route.fulfill(path=str(path))
    if u in servers:
        assert not any(x in req.headers for x in ("referer", "cookie", "authorization"))
        if u == servers[1]:
            return route.fulfill(
                status=503, headers={"Access-Control-Allow-Origin": "*"}
            )
        name = "云一" if u == servers[0] else "云二"
        return route.fulfill(
            content_type="application/json",
            headers={"Access-Control-Allow-Origin": "*"},
            body=json.dumps(
                {
                    "lines": [
                        {
                            "id": "a",
                            "name": name,
                            "platforms": ["腾讯视频"],
                            "prefix": f"https://new{servers.index(u)}.test/?url=",
                            "upstream": "same-cloud",
                        }
                    ]
                }
            ),
        )
    if req.resource_type == "document":
        events.append(u)
        return route.fulfill(content_type="text/html", body="<p>test fixture</p>")
    return route.abort()


with sync_playwright() as pw, tempfile.TemporaryDirectory() as tmp:
    b = pw.chromium.launch()
    p = b.new_page(viewport={"width": 390, "height": 844})
    p.set_default_timeout(6000)
    p.route("**/*", serve)
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.add_init_script(
        "if(self===top) Object.defineProperty(navigator,'serviceWorker',{value:{register:()=>Promise.resolve()}})"
    )
    p.goto(base)
    p.evaluate(
        """urls=>{
     const d={feeds:urls.map((url,i)=>({id:'id'+i,url,name:'Feed'+i,at:Date.now()})),lines:[
       {id:'keep',source:'id1',key:'origin',name:'保留',prefix:'https://old.test/?url='}]};
     localStorage.setItem('vvpro.directory.v1',JSON.stringify(d));
     const at=Date.now()-5000;
     localStorage.setItem('vvpro.routeLog',JSON.stringify({events:[
       {id:'keep',platform:'腾讯视频',at,kind:'ok',stable:'frames',runAt:at},
       {id:'keep',platform:'腾讯视频',at:at+100,kind:'mediaError',runAt:at},
       {id:'keep',platform:'优酷',at,kind:'ok',stable:'manual',runAt:at}],
       runs:[{at,platform:'腾讯视频',samples:[{id:'keep',watch:59000,stall:1000,firstMs:2000,loadMs:1450,longest:32000}]}]}))
    }""",
        servers,
    )
    p.reload()

    def state():
        return p.evaluate("JSON.parse(localStorage.getItem('vvpro.directory.v1'))")

    p.click("#parseModeBtn")
    p.click("#subscriptionsBtn")
    before = state()
    p.click("#refreshFeeds")
    p.wait_for_selector("#sourcePreview")
    assert "2 / 3" in p.inner_text("#planTitle") and "Feed1" in p.inner_text(
        "#sourceReview"
    )
    assert "合并为 2 组" in p.inner_text("#sourceReview")
    assert "同组" in p.inner_text("#planList")
    p.click("#discardPlan")
    assert state() == before
    p.click("#refreshFeeds")
    p.click("#applyPlan")
    assert len(state()["lines"]) == 3 and state()["lines"][0] == before["lines"][0]
    p.click("#sources [data-close]")
    p.fill("#cloudInput", "https://v.qq.com/x/page/p0841bviac9.html?private=secret")
    p.click("#healthBtn")
    p.click("#matrixBtn")
    assert not events

    def cell(line, platform):
        return p.locator(f'#matrixTable button[aria-label^="{line} · {platform} ·"]')

    assert "0/1" in cell("保留", "腾讯视频").inner_text()
    assert "1/1" in cell("保留", "优酷").inner_text()
    assert "未测" in cell("保留", "爱奇艺").inner_text()
    assert cell("云一", "优酷").count() == 0
    cell("保留", "腾讯视频").click()
    assert "2.0 秒" in p.inner_text("#matrixInspector")
    assert "32.0 秒" in p.inner_text("#matrixInspector")
    with p.expect_download() as response:
        p.click("#exportMatrix")
    f = Path(tmp) / "report.json"
    response.value.save_as(f)
    raw = f.read_text("utf8")
    assert not any(
        x in raw for x in ("https://", "secret", "feeds.test", "private", "p0841bviac9")
    )
    assert len(json.loads(raw)["entries"]) > 9
    p.select_option("#matrixScope", "trial")
    assert cell("保留", "腾讯视频").count() == 0
    cell("云一", "腾讯视频").click()
    assert p.evaluate("matrix.scrollWidth<=matrix.clientWidth+1")
    p.locator("#matrixInspector button").click()
    assert not events and p.is_visible("#risk")
    p.uncheck("#allowSwitch")
    p.click("#acceptRisk")
    p.wait_for_function(
        "document.querySelector('#playStatus').textContent.includes('待确认')"
    )
    assert len(events) == 1 and events[0].startswith("https://new0.test/")
    p.click("#closePlayerBtn")
    p.fill("#cloudInput", "https://v.youku.com/v_show/id_XMTg4ODE3NDYwOA==.html")
    p.click("#cloudSearchBtn")
    assert "云一" not in p.inner_text("#liveLine")
    assert not errors, errors
    print(
        "Feed isolation, same-provider grouping, matrix evidence, private export, explicit trial and platform filters OK"
    )
    b.close()
