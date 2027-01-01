# -*- coding: utf-8 -*-
"""line_checker 纯逻辑单测:归类启发式 + config.js 文本解析 + 徽标分档 + 重定向护栏。
CI 里由 `python -m unittest discover -s tests` 执行;重定向用例需要 requests(CI 已装),
本机没装时自动跳过,其余用例零第三方依赖、不出网。
"""
import contextlib
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

TOOLS = Path(__file__).resolve().parents[1] / "VIP视频解析Pro" / "tools"
sys.path.insert(0, str(TOOLS))

import line_checker  # noqa: E402
from line_checker import (  # noqa: E402
    MAX_REDIRECT_HOPS, _redirect_target_allowed, _requests_home, badge_color, classify,
    daily_health, parse_config_lines, registrable, sample_history,
)

try:
    import requests
except ImportError:  # 本地未装 requests:重定向用例跳过,不影响其余纯逻辑用例
    requests = None

HOME = "https://jx.example.com/"
PUBLIC = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0))]
PRIVATE = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.1.2.3", 0))]


class DailyHealthTests(unittest.TestCase):
    def test_samples_do_not_count_missing_days_or_infrastructure_skips(self):
        old = {"samples": {"2026-11-22": {"yutu": "failure"}, "2026-12-01": {"xinlang": "failure"}}}
        result = sample_history("2026-12-02T01:00:00+08:00", old, {"jisu":"skipped","yutu":"success"})
        self.assertEqual(result, {"2026-12-01":{"xinlang":"failure","yutu":"success"}})

    def test_utc_dates_and_replacement(self):
        old = {"daily": {"2026-11-30": {"x": "up"}, "2026-12-01": {"x": "down"},
                         "2026-12-30": {"x": "down"}}}
        snap = {"checkedAt": "2026-12-31T04:00:00+08:00",
                "lines": {"x": {"status": "up", "title": "ignore"}, "y": {"status": "other"}}}
        self.assertEqual(daily_health(snap, old), {
            "2026-12-01": {"x": "down"}, "2026-12-30": {"x": "up"}})

    def test_missing_or_corrupt_history(self):
        snap = {"checkedAt": "2026-12-01T10:00:00Z", "lines": {"x": {"status": "blocked"}}}
        for previous in (None, [], {"daily": 123}):
            self.assertEqual(daily_health(snap, previous), {"2026-12-01": {"x": "blocked"}})


class ClassifyTests(unittest.TestCase):
    def test_parked_even_if_http_200(self):
        result, _ = classify(200, "Example", "This domain may be for sale.", HOME, HOME)
        self.assertEqual(result, "down")

    def test_connection_failure(self):
        status, note = classify(0, "", "", HOME, HOME)
        self.assertEqual(status, "down")
        self.assertIn("连接失败", note)

    def test_cloudflare_challenge(self):
        status, _ = classify(200, "Just a moment...", "", HOME, HOME)
        self.assertEqual(status, "blocked")

    def test_nginx_403_page(self):
        text = "<hr>403 Forbidden<p>nginx</p>"
        status, note = classify(200, "", text, HOME, HOME)
        self.assertEqual(status, "down")
        self.assertIn("403", note)

    def test_parking_page(self):
        status, note = classify(200, "", "domain for sale, buy this domain", HOME, HOME)
        self.assertEqual(status, "down")
        self.assertIn("停放", note)

    def test_farewell_page(self):
        status, note = classify(200, "", "江湖路远，后会无期。此去一别，望君珍重。", HOME, HOME)
        self.assertEqual(status, "down")
        self.assertIn("告别页", note)

    def test_redirect_shell(self):
        status, note = classify(200, "", "Redirecting", HOME, HOME)
        self.assertEqual(status, "down")
        self.assertIn("空壳", note)

    def test_cross_domain_redirect(self):
        status, note = classify(200, "播放器", "正文内容足够长一些。", "https://elsewhere.org/", HOME)
        self.assertEqual(status, "down")
        self.assertIn("跳转", note)

    def test_http_403_blocked(self):
        self.assertEqual(classify(403, "", "", HOME, HOME)[0], "blocked")

    def test_http_404_down(self):
        self.assertEqual(classify(404, "", "", HOME, HOME)[0], "down")

    def test_healthy_up(self):
        status, note = classify(200, "解析播放器", "这是一个内容正常的页面，字数远超一行判断阈值。", HOME, HOME)
        self.assertEqual(status, "up")
        self.assertEqual(note, "")


