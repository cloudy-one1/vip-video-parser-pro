"""Exercise the routing UI against a local fixture and mocked cross-origin pages."""

import base64
import json
import subprocess
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

site = Path(__file__).resolve().parents[1] / "VIP视频解析Pro"
base = "https://screen.test/"
lines = [
    {"id": f"line{i}", "name": f"Test {i}", "prefix": f"https://mock{i}.test/?url="}
    for i in range(6)
]
requests = []
pending = []
errors = []
# The only positive fixture is a generated test pattern served in a cross-origin frame.
clip = subprocess.check_output(
    [
        "ffmpeg",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=240x136:rate=12",
        "-t",
        "3",
        "-c:v",
        "libvpx",
        "-an",
        "-f",
        "webm",
        "pipe:1",
    ]
)
encoded = base64.b64encode(clip).decode("ascii")


def serve(route):
    url = urlsplit(route.request.url)
    if url.hostname == "screen.test":
        path = (site / (url.path[1:] or "index.html")).resolve()
        if site in path.parents and path.is_file():
            return route.fulfill(path=str(path))
    if route.request.resource_type == "document" and url.hostname.startswith("mock"):
        requests.append(url.hostname)
        if "hang" in url.query:
            pending.append(route)
            return
        if url.hostname == "mock3.test":
            return route.fulfill(
                content_type="text/html",
                body=f'<video loop muted autoplay playsinline src="data:video/webm;base64,{encoded}" onplaying="this.dataset.playing=1"></video>',
            )
        return route.fulfill(content_type="text/html", body="<p>Test frame</p>")
    route.abort()


with sync_playwright() as pw:
    browser = pw.chromium.launch()
    page = browser.new_page()
    page.add_init_script(
        "if(self===top) Object.defineProperty(navigator,'serviceWorker',{value:{register:()=>Promise.resolve()}})"
    )
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.route("**/*", serve)
    page.set_default_timeout(4000)
    page.goto(base)
    page.evaluate(
        """lines=>{
      localStorage.setItem('vvpro.linesVer','2');
      localStorage.setItem('vvpro.lines',JSON.stringify(lines));
      localStorage.setItem('vvpro.activeLine','line4');
    }""",
        lines,
    )
    page.reload()
    # Only advance the parser deadline. All navigations still use real browser iframes.
    page.evaluate("""()=>{
      const timer=window.setTimeout;
      window.setTimeout=(f,delay,...args)=>{if(delay===8000)window.deadline=f;return timer(f,delay,...args)};
    }""")

    def click(id):
        page.locator("#" + id).click()

    def begin(path):
        page.fill("#cloudInput", "https://v.qq.com/" + path)
        click("cloudSearchBtn")
        if page.is_visible("#risk"):
            click("acceptRisk")

    def loaded():
        page.wait_for_function(
            "document.querySelector('#playStatus').textContent.includes('待确认')"
        )
        return page.input_value("#liveLine")

    def log():
        return page.evaluate('JSON.parse(localStorage.getItem("vvpro.routeLog"))')

    def requests_seen(n):
        for _ in range(60):
            if len(requests) >= n:
                return
            page.wait_for_timeout(30)
        raise AssertionError(requests)

    assert page.locator("#healthBtn").is_visible()
    click("healthBtn")
    assert page.locator("#healthRows details").count() == 6
    assert page.locator("#healthRows .day-unknown").count() == 180
    page.click("#health [data-close]")
    begin("one")
    assert loaded() == "line0"
    assert not log()["events"]
    click("badLineBtn")
    page.click("[data-issue=black]")
    assert loaded() == "line1"
    click("switchLineBtn")
    assert loaded() == "line2"
    click("prevLineBtn")
    assert loaded() == "line1"
    click("switchLineBtn")
    assert loaded() == "line3"
    page.frame_locator("#player").locator('video[data-playing="1"]').wait_for()
    assert page.is_enabled("#goodLineBtn")
    click("goodLineBtn")
    assert log()["runs"][0]["switches"] == 4
    assert [e["kind"] for e in log()["events"]] == ["black", "ok"]
    click("switchLineBtn")
    assert loaded() == "line4"
    click("switchLineBtn")
    assert loaded() == "line5"
    assert page.is_disabled("#switchLineBtn")
    assert "已试完" in page.inner_text("#routeNote")
    click("closePlayerBtn")
    begin("two")
    assert loaded() == "line3"
    page.frame_locator("#player").locator('video[data-playing="1"]').wait_for()
    assert page.is_enabled("#goodLineBtn")
    click("goodLineBtn")
    click("closePlayerBtn")
    click("parseModeBtn")
    page.locator("#lineList button").first.click()
    begin("two")
    assert loaded() == "line0"
    click("autoSwitchBtn")
    click("closePlayerBtn")
    print(
        "Manual override, platform feedback, previous, deduplication and exhaustion OK"
    )
    requests.clear()
    begin("hang")
    for i in range(4):
        requests_seen(i + 1)
        page.evaluate("window.deadline()")
    assert len(set(requests)) == len(requests) == 4
    assert "上限" in page.inner_text("#routeNote")
    assert [e["kind"] for e in log()["events"]].count("timeout") == 4
    # 达到上限后的第 4 次超时只记录、不卸载页面,并给出手动换线入口
    assert page.locator("#player").get_attribute("src")
    assert page.is_visible("#loadingSwitchBtn")
    click("switchLineBtn")
    requests_seen(5)
    click("stopLineBtn")
    page.evaluate("window.deadline()")
    page.wait_for_timeout(200)
    assert len(requests) == 5
    assert not page.locator("#player").get_attribute("src")
    assert "已停止" in page.inner_text("#routeTrail")
    assert "https://" not in json.dumps(log())
    click("closePlayerBtn")
    click("healthBtn")
    print("Controlled sessions:", log()["runs"])
    assert "25%" in page.inner_text("#healthMetrics")
    page.click("#health [data-close]")
    # 关闭自动换线后,超时同样只记录、不卸载页面;页面随后加载成功仍可确认能播
    begin("toggle")
    loaded()
    click("autoSwitchBtn")
    click("closePlayerBtn")
    before = len(log()["events"])
    target = len(requests) + 1
    begin("late-hang")
    requests_seen(target)
    count = len(requests)
    page.evaluate("window.deadline()")
    assert len(requests) == count
    assert page.locator("#player").get_attribute("src")
    assert "加载较慢" in page.inner_text("#loadingMsg")
    assert page.is_visible("#loadingSwitchBtn")
    assert [e["kind"] for e in log()["events"]][before:] == ["timeout"]
    pending.pop().fulfill(content_type="text/html", body="<p>Late frame</p>")
    loaded()
    assert page.is_hidden("#loadingSwitchBtn")
    click("goodLineBtn")
    assert [e["kind"] for e in log()["events"]][before:] == ["timeout", "ok"]
    print("Timeout without auto-switch keeps the page and allows late confirmation")
    click("closePlayerBtn")
    click("healthBtn")
    page.on("dialog", lambda d: d.accept())
    page.click("#health > details summary")
    click("resetReports")
    assert log() == {"events": [], "runs": []}
    for route in pending:
        route.abort()
    assert not errors, errors
    print("Automatic cap, stop, timeout attribution, metrics and clearing OK")
    browser.close()
