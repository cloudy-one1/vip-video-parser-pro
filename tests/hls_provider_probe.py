"""Opt-in live probe. Only the player's own page and same-origin JS/CSS
and two fixed player libraries may access the network. The manifest, segments and parent page are local fixtures.
Run with python tests/hls_provider_probe.py after installing Playwright and ffmpeg.
"""

import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

SITE = Path(__file__).resolve().parents[1] / "VIP视频解析Pro"
BASE = "https://cloudy-one1.github.io/vip-video-parser-pro/"
SAMPLE = BASE + "fixtures/test.m3u8"
PROVIDERS = ("yutujx.com", "www.xinlangjiexi.com", "jisuzyjx.com")
HOST = sys.argv[1] if len(sys.argv) > 1 else PROVIDERS[0]
if HOST not in PROVIDERS:
    raise ValueError("Unknown player")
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
                "40",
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
        page.click("#openExternalHls")
        video = page.frame_locator("#externalPreview").locator("video").first
        video.wait_for(state="attached", timeout=16000)
        video.evaluate("v=>{v.muted=true;v.play().catch(()=>{})}")
        page.wait_for_timeout(32000)
        seconds, width, frames, error = video.evaluate(
            "v=>[v.played.length===1?v.played.end(0)-v.played.start(0):0,v.videoWidth,v.getVideoPlaybackQuality().totalVideoFrames,v.error?.code]"
        )
        print(
            f"{HOST} controlled silent HLS fixture: {seconds:.2f}s, {frames} frames, {len(segments)} segments, media error={error}"
        )
        if error or seconds < 30 or width != 320 or frames < 400 or len(segments) < 10:
            raise RuntimeError("No continuous sample")
        page.click("#externalHls [data-close]")
        browser.close()


if __name__ == "__main__":
    main()
