"""Exercise subscriptions locally with a mocked HTTPS feed. No external requests."""

import json
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

site = Path(__file__).resolve().parents[1] / "VIP视频解析Pro"
base = "https://app.test/"
url = "https://lists.test/family.json?access=private"
requests = []
errors = []


def item(key, name):
    return {
        "id": key,
        "name": name,
        "prefix": f"https://{key}.test/?url={{url}}",
        "group": "家庭",
    }


items = [
    item("first", "客厅线路"),
    item("second", "书房线路"),
    item("third", "备用线路"),
]
feed = json.dumps({"version": 1, "lines": items}, ensure_ascii=False)


def serve(route):
    dest = route.request.url
    if dest.startswith(base):
        path = (site / (urlsplit(dest).path[1:] or "index.html")).resolve()
        if site in path.parents and path.is_file():
            return route.fulfill(path=str(path))
    if dest.startswith("https://original.test/?url="):
        return route.fulfill(content_type="text/html", body="<p>Fixture</p>")
    if dest == url:
        requests.append(dest)
        assert not (set(route.request.headers) & {"cookie", "referer", "authorization"})
        if feed is None:
            return route.abort()
        return route.fulfill(
            content_type="application/json",
            body=feed,
            headers={"access-control-allow-origin": "*"},
        )
    errors.append(dest)
    route.abort()


with sync_playwright() as pw:
    b = pw.chromium.launch()
    p = b.new_page(viewport={"width": 1240, "height": 900})
    p.set_default_timeout(4500)
    p.route("**/*", serve)
    p.add_init_script(
        "if(self===top) Object.defineProperty(navigator,'serviceWorker',{value:{register:()=>Promise.resolve()}})"
    )
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.on("dialog", lambda d: d.accept())

    def click(id):
        p.locator("#" + id).click()

    def state():
        return p.evaluate('JSON.parse(localStorage.getItem("vvpro.directory.v1"))')

    def widths():
        for w, h in [(320, 710), (390, 844), (1240, 900)]:
            p.set_viewport_size({"width": w, "height": h})
            p.wait_for_timeout(75)
            assert p.evaluate(
                'document.body.scrollWidth<=innerWidth && [...document.querySelectorAll("dialog[open]")].every(n=>n.scrollWidth<=n.clientWidth+1)'
            ), w

    def load():
        p.fill("#sourceName", "家庭影音")
        p.fill("#sourceUrl", url)
        click("fetchSource")
        p.wait_for_selector("#sourcePreview")

    p.goto(base)
    p.evaluate(
        """localStorage.setItem('vvpro.lines',JSON.stringify([{id:'local0',name:'旧线路',prefix:'https://original.test/?url='}]))"""
    )
    p.reload()
    click("toolsBtn")
    click("settingsSources")
    widths()
    assert requests == []
    load()
    assert "新增 3" in p.inner_text("#planSummary")
    widths()
    click("discardPlan")
    assert state() is None
    load()
    click("applyPlan")
    assert len(state()["lines"]) == 4 and len(state()["feeds"]) == 1
    assert state()["lines"][0]["name"] == "旧线路"
    click("editDirectory")
    widths()

    def row(name):
        return p.locator(".dir-row").filter(has_text=name)

    row("客厅线路").get_by_text("编辑").click()
    p.fill("#newLineName", "自定名称")
    p.click("#addLineForm [type=submit]")
    row("书房线路").get_by_text("置顶").click()
    assert "书房线路" in p.locator("#lineList button").first.inner_text()
    row("书房线路").get_by_text("停用").click()
    assert "书房线路" not in p.inner_text("#lineList")
    p.select_option("#groupFilter", value="group:家庭")
    assert p.locator(".dir-row").count() == 3
    click("subscriptionsBtn")
    before = state()
    feed = json.dumps(
        [
            item("first", "上游改名"),
            {**item("second", "新的书房"), "prefix": "https://changed.test/?url="},
            item("new", "新增线路"),
            item("original", "重复接口"),
        ]
    )
    p.click("#sourceList button:first-child")
    p.wait_for_selector("#sourcePreview")
    assert state() == before
    summary = p.inner_text("#planSummary")
    for text in ["新增 1", "保留本机 1", "更新 1", "移除 1", "跳过重复 1"]:
        assert text in summary, summary
    widths()
    click("applyPlan")
    data = state()
    assert data["lines"][1]["name"] == "自定名称"
    assert data["lines"][2]["disabled"] and data["lines"][2]["pinned"]
    assert data["lines"][2]["prefix"] == "https://changed.test/?url="
    assert data["lines"][-1]["name"] == "新增线路"
    print(
        "Preview, cancellation, legacy migration, merge conflicts and local preferences OK"
    )
    for broken in [
        None,
        "<html>error</html>",
        '[{"id":"bad","name":"test","prefix":"javascript:alert(1)"}]',
    ]:
        feed = broken
        p.click("#sourceList button:first-child")
        p.wait_for_selector("#sourceStatus.bad")
        assert state() == data
    with p.expect_download() as download:
        click("exportLines")
    export = download.value.path().read_bytes()
    assert b"private" not in export and b"lists.test" not in export
    p.click("#sourceList button:last-child")
    click("applyPlan")
    assert state()["feeds"] == [] and len(state()["lines"]) == 4
    assert not any(x.get("source") for x in state()["lines"])
    count = len(requests)
    p.reload()
    assert len(requests) == count
    click("subscriptionsBtn")
    p.locator("#lineFile").set_input_files(
        {"name": "export.json", "mimeType": "application/json", "buffer": export}
    )
    p.wait_for_selector("#sourcePreview")
    assert "跳过重复 4" in p.inner_text("#planSummary")
    click("discardPlan")
    p.click("#sources [data-close]")
    p.locator("#lineList button").filter(has_text="旧线路").click()
    p.fill("#cloudInput", "https://movie.test/sample")
    click("cloudSearchBtn")
    click("acceptRisk")
    p.wait_for_function(
        "document.querySelector('#playStatus').textContent.includes('待确认')"
    )
    click("toolsBtn")
    click("settingsSources")
    feed = json.dumps([item("extra", "暂存线路")])
    load()
    click("applyPlan")
    assert "暂存线路" not in p.locator("#liveLine").inner_text()
    p.click("#sources [data-close]")
    click("closePlayerBtn")
    assert "暂存线路" in p.inner_text("#lineList")
    click("subscriptionsBtn")
    p.click("#sourceList button:last-child")
    p.click("#planNote button")
    click("applyPlan")
    assert not any(x["name"] == "暂存线路" for x in state()["lines"])
    print("Deferred update during playback and unsubscribe with removal OK")
    feed = json.dumps([item("again", "新来源")])
    load()
    p.evaluate(
        'localStorage.setItem("vvpro.directory.v1",JSON.stringify({...JSON.parse(localStorage.getItem("vvpro.directory.v1")),otherTab:true}))'
    )
    click("applyPlan")
    assert "刷新" in p.inner_text("#sourceStatus")
    assert state()["otherTab"] and state()["feeds"] == []
    assert not errors, errors
    print(
        "Network and validation errors, export/import, unsubscribe and stale tab protection OK"
    )
    b.close()
