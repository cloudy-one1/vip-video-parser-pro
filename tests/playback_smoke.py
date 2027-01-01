"""End-to-end playback evidence using only a generated clip and intercepted pages."""

import base64
import os
import subprocess
import tempfile
from pathlib import Path
from time import monotonic
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

repo = Path(__file__).resolve().parents[1]
site = Path(os.environ.get("VVPRO_FIXTURE_SITE", repo / "VIP视频解析Pro")).resolve()
extension = repo / "extension"
base = "https://cloudy-one1.github.io/vip-video-parser-pro/"
clip = subprocess.check_output(
    [
        "ffmpeg",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=384x216:rate=15",
        "-t",
        "6",
        "-c:v",
        "libvpx",
        "-g",
        "15",
        "-cluster_time_limit",
        "1000",
        "-an",
        "-f",
        "webm",
        "pipe:1",
    ]
)
movie = base64.b64encode(clip).decode("ascii")
video = (
    '<video autoplay muted loop playsinline style="width:100vw;height:100vh" src="data:video/webm;base64,'
    + movie
    + '"></video>'
)
broken = '<video autoplay muted style="width:100vw;height:100vh" src="data:video/webm;base64,QUJD"></video>'
lines = [
    {
        "id": "test" + str(i),
        "prefix": "https://" + host + "/?url=",
        "name": "Fixture " + str(i),
    }
    for i, host in enumerate(
        [
            "jx.lxyy.club",
            "aibox.eu.org",
            "free.maccms.xyz",
            "im1907.top",
            "www.yemu.xyz",
        ]
    )
]
errors = []
frames = []
fixture = ""


def serve(route):
    req = route.request
    if req.url.startswith(base):
        path = (site / (urlsplit(req.url[len(base) :]).path or "index.html")).resolve()
        if site in path.parents and path.is_file():
            return route.fulfill(path=str(path))
    if req.resource_type == "document" and any(
        req.url.startswith(l["prefix"]) for l in lines
    ):
        frames.append(urlsplit(req.url).hostname)
        html = video if len(frames) > 1 else fixture
        return route.fulfill(
            content_type="text/html",
            body='<!doctype html><body style="margin:0">' + html,
        )
    if req.resource_type != "image":
        errors.append(req.url)
    route.abort()


def run(ctx, first, trial=False, auto=True):
    global fixture
    fixture = first
    frames.clear()
    page = ctx.new_page()
    page.set_default_timeout(6500)
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.route("**/*", serve)
    page.add_init_script(
        "if(self===top) Object.defineProperty(navigator,'serviceWorker',{value:{register:()=>Promise.resolve()}})"
    )
    page.goto(base)
    page.evaluate(
        """lines=>{localStorage.clear(); localStorage.setItem('vvpro.linesVer','2');localStorage.setItem('vvpro.lines',JSON.stringify(lines));}""",
        lines,
    )
    page.reload()
    page.fill("#cloudInput", "https://v.qq.com/test-fixture")
    page.click("#cloudSearchBtn")
    page.locator("#allowSwitch").set_checked(auto)
    if trial:
        page.check("#allowTrial")
    t = monotonic()
    page.click("#acceptRisk")
    page.wait_for_function(
        "document.querySelector('#playStatus').textContent.includes('待确认')"
    )
    return page, t


def log(p):
    return p.evaluate("JSON.parse(localStorage.getItem('vvpro.routeLog'))")


