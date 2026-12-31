"""Opt-in live probe. Only the player's own page and same-origin JS/CSS
and two fixed player libraries may access the network. The manifest, segments and parent page are local fixtures.
Run with python tests/hls_provider_probe.py after installing Playwright and ffmpeg.
"""

import io
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

from PIL import Image
from playwright.sync_api import sync_playwright

SITE = Path(__file__).resolve().parents[1] / "VIP视频解析Pro"
BASE = "https://cloudy-one1.github.io/vip-video-parser-pro/"
SAMPLE = BASE + "fixtures/test.m3u8"
PROVIDERS = ("yutujx.com", "www.xinlangjiexi.com", "jisuzyjx.com")
HOST = sys.argv[1] if len(sys.argv) > 1 else PROVIDERS[0]
if HOST not in PROVIDERS:
    raise ValueError("Unknown player")
SECONDS = 600 if "--long" in sys.argv else 30
REMOTE = "https://" + HOST + "/"
STATIC = {
    "https://s2.pstatp.com/cdn/expire-1-M/hls.js/1.1.5/hls.min.js",
    "https://s2.pstatp.com/cdn/expire-1-M/dplayer/1.25.1/DPlayer.min.js",
}


def main():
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
                str(SECONDS + 24),
                "-vf",
                "drawbox=x=60:y=55:w=45:h=45:c=red:t=fill,drawbox=x=215:y=55:w=45:h=45:c=blue:t=fill",
                "-preset",
                "ultrafast",
                "-threads",
                "2",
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
                "3",
                "test.m3u8",
            ],
            cwd=tmp,
            check=True,
        )
        browser = pw.chromium.launch(
            args=["--autoplay-policy=no-user-gesture-required"]
        )
        ctx = browser.new_context(accept_downloads=False)
        ctx.add_init_script(
            "if (self===top) Object.defineProperty(navigator,'serviceWorker',{value:{register:()=>Promise.resolve()}})"
        )
        page = ctx.new_page()
        segments = set()
        remote = []

        def serve(r):
            req = r.request
            url = req.url
            if url.startswith(BASE + "fixtures/"):
                name = urlsplit(url).path.split("/")[-1]
                if (Path(tmp) / name).is_file():
                    if urlsplit(req.frame.url).hostname == HOST and name.endswith(
                        ".ts"
                    ):
                        segments.add(name)
                    return r.fulfill(
                        path=str(Path(tmp) / name),
                        headers={"Access-Control-Allow-Origin": "*"},
                        content_type="video/mp2t"
                        if name.endswith("ts")
                        else "application/vnd.apple.mpegurl",
                    )
            if url.startswith(BASE):
                path = (
                    SITE / (urlsplit(url[len(BASE) :]).path or "index.html")
                ).resolve()
                if path.is_file() and SITE in path.parents:
                    return r.fulfill(path=str(path))
            if url in STATIC and req.resource_type == "script" and req.method == "GET":
                return r.continue_()
            if (
                url.startswith(REMOTE)
                and req.method == "GET"
                and (
                    req.resource_type in ("stylesheet", "script", "font")
                    or (req.resource_type == "document" and not remote)
                )
            ):
                remote.append(req.resource_type)
                return r.continue_()
            return r.abort()

        ctx.route("**/*", serve)
        page.goto(BASE)
        # A suspended player must still be re-tested to detect recovery.
        page.evaluate("()=>{if(window.LINES_STATUS)window.LINES_STATUS.samples={}}")
        page.fill("#cloudInput", SAMPLE)
        page.click("#cloudSearchBtn")
        page.click("#externalHlsBtn")
        if remote:
            raise RuntimeError("Unexpected contact before consent")
        page.select_option("#externalProvider", value=str(PROVIDERS.index(HOST)))
        navigations = []
        ctx.on("page", lambda _: navigations.append("popup"))
        page.on("download", lambda _: navigations.append("download"))
        page.on(
            "framenavigated",
            lambda f: (
                navigations.append("unexpected navigation")
                if (
                    f == page.main_frame
                    or (f.name == "externalPreview" and not f.url.startswith(REMOTE))
                )
                else None
            ),
        )
        page.on(
            "requestfailed",
            lambda req: (
                print("Network failure", req.resource_type, req.failure)
                if req.url.startswith(REMOTE) or req.url in STATIC
                else None
            ),
        )
        page.on(
            "response",
            lambda r: (
                print("HTTP", r.status, r.request.resource_type)
                if r.url.startswith(REMOTE) or r.url in STATIC
                else None
            ),
        )
        start = time.monotonic()
        page.click("#openExternalHls")
        video = page.frame_locator("#externalPreview").locator("video").first
        video.wait_for(state="visible", timeout=16000)
        loaded = time.monotonic() - start
        video.evaluate("v=>{v.muted=true;v.play().catch(()=>{})}")

        def state():
            return video.evaluate("""v=>[v.currentTime,v.videoWidth,v.getVideoPlaybackQuality().totalVideoFrames,
                v.error?.code, v.played.length, v.played.length?v.played.end(0)-v.played.start(0):0]""")

        def marker():
            with Image.open(io.BytesIO(video.screenshot(timeout=5000))) as im:
                rgb = im.convert("RGB")
                w, h = rgb.size
                a = rgb.getpixel((int(w * 0.26), int(h * 0.43)))
                b = rgb.getpixel((int(w * 0.74), int(h * 0.43)))
                return a[0] > 180 and max(a[1:]) < 90 and b[2] > 180 and max(b[:2]) < 90

        while state()[0] < 0.1 and time.monotonic() - start < 16:
            page.wait_for_timeout(100)
        first = time.monotonic() - start
        initial = state()[0]
        since = time.monotonic()
        identified = marker()
        print(
            HOST,
            "ready",
            round(loaded, 2),
            "first",
            round(first, 2),
            "marker",
            identified,
            flush=True,
        )
        last = 0
        while time.monotonic() - since < SECONDS + 25:
            current, width, frames, error, count, played = state()
            if current - initial >= SECONDS or error or navigations:
                break
            if current - last >= 60:
                print(HOST, round(current, 1), frames, len(segments), flush=True)
                last = current
            page.wait_for_timeout(500)
        elapsed = time.monotonic() - since
        stall = max(0, 1 - (current - initial) / max(0.01, elapsed))
        identified = identified and marker()
        target = SECONDS + 12
        video.evaluate("(v,t)=>{v.currentTime=t;v.play().catch(()=>{})}", target)
        then = time.monotonic()
        while state()[0] < target + 1 and time.monotonic() - then < 8:
            page.wait_for_timeout(200)
        seek = target + 1 <= state()[0] < target + 10 and marker()
        metrics = {
            "host": HOST,
            "ready": round(loaded, 2),
            "first": round(first, 2),
            "seconds": round(played, 1),
            "frames": frames,
            "segments": len(segments),
            "stallPct": round(100 * stall, 2),
            "seek": seek,
            "marker": identified,
            "unexpected": len(navigations),
            "mediaError": error,
        }
        print(json.dumps(metrics), flush=True)
        if (
            loaded > 8
            or first > 10
            or count != 1
            or error
            or played < SECONDS
            or width != 320
            or frames < SECONDS * 13
            or len(segments) < SECONDS // 3
            or stall >= 0.03
            or not seek
            or not identified
            or navigations
        ):
            raise RuntimeError("Playback acceptance failed")
        page.click("#externalHls [data-close]")
        browser.close()


if __name__ == "__main__":
    main()
