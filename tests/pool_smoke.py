"""Closed-network browser test for probation, promotion and recovery."""

import json
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

site = Path(__file__).resolve().parents[1] / "VIP视频解析Pro"
base = "https://fixture.test/"
video = "https://v.qq.com/x/cover/example/p0841bviac9.html?private=123"
urls = []
errors = []


def serve(r):
    u = r.request.url
    if u.startswith(base):
        f = site / (urlsplit(u).path[1:] or "index.html")
        if f.is_file() and site in f.resolve().parents:
            return r.fulfill(path=str(f))
    if r.request.resource_type == "document":
        urls.append(u)
        return r.fulfill(
            content_type="text/html", body="<html>controlled iframe</html>"
        )
    return r.abort()


with sync_playwright() as pw:
    b = pw.chromium.launch()
    p = b.new_page(viewport={"width": 390, "height": 850})
    p.set_default_timeout(4500)
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.add_init_script("""if(self===top){
       Object.defineProperty(navigator,'serviceWorker',{value:{register:()=>Promise.resolve()}});
       const interval=window.setInterval;
       window.setInterval=(fn,ms,...args)=>interval(fn,ms===1000?18:ms,...args)
    }""")
    p.route("**/*", serve)
    p.goto(base)
    p.evaluate("""()=>{
      const lines=[{id:'backup',name:'常规',prefix:'https://normal.test/?url='},{id:'trial',name:'新站',trial:true,prefix:'https://trial.test/?url='}];
      localStorage.setItem('vvpro.directory.v1',JSON.stringify({feeds:[],lines}))
    }""")
    p.reload()

    def launch(official=False):
        p.fill("#cloudInput", video)
        p.click("#embedBtn" if official else "#cloudSearchBtn")
        if p.is_visible("#risk"):
            p.click("#acceptRisk")
        p.wait_for_function(
            "document.querySelector('#playStatus').textContent.includes('待确认')"
        )

    def log():
        return p.evaluate("JSON.parse(localStorage.getItem('vvpro.routeLog'))")

    launch()
    assert p.input_value("#liveLine") == "backup" and p.is_disabled("#switchLineBtn")
    p.click("#closePlayerBtn")
    assert len(urls) == 1
    for i in range(2):
        launch(True)
        assert urls[-1] == "https://v.qq.com/txp/iframe/player.html?vid=p0841bviac9"
        assert p.input_value("#liveLine") == "official-qq"
        p.click("#goodLineBtn")
        assert p.is_hidden("#stableBtn")
        p.click("#stableBtn")
        p.click("#closePlayerBtn")
    assert [e.get("stable") for e in log()["events"]] == ["manual", "manual"]
    assert "private" not in json.dumps(log())
    launch()
    assert p.input_value("#liveLine") == "official-qq"
    p.click("#closePlayerBtn")
    p.click("#healthBtn")
    p.select_option("#feedbackPlatform", label="腾讯视频")
    assert "核心 1" in p.inner_text("#poolCounts")
    assert "待验证 1" in p.inner_text("#poolCounts")
    assert p.evaluate(
        "document.querySelector('#health').scrollWidth<=document.querySelector('#health').clientWidth+1"
    )
    p.select_option("#feedbackPlatform", label="优酷")
    assert "核心 0" in p.inner_text("#poolCounts")
    p.click("#health [data-close]")
    for _ in range(3):
        launch(True)
        p.click("#blackSwitch")
        p.wait_for_function("document.querySelector('#liveLine').value==='backup'")
        p.click("#closePlayerBtn")
    p.evaluate("localStorage.removeItem('vvpro.failMemo')")
    p.reload()
    launch()
    assert p.input_value("#liveLine") == "backup"
    p.click("#closePlayerBtn")
    p.click("#healthBtn")
    p.select_option("#feedbackPlatform", label="腾讯视频")
    assert "暂停" in p.inner_text("#healthRows [data-id=official-qq]")
    p.click("#health [data-close]")
    launch(True)
    p.click("#goodLineBtn")
    p.click("#stableBtn")
    p.click("#closePlayerBtn")
    p.click("#healthBtn")
    p.select_option("#feedbackPlatform", label="腾讯视频")
    assert "备用" in p.inner_text("#healthRows [data-id=official-qq]")
    p.click("#health [data-close]")
    p.fill("#cloudInput", "https://cdn.example.org/play.m3u8")
    p.click("#cloudSearchBtn")
    p.click("#externalHlsBtn")
    assert not any("yutujx.com" in u for u in urls)
    p.click("#openExternalHls")
    p.wait_for_function(
        "document.querySelector('#externalPreview').src.includes('yutujx.com')"
    )
    p.frame_locator("#externalPreview").get_by_text("controlled iframe").wait_for()
    assert urls[-1].startswith("https://yutujx.com/?url=")
    p.click("#externalHls [data-close]")
    p.wait_for_function(
        "!document.querySelector('#externalPreview').hasAttribute('src')"
    )
    p.click("#closePlayerBtn")
    p.fill("#cloudInput", "https://cdn.example.org/play.m3u8?token=secret")
    p.click("#cloudSearchBtn")
    assert p.is_hidden("#externalHlsBtn")
    assert not errors, errors
    print(
        "Trial isolation, manual verification, per-platform promotion, suspension, re-entry and HLS consent passed"
    )
    b.close()
