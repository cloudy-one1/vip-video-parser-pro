"""Exercise the bundled HLS runtime against locally generated segments only."""

import subprocess
import tempfile
from pathlib import Path
from time import monotonic
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

site = Path(__file__).resolve().parents[1] / "VIP视频解析Pro"
base = "https://fixture.test/"
with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
    subprocess.run(
        [
            "ffmpeg",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=320x180:rate=15",
            "-t",
            "36",
            "-pix_fmt",
            "yuv420p",
            "-c:v",
            "libx264",
            "-g",
            "30",
            "-an",
            "-f",
            "hls",
            "-hls_list_size",
            "0",
            "-hls_time",
            "2",
            "demo.m3u8",
        ],
        cwd=tmp,
        check=True,
    )
    browser = pw.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
    page = browser.new_page()
    page.add_init_script(
        "if(self===top) Object.defineProperty(navigator,'serviceWorker',{value:{register:()=>Promise.resolve()}})"
    )
    page.add_init_script("""if(self===top){
      window.playerStatuses=[];
      addEventListener('message',e=>{if(e.data?.type==='vvpro:media'&&e.data.status)playerStatuses.push(e.data.status)})
    }""")
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    attempts = []
    pending = []
    mode = "hold"

    def serve(route):
        url = route.request.url
        if not url.startswith(base):
            return route.abort()
        name = urlsplit(url).path[1:] or "index.html"
        if name.startswith("demo"):
            headers = {"Access-Control-Allow-Origin": "*"}
            if name.endswith(".m3u8"):
                attempts.append(monotonic())
                if mode in ("deny", "down"):
                    return route.fulfill(
                        status=403 if mode == "deny" else 503,
                        headers=headers,
                        body="error",
                    )
            elif mode == "hold" and int(name[4:-3]) >= 3:
                pending.append(route)
                return  # Release the held segment after the player has detached.
            return route.fulfill(
                path=str(Path(tmp) / name),
                headers=headers,
                content_type="application/vnd.apple.mpegurl"
                if name.endswith(".m3u8")
                else "video/mp2t",
            )
        if (site / name).is_file():
            return route.fulfill(path=str(site / name))
        return route.abort()

    page.route("**/*", serve)

    def open_stream():
        page.goto(base)
        page.fill("#cloudInput", base + "demo.m3u8")
        page.click("#cloudSearchBtn")
        page.wait_for_selector("#player", state="attached")
        frame = page.locator("#player").element_handle().content_frame()
        frame.wait_for_selector("video", state="attached")
        return frame

    frame = open_stream()
    frame.wait_for_function("video.currentTime>1")
    frame.select_option("#speed", "1.25")
    frame.evaluate("video.pause()")
    # Do not charge the pause to a stall or force playback on a paused user.
    page.wait_for_timeout(1500)
    assert frame.evaluate("video.paused")
    frame.evaluate("video.play()")
    page.context.set_offline(True)
    page.wait_for_function(
        "document.querySelector('#playStatus').textContent.includes('联网后继续')",
        timeout=33000,
    )
    pos = frame.evaluate("video.currentTime")
    print("Offline at", pos, "manifest requests", len(attempts))
    assert pos > 1
    mode = "ok"
    t = monotonic()
    page.context.set_offline(False)
    frame.wait_for_function(
        "p=>video.currentTime>p+0.4&&!video.paused", arg=pos, timeout=9000
    )
    for route in pending:
        route.abort()
    assert frame.evaluate("video.playbackRate") == 1.25 and len(attempts) >= 2
    assert frame.evaluate("video.played.start(0)") >= pos - 0.2
    print(
        "Reconnected at",
        frame.evaluate("video.played.start(0)"),
        "after",
        round(monotonic() - t, 2),
        "s",
    )
    frame.evaluate("video.pause()")
    n = len(attempts)
    page.wait_for_timeout(11500)
    assert frame.evaluate("video.paused") and len(attempts) == n
    print("Long pause did not cause a reload")
    page.click("#closePlayerBtn")
    attempts.clear()
    mode = "deny"
    frame = open_stream()
    frame.wait_for_selector("#retryBtn", timeout=7000)
    assert len(attempts) == 1 and "无权访问" in frame.inner_text("#msg")
    print("403 stops without automatic retries")
    mode = "ok"
    frame.click("#retryBtn")
    frame.wait_for_function("video.currentTime>1")
    assert not errors, errors
    print("Manual retry OK")
    page.click("#closePlayerBtn")
    attempts.clear()
    mode = "down"
    frame = open_stream()
    frame.wait_for_selector("#retryBtn", timeout=70000)
    # The HLS library has its own request policy. Count player rebuilds, not individual HTTP attempts.
    statuses = page.evaluate("window.playerStatuses")
    progress = [s for s in statuses if "正在恢复" in s]
    print("Repeated 503 responses", len(attempts), "requests", progress)
    assert [s[-3:] for s in progress] == ["1/3", "2/3", "3/3"]
    assert not errors, errors
    browser.close()