with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
    ctx = pw.chromium.launch_persistent_context(
        tmp,
        channel="chromium",
        headless=True,
        args=[
            f"--disable-extensions-except={extension}",
            f"--load-extension={extension}",
        ],
    )
    p, t = run(ctx, broken)
    baseline = p.locator("#trialStatus").count() == 0
    if baseline:
        p.wait_for_timeout(9200)
        print("2.2.1 broken media at 9.2s", frames, p.inner_text("#playStatus"))
        assert len(frames) == 1 and not log(p)["events"]
        ctx.close()
        raise SystemExit(0)

    def frames_seen(page):
        page.wait_for_function(
            "document.querySelector('#playStatus').innerText.includes('画面推进')",
            timeout=9000,
        )
        assert (
            page.frame_locator("#player")
            .locator("video")
            .evaluate("v => v.currentTime > 0 && v.videoWidth > 0")
        )

    frames_seen(p)
    print(
        "2.3 decoder failure to rendered frames", round(monotonic() - t, 2), "s", frames
    )
    assert len(frames) == 2 and [e["kind"] for e in log(p)["events"]] == ["mediaError"]
    assert log(p)["runs"][0]["frameMs"] > 0 and "ms" not in log(p)["runs"][0]
    p.click("#goodLineBtn")
    assert [e["kind"] for e in log(p)["events"]] == ["mediaError", "ok"]
    p.click("#closePlayerBtn")
    p.click("#healthBtn")
    p.select_option("#feedbackPlatform", label="腾讯视频")
    assert "确认能播 1 次" in p.inner_text("#healthSample")
    assert "播放器报错 1 次" in p.inner_text("#mediaSample")
    p.close()
    p, t = run(ctx, video)
    frames_seen(p)
    p.click("#goodLineBtn")
    p.wait_for_function(
        "JSON.parse(localStorage.getItem('vvpro.routeLog')).events.at(-1)?.stable==='frames'",
        timeout=42000,
    )
    assert len(log(p)["events"]) == 1 and log(p)["runs"][0]["watchMs"] >= 30000
    print(
        "Confirmed stable through repeated real frame signals",
        log(p)["runs"][0]["watchMs"],
    )
    p.close()
    p, t = run(ctx, "<h1>Unavailable</h1>", trial=True)
    # An unrelated parent message cannot confirm play or force a switch.
    p.evaluate(
        "window.postMessage({type:'vvpro:status:1',status:'frames',id:'x'},location.origin)"
    )
    p.wait_for_timeout(9200)
    assert (
        len(frames) == 1 and not log(p)["events"] and "frameMs" not in log(p)["runs"][0]
    )
    frames_seen(p)
    assert (
        len(frames) == 2
        and not log(p)["events"]
        and "未确认，已换线" in p.inner_text("#routeTrail")
    )
    print(
        "2.3 opaque error to rendered frames, opt-in timer",
        round(monotonic() - t, 2),
        "s",
        frames,
    )
    p.close()
    p, t = run(ctx, video, trial=True)
    frames_seen(p)
    media = p.frame_locator("#player").locator("video")
    media.evaluate("v=>v.pause()")
    p.wait_for_timeout(7100)
    assert not log(p)["runs"][0].get("stalls") and "监测暂停" in p.inner_text(
        "#playStatus"
    )
    media.evaluate("v=>v.play()")
    frames_seen(p)
    p.wait_for_timeout(6500)
    assert len(frames) == 1 and not log(p)["events"]
    p.click("#goodLineBtn")
    assert p.is_enabled("#badLineBtn") and p.is_visible("#blackSwitch")
    t = monotonic()
    media.evaluate("v=>{v.src='data:video/webm;base64,QUJD';v.load()}")
    frames_seen(p)
    result = log(p)
    assert len(frames) == 2 and [e["kind"] for e in result["events"]] == [
        "ok",
        "mediaError",
    ]
    r = result["runs"][0]
    assert r["interrupted"] == r["recovered"] == 1 and r["watchMs"] > 4000
    print(
        "Confirmed playback interrupted to new frames",
        round(monotonic() - t, 2),
        "s",
        r,
    )
    p.click("#closePlayerBtn")
    p.click("#healthBtn")
    assert "1/1" in p.inner_text("#qualitySample")
    p.close()
    p, t = run(ctx, video, auto=False)
    frames_seen(p)
    p.frame_locator("#player").locator("video").evaluate(
        "v=>{v.src='data:video/webm;base64,QUJD';v.load()}"
    )
    p.wait_for_function(
        "document.querySelector('#playStatus').textContent.includes('播放器报错')"
    )
    assert len(frames) == 1 and log(p)["runs"][0]["interrupted"] == 1
    assert not log(p)["runs"][0].get("recovered")
    # 未开启自动换线:报错只记录,播放页不被卸载
    assert p.frame_locator("#player").locator("video").count() == 1
    print(
        "Video frame signal prevented timed switching without claiming manual success"
    )
    p.close()
    # Hold the second part of a real MediaSource buffer, then supply it again.
    split = clip.find(b"\x1f\x43\xb6\x75", len(clip) // 2)
    assert split > 0
    mse = """<video muted autoplay style="width:100vw;height:100vh"></video><script>
    const m=new MediaSource(),v=document.querySelector('video');
    v.src=URL.createObjectURL(m);
    const bytes=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
    m.onsourceopen=()=>{
      const buf=m.addSourceBuffer('video/webm;codecs="vp8"');
      buf.appendBuffer(bytes('PART_A'));
      window.refill=()=>buf.appendBuffer(bytes('PART_B'));
    };</script>""".replace("PART_A", base64.b64encode(clip[:split]).decode()).replace(
        "PART_B", base64.b64encode(clip[split:]).decode()
    )
    p, t = run(ctx, mse)
    frames_seen(p)
    p.wait_for_function(
        "document.querySelector('#playStatus').textContent.includes('停滞')",
        timeout=12000,
    )
    assert len(frames) == 1 and log(p)["runs"][0]["stalls"] == 1
    p.frame_locator("#player").locator("video").evaluate("()=>window.refill()")
    frames_seen(p)
    assert (
        len(frames) == 1
        and not log(p)["events"]
        and log(p)["runs"][0]["stallMs"] >= 5000
    )
    print("Real MediaSource starvation and same-line recovery", log(p)["runs"][0])
    p.close()
    p, t = run(ctx, mse)
    frames_seen(p)
    assert not p.is_checked("#stallMode")
    p.check("#stallMode")
    p.click("#goodLineBtn")
    p.wait_for_function(
        "document.querySelectorAll('#routeTrail li').length===2", timeout=32000
    )
    frames_seen(p)
    assert len(frames) == 2 and [e["kind"] for e in log(p)["events"]] == ["ok", "stuck"]
    assert log(p)["runs"][0]["recovered"] == 1 and log(p)["runs"][0]["stallMs"] >= 20000
    print("Opt-in persistent stall fallback", log(p)["runs"][0])
    p.close()
    p, t = run(ctx, broken, auto=False)
    p.wait_for_function(
        "document.querySelector('#playStatus').textContent.includes('播放器报错')"
    )
    assert len(frames) == 1
    assert p.frame_locator("#player").locator("video").count() == 1
    p.close()
    p, t = run(ctx, "<h1>Unavailable</h1>")
    p.wait_for_timeout(9200)
    assert len(frames) == 1 and not log(p)["events"]
    p.click("#blackSwitch")
    frames_seen(p)
    assert len(frames) == 2 and [e["kind"] for e in log(p)["events"]] == ["black"]
    print("Manual mode, neutral error page and one-click black screen recovery OK")
    assert not errors, errors
    ctx.close()
    # No extension: an unconfirmed timer skip is not a negative vote.
    plain = pw.chromium.launch()
    plain_ctx = plain.new_context(viewport={"width": 390, "height": 844})
    p, t = run(plain_ctx, "<h1>Unavailable</h1>", trial=True)
    assert p.evaluate("document.body.scrollWidth<=innerWidth")
    p.wait_for_function(
        "document.querySelectorAll('#routeTrail li').length===2", timeout=18000
    )
    p.wait_for_function(
        "document.querySelector('#playStatus').innerText.includes('待确认')"
    )
    p.click("#goodLineBtn")
    assert len(frames) == 2 and [e["kind"] for e in log(p)["events"]] == ["ok"]
    print("No extension: timed retry, manual confirmation, no false negative OK")
    assert not errors, errors
    plain.close()