class ExpiryPageTests(unittest.TestCase):
    """“已到期”不再一刀切判停放:正常解析页的会员到期提示不算,域名过期页仍算。"""

    NORMAL = ("您的VIP会员已到期,续费后可继续享受高清解析。线路一 线路二 线路三 在线解析 "
              "高速通道 支持爱奇艺 腾讯视频 优酷 芒果TV 哔哩哔哩")

    def test_vip_membership_expiry_notice_is_not_a_parked_page(self):
        status, note = classify(200, "VIP解析", self.NORMAL, HOME, HOME)
        self.assertEqual(status, "up")
        self.assertEqual(note, "")

    def test_domain_word_far_from_marker_is_not_context(self):
        # 页脚提到“域名”但离“已到期”很远(>20 字),仍按正常页处理
        text = "您的VIP会员已到期,请开通会员后继续使用。" + "播放列表 解析记录 设置中心 " * 6 + "本站域名 jx.example.com"
        self.assertEqual(classify(200, "", text, HOME, HOME)[0], "up")

    def test_real_domain_expiry_pages_are_still_down(self):
        for title, text in (
            ("", "您访问的域名已到期,请联系注册商续费。"),
            ("域名已到期", "该页面由注册局提供,仅供临时展示。" * 10),
            ("", "Domain expired 域名已到期"),
            ("", "已到期"),
        ):
            with self.subTest(title=title, text=text[:20]):
                status, note = classify(200, title, text, HOME, HOME)
                self.assertEqual(status, "down")
                self.assertIn("停放", note)


class ParseConfigTests(unittest.TestCase):
    def test_parse_with_extra_fields(self):
        """config.js 条目带 up 家族字段后仍能解析(向前兼容)。"""
        src = (
            "window.DEFAULT_LINES = [\n"
            "  { id: 'lxyy', name: 'LXYY解析', prefix: 'https://a.example/?url=', up: 'lx' },\n"
            "  { id: 'b', name: 'B线', prefix: 'https://b.example/?url=' },\n"
            "]\n"
        )
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as fh:
            fh.write(src)
            path = fh.name
        try:
            lines = parse_config_lines(Path(path))
        finally:
            Path(path).unlink(missing_ok=True)
        self.assertEqual([l["id"] for l in lines], ["lxyy", "b"])
        self.assertEqual(lines[0]["prefix"], "https://a.example/?url=")
        self.assertEqual(lines[0]["name"], "LXYY解析")

    def test_empty_config_raises(self):
        """解析失败抛普通异常(ValueError),库调用方(gateway)能兜住,而不是 SystemExit。"""
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as fh:
            fh.write("window.DEFAULT_LINES = [];")
            path = fh.name
        try:
            with self.assertRaises(ValueError):
                parse_config_lines(Path(path))
        finally:
            Path(path).unlink(missing_ok=True)

    def test_missing_config_file_is_a_normal_exception(self):
        with self.assertRaises(OSError):
            parse_config_lines(Path(tempfile.gettempdir()) / "vvpro-no-such-config.js")

    def test_cli_still_exits_nonzero_with_reason(self):
        """main() 把解析失败转成非零退出码并在 stderr 打印原因(沿用原先 SystemExit 的行为)。
        把脚本复制到临时目录、配上解析不出线路的 config.js,跑真实子进程验证退出码。"""
        root = Path(tempfile.mkdtemp(prefix="vvpro-cli-"))
        (root / "tools").mkdir()
        (root / "js").mkdir()
        shutil.copy(line_checker.__file__, root / "tools" / "line_checker.py")
        (root / "js" / "config.js").write_text("window.DEFAULT_LINES = [];", encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, str(root / "tools" / "line_checker.py"), "--no-browser",
             "--out-dir", str(root / "out")],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding="utf-8", check=False,
        )
        self.assertEqual(proc.returncode, 1, proc.stderr)
        self.assertIn("解析出任何线路", proc.stderr)
        self.assertFalse((root / "out" / "lines-status.json").exists())  # 失败时不写快照


class _Resp:
    """替代 requests 响应的最小假对象。"""

    def __init__(self, code, location=None, text=""):
        self.status_code = code
        self.headers = {"Location": location} if location else {}
        self.text = text
        self.url = ""


def _chain(responses):
    """按顺序给出响应、记录每次请求 url 的 requests.get 替身。"""
    calls = []

    def fake_get(url, **kwargs):
        calls.append(url)
        resp = responses[len(calls) - 1]
        resp.url = url
        return resp

    return fake_get, calls


