"""Offline browser checks with synthetic video. See README for prerequisites."""

import json
import subprocess
import tempfile
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1] / "VIP视频解析Pro"
tmp = tempfile.TemporaryDirectory()
work = Path(tmp.name)
subprocess.run(
    [
        "ffmpeg",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=384x216:rate=15",
        "-t",
        "18",
        "-c:v",
        "libvpx",
        "-b:v",
        "240k",
        "-an",
        str(work / "vip-test.webm"),
    ],
    check=True,
)
base = "https://demo.test/vip/"
movie = (work / "vip-test.webm").read_bytes()


def mock(r):
    u = r.request.url
    if u.startswith(base):
        p = root / (unquote(urlsplit(u).path[5:]) or "index.html")
        if p.is_file() and root in p.parents:
            return r.fulfill(path=str(p))
    if u.startswith("https://film.test/"):
        start = int(
            r.request.headers.get("range", "bytes=0-").split("=")[1].split("-")[0]
        )
        return r.fulfill(
            status=206,
            body=movie[start:],
            content_type="video/webm",
            headers={
                "content-range": f"bytes {start}-{len(movie) - 1}/{len(movie)}",
                "accept-ranges": "bytes",
                "access-control-allow-origin": "*",
            },
        )
    if r.request.resource_type == "document":
        return r.fulfill(
            status=200, content_type="text/html", body="<h1>Service unavailable</h1>"
        )
    r.abort()


with sync_playwright() as pw:
    browser = pw.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
    page = browser.new_page(viewport={"width": 1280, "height": 860})
    page.set_default_timeout(5000)
    page.route("**/*", mock)
    page.add_init_script(
        "if(self===top) Object.defineProperty(navigator,'serviceWorker',{value:{register:()=>Promise.resolve()}})"
    )
    errs = []
    page.on("pageerror", lambda e: (errs.append(str(e)), print("error", str(e))))
    page.on("dialog", lambda e: e.accept())

    def click(id):
        page.locator("#" + id).click()

    def search(s):
        page.fill("#cloudInput", s)
        click("cloudSearchBtn")

    def wait(s):
        page.wait_for_function(s)

    def check():
        for w, h in [(320, 735), (390, 844), (844, 390), (1280, 860)]:
            page.set_viewport_size({"width":w,"height":h})
            page.wait_for_timeout(110)
            assert page.evaluate("document.body.scrollWidth") <= w, (
                w,
                page.evaluate("document.body.scrollWidth"),
            )

    page.goto(base)
    page.evaluate(
        """localStorage.setItem('vvpro.history',JSON.stringify(Array.from({length:50},(_,k)=>({url:'https://example.org/'+k,time:Date.now()-k,title:'Sample '+k,fav:k===49}))))"""
    )
    page.reload()
    check()
    # 首页平台入口:从 PLATFORMS 渲染,新标签页打开官网,不经过本站
    entries = page.evaluate(
        "Array.from(document.querySelectorAll('#platformEntries a'),a=>[a.querySelector('b').textContent,a.target,a.rel,a.href])"
    )
    assert [e[0] for e in entries] == page.evaluate("window.PLATFORMS.map(p=>p.name)")
    assert all(e[1] == "_blank" and "noopener" in e[2] for e in entries)
    assert entries[0][3] == "https://v.qq.com/"
    assert page.locator("#platformsTitle").is_visible()
    print("platform entries rendered from config")
    search("https://example.org/next")
    assert page.locator("#risk").is_visible()
    click("acceptRisk")
    wait("document.querySelector('#playStatus').textContent.includes('待确认')")
    assert not page.evaluate('localStorage.getItem("vvpro.confirmedStats")')
    assert (
        page.evaluate(
            'JSON.parse(localStorage.getItem("vvpro.library.v2")).favorites.length'
        )
        == 1
    )
    assert (
        page.evaluate(
            'JSON.parse(localStorage.getItem("vvpro.library.v2")).history.length'
        )
        == 50
    )
    print("iframe neutral, favorites retained")
    click("goodLineBtn")
    assert (
        page.evaluate(
            'Object.values(JSON.parse(localStorage.getItem("vvpro.confirmedStats")))[0].all.ok'
        )
        == 1
    )
    click("switchLineBtn")
    first = page.locator("#liveLine").input_value()
    page.locator("#liveLine").select_option(
        index=1
        if first == page.locator("#liveLine option").first.get_attribute("value")
        else 0
    )
    assert page.locator("#liveLine").input_value() != first
    check()
    click("closePlayerBtn")
    page.click("nav [data-view=history]")
    click("clearHistoryBtn")
    page.click("nav [data-view=favorites]")
    assert page.locator("article").count() == 1
    page.click("nav [data-view=home]")
    click("parseModeBtn")
    click("manageBtn")
    check()
    click("parseModeBtn")
    page.evaluate(
        """()=>{window.count=0;window.fetch=async()=>{window.count++;throw new Error('offline')}}"""
    )
    search("样本甲")
    wait("document.querySelector('#searchPanelBody').innerText.includes('连接失败')")
    print("all fail", page.evaluate("count"))
    page.evaluate("""()=>{window.fetch=async()=>new Response('{"list":[]}')}""")
    search("空白")
    wait("document.querySelector('#searchPanelBody').innerText.includes('没有找到')")
    page.evaluate(
        """()=>{let i=0;window.fetch=async()=>{let n=i++;if(n===3)await new Promise(res=>setTimeout(res,1700));return new Response(JSON.stringify({list:[{vod_name:'山间来信',vod_id:'11',vod_play_url:'第一集$https://film.test/one.webm#第二集$https://film.test/two.webm'}]}))}}"""
    )
    search("山间")
    page.locator(".cand-card").first.wait_for(timeout=850)
    assert "正在搜索" in page.inner_text("#searchPanelBody")
    page.locator(".cand-card").first.click()
    page.locator("#searchPanel .ep-btn").first.click()
    wait("document.querySelector('#playStatus').innerText==='正在播放'")
    print("early results and real playback")
    frame = page.frame_locator("#player")
    video = frame.locator("video")
    video.evaluate("v=>{v.pause();v.currentTime=6}")
    wait('JSON.parse(localStorage.getItem("vvpro.library.v2")).history[0].position>=5')
    click("saveBtn")
    click("followBtn")
    click("shareBtn")
    assert page.locator("#code canvas").count() == 1

    transfer = page.input_value("#shareLink")
    print("transfer", transfer[:80])
    page.click("#transfer [data-close]")
    frame.locator("#speed").select_option("1.5")
    assert video.evaluate("v=>v.playbackRate") == 1.5
    frame.locator("#track").set_input_files(
        {
            "name": "sub.srt",
            "mimeType": "text/plain",
            "buffer": b"1\n00:00:00,000 --> 00:00:14,000\nSample subtitle\n",
        }
    )
    page.wait_for_timeout(400)
    print("subtitle", video.evaluate("v=>v.textTracks[0]?.cues?.length"))
    assert video.evaluate("v=>v.textTracks[0]?.cues?.length") == 1
    check()
    page.wait_for_timeout(900)
    assert not page.is_visible("#searchPanel")
    click("closePlayerBtn")
    page.reload()
    page.locator("article .entry").first.click()
    wait("document.querySelector('#playStatus').innerText==='正在播放'")
    assert video.evaluate("v=>v.currentTime") >= 5
    print("resume ok")
    video.evaluate("v=>{v.currentTime=v.duration-0.4;v.play()}")
    wait("document.querySelector('#nowPlaying').textContent.includes('第二集')")
    wait("document.querySelector('#playStatus').innerText==='正在播放'")
    click("closePlayerBtn")
    page.click("nav [data-view=series]")
    assert "第二集" in page.inner_text("#historyList")
    print("autonext + following ok")
    page.goto(transfer)
    page.reload()
    wait("document.querySelector('#playStatus').innerText==='正在播放'")
    assert video.evaluate("v=>v.currentTime") >= 5
    click("closePlayerBtn")
    page.locator("#localFile").set_input_files(str(work / "vip-test.webm"))
    wait("document.querySelector('#playStatus').innerText==='正在播放'")
    assert page.is_hidden("#shareBtn")
    print("local video ok")
    click("closePlayerBtn")
    click("toolsBtn")
    with page.expect_download() as info:
        click("exportBtn")
    backup = info.value.path().read_bytes()
    assert json.loads(backup)["version"] == 2
    page.evaluate('localStorage.removeItem("vvpro.library.v2")')
    page.reload()
    assert page.url == base
    assert page.evaluate('localStorage.getItem("vvpro.library.v2")') is None
    click("toolsBtn")
    page.locator("#importFile").set_input_files(
        {"name": "a.json", "mimeType": "application/json", "buffer": backup}
    )
    wait('localStorage.getItem("vvpro.library.v2")!==null')
    assert page.evaluate('JSON.parse(localStorage.getItem("vvpro.library.v2"))') == {
        k: v for k, v in json.loads(backup).items() if k != "version"
    }
    assert not errs, errs
    print("backup roundtrip ok")
    browser.close()