@unittest.skipIf(requests is None, "requests 未安装:跳过重定向护栏用例")
class RedirectGuardTests(unittest.TestCase):
    """requests 兜底路径的手动重定向:最多 5 跳、仅 http/https、不跟私网/环回/链路本地/保留目标。"""

    def _run(self, responses, resolve=PUBLIC):
        """resolve=None 时不打桩 getaddrinfo(字面 IP 走系统解析,不出网)。"""
        fake_get, calls = _chain(responses)
        patches = [mock.patch.object(requests, "get", side_effect=fake_get)]
        if resolve is not None:
            patches.append(mock.patch.object(line_checker.socket, "getaddrinfo", return_value=resolve))
        with contextlib.ExitStack() as stack:
            get = stack.enter_context(patches[0])
            gai = stack.enter_context(patches[1]) if len(patches) > 1 else None
            result = _requests_home(HOME, 5)
        for call in get.call_args_list:
            self.assertIs(call.kwargs["allow_redirects"], False)   # 不再把跟随权交给 requests
        return result, calls, gai

    def test_follows_public_redirect_and_reports_final_url(self):
        result, calls, gai = self._run([_Resp(302, "https://elsewhere.org/"), _Resp(200, text="ok")])
        self.assertEqual(result, (200, "", "ok", "https://elsewhere.org/"))
        self.assertEqual(calls, [HOME, "https://elsewhere.org/"])
        # 一次查首页域名(fake-ip 网络判定),一次查跳转目标
        self.assertEqual(gai.call_args_list,
                         [mock.call("jx.example.com", None), mock.call("elsewhere.org", None)])

    def test_relative_location_resolves_against_current_url(self):
        result, calls, _ = self._run([_Resp(301, "/home?x=1"), _Resp(200)])
        self.assertEqual(calls, [HOME, "https://jx.example.com/home?x=1"])
        self.assertEqual(result[3], "https://jx.example.com/home?x=1")

    def test_redirect_hops_are_capped(self):
        hops = [_Resp(302, "https://hop%d.example.org/" % i) for i in range(MAX_REDIRECT_HOPS + 3)]
        result, calls, _ = self._run(hops)
        self.assertEqual(len(calls), MAX_REDIRECT_HOPS + 1)     # 首页 + 最多 5 跳
        self.assertEqual(result[0], 302)                       # 超限:最后一跳的 3xx 当最终响应
        self.assertEqual(result[3], calls[-1])

    def test_3xx_without_location_is_returned_as_is(self):
        result, calls, _ = self._run([_Resp(302)])
        self.assertEqual(calls, [HOME])
        self.assertEqual((result[0], result[3]), (302, HOME))

    def test_refuses_redirect_to_private_or_reserved_literal_ip(self):
        targets = (
            "http://127.0.0.1:8787/", "http://10.0.0.1/", "http://192.168.1.1/",
            "http://172.16.5.5/", "http://169.254.169.254/latest/meta-data/",
            "http://100.64.0.1/", "http://0.0.0.0/", "http://224.0.0.1/", "http://240.0.0.1/",
            "http://[::1]/", "http://[fc00::1]/", "http://[fe80::1]/", "http://[::ffff:127.0.0.1]/",
        )
        for target in targets:
            with self.subTest(target=target):
                self.assertFalse(_redirect_target_allowed(target))
                result, calls, _ = self._run([_Resp(302, target)], resolve=None)
                self.assertEqual(calls, [HOME])                # 只请求了首页,没跟随
                self.assertEqual((result[0], result[3]), (302, HOME))

    def test_public_literal_ip_is_allowed(self):
        for target in ("http://8.8.8.8/", "https://1.1.1.1/", "https://[2001:4860:4860::8888]/"):
            with self.subTest(target=target):
                self.assertTrue(_redirect_target_allowed(target))

    def test_refuses_redirect_to_host_resolving_to_private_address(self):
        for resolve in (PRIVATE, PUBLIC + PRIVATE):            # 任一解析结果命中即拒
            with self.subTest(resolve=resolve):
                self.assertFalse(_redirect_target_allowed("http://cdn.example.net/x"))
                result, calls, _ = self._run([_Resp(302, "http://cdn.example.net/x")], resolve=resolve)
                self.assertEqual(calls, [HOME])
                self.assertEqual(result[0], 302)

    def test_refuses_redirect_when_resolution_fails(self):
        with mock.patch.object(line_checker.socket, "getaddrinfo",
                               side_effect=socket.gaierror(-2, "Name or service not known")):
            self.assertFalse(_redirect_target_allowed("http://nx.example/"))
        with mock.patch.object(line_checker.socket, "getaddrinfo", return_value=[]):
            self.assertFalse(_redirect_target_allowed("http://empty.example/"))

    def test_fake_ip_proxy_network_follows_public_names_but_still_refuses_private(self):
        """fake-ip 模式代理(Clash 等)把所有域名解析到 198.18.0.0/15:这不算私网证据,
        否则此类网络里所有域名跳转都会被误拒;但真正的私网/环回目标照样拒绝。"""
        answers = {"jx.example.com": "198.18.1.1", "cdn.example.net": "198.18.1.2",
                   "intranet.example": "10.0.0.5"}
        real_getaddrinfo = socket.getaddrinfo

        def fake_getaddrinfo(host, *args, **kwargs):
            if host not in answers:                  # localhost 等仍交给系统解析
                return real_getaddrinfo(host, *args, **kwargs)
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (answers[host], 0))]

        with mock.patch.object(line_checker.socket, "getaddrinfo", side_effect=fake_getaddrinfo):
            self.assertTrue(line_checker._behind_fake_ip(HOME))
            self.assertTrue(_redirect_target_allowed("https://cdn.example.net/", fake_ip=True))
            self.assertFalse(_redirect_target_allowed("http://cdn.example.net/", fake_ip=False))
            self.assertFalse(_redirect_target_allowed("https://intranet.example/", fake_ip=True))
            self.assertFalse(_redirect_target_allowed("http://127.0.0.1:8787/", fake_ip=True))
            self.assertFalse(_redirect_target_allowed("http://localhost:8787/", fake_ip=True))
            self.assertFalse(_redirect_target_allowed("http://169.254.169.254/", fake_ip=True))
            fake_get, calls = _chain([_Resp(302, "https://cdn.example.net/"), _Resp(200)])
            with mock.patch.object(requests, "get", side_effect=fake_get):
                self.assertEqual(_requests_home(HOME, 5)[0], 200)   # 公网域名的跳转被跟随
                self.assertEqual(calls, [HOME, "https://cdn.example.net/"])
            fake_get, calls = _chain([_Resp(302, "https://intranet.example/")])
            with mock.patch.object(requests, "get", side_effect=fake_get):
                self.assertEqual(_requests_home(HOME, 5)[0], 302)   # 内网域名仍不跟随
                self.assertEqual(calls, [HOME])
        with mock.patch.object(line_checker.socket, "getaddrinfo", return_value=PUBLIC):
            self.assertFalse(line_checker._behind_fake_ip(HOME))     # 正常 DNS 不算 fake-ip 网络

    def test_refuses_non_http_schemes(self):
        fake_get, calls = _chain([_Resp(302)])
        with mock.patch.object(requests, "get", side_effect=fake_get), \
             mock.patch.object(line_checker.socket, "getaddrinfo") as gai:
            for target in ("file:///etc/passwd", "ftp://elsewhere.org/x", "javascript:alert(1)",
                           "data:text/html,hi", "https:///no-host/"):
                with self.subTest(target=target):
                    self.assertFalse(_redirect_target_allowed(target))
            gai.assert_not_called()                            # 方案不对就不去解析
            self.assertEqual(calls, [])

    def test_unfollowed_3xx_is_classified_by_content_like_other_3xx(self):
        """未被跟随的 3xx 交给 classify 的既有口径:与 2xx 同一分支,看页面内容归类。"""
        self.assertEqual(classify(302, "302 Found", "302 Found nginx", HOME, HOME), ("up", ""))
        status, note = classify(302, "Redirecting", "Redirecting…", HOME, HOME)
        self.assertEqual(status, "down")
        self.assertIn("空壳", note)


class MiscTests(unittest.TestCase):
    def test_registrable(self):
        self.assertEqual(registrable("a.b.example.com"), "example.com")
        self.assertEqual(registrable("localhost"), "localhost")

    def test_badge_color(self):
        self.assertEqual(badge_color(0.9), "brightgreen")
        self.assertEqual(badge_color(0.6), "orange")
        self.assertEqual(badge_color(0.1), "red")


if __name__ == "__main__":
    unittest.main()