class Static(SimpleHTTPRequestHandler):
    def __init__(self, *args):
        super().__init__(*args, directory=str(root))

    def log_message(self, *a):
        pass


srv = ThreadingHTTPServer(("127.0.0.1", 0), Static)
threading.Thread(target=srv.serve_forever, daemon=True).start()
site = root
with sync_playwright() as pw:
    b = pw.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
    for mode in ("local", "http"):
        ctx = b.new_context()
        p = ctx.new_page()
        p.set_default_timeout(6000)
        p.on("console", lambda m: print(m.text[:150]) if m.type == "error" else None)
        p.on("requestfailed", lambda req: print(req.url[:105], req.failure))
        p.on("pageerror", lambda err: errs.append(str(err)))
        addr = (
            (site / "index.html").as_uri()
            if mode == "local"
            else "http://127.0.0.1:" + str(srv.server_port) + "/"
        )
        p.goto(addr)
        if mode == "http":
            p.wait_for_function(
                'navigator.serviceWorker.getRegistration().then(x=>x?.active?.state==="activated")'
            )
            print("cached", p.evaluate("caches.keys()"))
            p.wait_for_timeout(1500)
            p.reload()
            p.wait_for_function("!!navigator.serviceWorker.controller")
            p.wait_for_timeout(350)
            ctx.set_offline(True)
            p.wait_for_timeout(180)
            p.goto(addr + "index.html")
            p.wait_for_selector("#cloudInput")
            print("offline", p.title(), p.evaluate("caches.keys()"))
        p.locator("#localFile").set_input_files(str(work / "vip-test.webm"))
        try:
            p.wait_for_function(
                "document.querySelector('#playStatus').innerText==='正在播放'"
            )
        except Exception:
            print(
                mode,
                p.inner_text("#playStatus"),
                p.frame_locator("#player").locator("body").inner_text(),
            )
            raise
        print(mode, "local file plays")
        assert not errs, errs
        ctx.close()
    b.close()
srv.shutdown()
srv.server_close()

tmp.cleanup()
