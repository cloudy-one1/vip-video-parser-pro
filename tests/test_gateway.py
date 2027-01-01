# -*- coding: utf-8 -*-
"""gateway 安全边界与生命周期单测:仅访问本机临时端口,不触发外部探测。"""

import http.client
import io
import json
import socket
import subprocess
import sys
import threading
import time
import unittest
from contextlib import redirect_stdout
from http.client import HTTPConnection
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from urllib.parse import urlencode

TOOLS = Path(__file__).resolve().parents[1] / "VIP视频解析Pro" / "tools"
sys.path.insert(0, str(TOOLS))

import gateway  # noqa: E402

CLIENT_HEADERS = {gateway.CLIENT_HEADER: gateway.CLIENT_HEADER_VALUE}
_MISSING = object()


class GatewayHttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._saved_handler_attrs = {
            name: getattr(gateway.Handler, name, _MISSING)
            for name in ("allow_extra", "allow_null", "probe_timeout")
        }
        cls._saved_slots = (gateway.PROBE_REQUEST_SLOTS, gateway.PROBE_SLOTS)
        cls._saved_active = gateway.PROBE_ACTIVE
        gateway.Handler.allow_extra = frozenset()
        gateway.Handler.allow_null = False
        gateway.Handler.probe_timeout = 1
        cls.server = gateway.ThreadingHTTPServer(("127.0.0.1", 0), gateway.Handler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(
            target=cls.server.serve_forever,
            kwargs={"poll_interval": 0.01},
            daemon=True,
        )
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)
        for name, value in cls._saved_handler_attrs.items():
            if value is _MISSING:
                delattr(gateway.Handler, name)
            else:
                setattr(gateway.Handler, name, value)
        gateway.PROBE_REQUEST_SLOTS, gateway.PROBE_SLOTS = cls._saved_slots
        with gateway.PROBE_STATE_LOCK:
            gateway.PROBE_ACTIVE = cls._saved_active
        with gateway.LOCK:
            gateway.REPORTS.clear()
            gateway.BEST_CACHE.clear()
            gateway.REPORT_STAMPS.clear()

    def setUp(self):
        gateway.Handler.allow_extra = frozenset()
        gateway.Handler.allow_null = False
        gateway.Handler.probe_timeout = 1
        gateway.PROBE_REQUEST_SLOTS = threading.BoundedSemaphore(gateway.PROBE_CONCURRENCY)
        gateway.PROBE_SLOTS = threading.BoundedSemaphore(gateway.PROBE_CONCURRENCY)
        with gateway.PROBE_STATE_LOCK:
            gateway.PROBE_ACTIVE = 0
        with gateway.LOCK:
            gateway.STATE["lines"] = {}
            gateway.STATE["checkedAt"] = None
            gateway.REPORTS.clear()
            gateway.BEST_CACHE.clear()
            gateway.REPORT_STAMPS.clear()
        self.lines = gateway.line_checker.parse_config_lines(gateway.CONFIG_JS)
        self.line_id = self.lines[0]["id"]
        self.video_url = "https://video.invalid/watch?token=private"

    def request(self, method, path, body=None, headers=None):
        headers = dict(headers or {})
        if body is not None and not isinstance(body, (bytes, bytearray, str)):
            body = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers.setdefault("Content-Type", "application/json")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        conn = HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request(method, path, body=body, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            response_headers = {name.lower(): value for name, value in resp.getheaders()}
            if "application/json" in resp.getheader("Content-Type", ""):
                data = json.loads(raw.decode("utf-8")) if raw else None
            else:
                data = raw.decode("utf-8", errors="replace")
            return resp.status, data, response_headers
        finally:
            conn.close()

    def raw_request(self, method, path, headers=None, body=b"", host=_MISSING,
                    content_length=None, half_close=False):
        """手工拼 HTTP/1.1 请求(Host 头、Content-Length 完全可控),返回 (status, 头字典, 响应体)。"""
        host = "127.0.0.1:%d" % self.port if host is _MISSING else host
        body = body or b""
        lines = ["%s %s HTTP/1.1" % (method, path)]
        if host is not None:
            lines.append("Host: " + host)
        for name, value in (headers or {}).items():
            lines.append("%s: %s" % (name, value))
        if body or content_length is not None:
            lines.append("Content-Length: %d" % (len(body) if content_length is None else content_length))
        raw = ("\r\n".join(lines) + "\r\n\r\n").encode("utf-8") + body
        sock = socket.create_connection(("127.0.0.1", self.port), timeout=5)
        try:
            sock.sendall(raw)
            if half_close:
                sock.shutdown(socket.SHUT_WR)
            resp = http.client.HTTPResponse(sock)
            resp.begin()
            return resp.status, {k.lower(): v for k, v in resp.getheaders()}, resp.read()
        finally:
            sock.close()

    def report(self, line_id, ok=True, platform="web"):
        return self.request(
            "POST",
            "/api/report",
            {"lineId": line_id, "ok": ok, "platform": platform},
            CLIENT_HEADERS,
        )

    def test_null_origin_rejected_unless_explicitly_allowed(self):
        path = "/api/probe?" + urlencode({"url": self.video_url, "line": self.line_id})
        headers = {**CLIENT_HEADERS, "Origin": "null"}
        fake = {"id": self.line_id, "status": "up", "ms": 1, "note": ""}
        with mock.patch.object(gateway, "probe_parse", return_value=fake) as probe:
            status, _, _ = self.request("GET", path, headers=headers)
            self.assertEqual(status, 403)
            probe.assert_not_called()
        self.assertFalse(gateway.origin_allowed("null", frozenset()))
        self.assertFalse(gateway.origin_allowed("null", frozenset({"null"})))

        gateway.Handler.allow_null = True
        with mock.patch.object(gateway, "probe_parse", return_value=fake):
            status, _, headers = self.request("GET", path, headers=headers)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("access-control-allow-origin"), "null")
        self.assertTrue(gateway.origin_allowed("null", frozenset(), allow_null=True))

    def test_origin_hostname_matching_remains_exact(self):
        allowed = (
            "http://localhost:8787",
            "http://127.0.0.1:9999",
            "http://[::1]:8787",
            gateway.PAGES_ORIGIN,
        )
        denied = (
            "http://localhost.evil.invalid",
            "http://127.0.0.1.evil.invalid",
            "https://cloudy-one1.github.io.evil.invalid",
        )
        for origin in allowed:
            with self.subTest(origin=origin):
                self.assertTrue(gateway.origin_allowed(origin, frozenset()))
        for origin in denied:
            with self.subTest(origin=origin):
                self.assertFalse(gateway.origin_allowed(origin, frozenset()))

    def test_client_header_required_for_probe_best_and_report(self):
        probe_path = "/api/probe?" + urlencode({"url": self.video_url, "line": self.line_id})
        best_path = "/api/best?" + urlencode({"url": self.video_url, "fresh": "1"})
        cases = (
            ("GET", probe_path, None),
            ("GET", best_path, None),
            ("POST", "/api/report", {"lineId": self.line_id, "ok": True}),
        )
        for method, path, body in cases:
            for headers in ({}, {gateway.CLIENT_HEADER: "wrong"}):
                with self.subTest(method=method, path=path, headers=headers):
                    with mock.patch.object(gateway, "probe_parse") as probe:
                        status, data, _ = self.request(method, path, body, headers)
                        self.assertEqual(status, 403)
                        self.assertFalse(data["ok"])
                        probe.assert_not_called()

    def test_options_allows_client_header(self):
        status, _, headers = self.request(
            "OPTIONS",
            "/api/probe",
            headers={
                "Origin": "http://localhost",
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": gateway.CLIENT_HEADER,
            },
        )
        self.assertEqual(status, 204)
        self.assertIn(gateway.CLIENT_HEADER, headers.get("access-control-allow-headers", ""))

    def test_unknown_report_line_id_is_rejected(self):
        status, data, _ = self.report("unknown-line-" + "x" * 100)
        self.assertEqual(status, 400)
        self.assertFalse(data["ok"])
        with gateway.LOCK:
            self.assertEqual(gateway.REPORTS, {})

    def test_valid_report_accumulates_counts_and_timestamps(self):
        before = time.time()
        self.assertEqual(self.report(self.line_id, True)[0], 200)
        self.assertEqual(self.report(self.line_id, False)[0], 200)
        status, data, _ = self.request("GET", "/api/lines")
        self.assertEqual(status, 200)
        rec = data["reports"][self.line_id]
        self.assertEqual((rec["ok"], rec["fail"]), (1, 1))
        self.assertGreaterEqual(rec["lastAt"], before)
        self.assertGreaterEqual(rec["lastFailAt"], before)
        self.assertEqual(rec["platforms"]["web"], {"ok": 1, "fail": 1})

    def test_lines_prunes_expired_success_only_reports(self):
        old_id, fresh_id = self.lines[0]["id"], self.lines[1]["id"]
        self.assertEqual(self.report(old_id, True)[0], 200)
        self.assertEqual(self.report(fresh_id, True)[0], 200)
        with gateway.LOCK:
            gateway.REPORTS[old_id]["lastAt"] = time.time() - gateway.REPORT_TTL - 1
            gateway.REPORTS[old_id]["lastFailAt"] = time.time()
        status, data, _ = self.request("GET", "/api/lines")
        self.assertEqual(status, 200)
        self.assertNotIn(old_id, data["reports"])
        self.assertIn(fresh_id, data["reports"])
        with gateway.LOCK:
            self.assertNotIn(old_id, gateway.REPORTS)

    def test_oversized_body_is_rejected_and_connection_closed(self):
        status, data, headers = self.request(
            "POST",
            "/api/report",
            b"x" * (gateway.MAX_BODY_BYTES + 1),
            {**CLIENT_HEADERS, "Content-Type": "application/json"},
        )
        self.assertEqual(status, 413)
        self.assertFalse(data["ok"])
        self.assertEqual(headers.get("connection"), "close")

    def test_non_dict_json_body_is_rejected(self):
        for raw in (b"[]", b'"text"', b"123", b"null"):
            with self.subTest(body=raw):
                status, data, _ = self.request(
                    "POST",
                    "/api/report",
                    raw,
                    {**CLIENT_HEADERS, "Content-Type": "application/json"},
                )
                self.assertEqual(status, 400)
                self.assertFalse(data["ok"])
        with gateway.LOCK:
            self.assertEqual(gateway.REPORTS, {})

    def test_http_probe_distinguishes_local_errors_and_status(self):
        import requests
        line = self.lines[0]
        for failure, expected in [(ImportError(), "unknown"), (RuntimeError(), "unknown"),
                                  (requests.Timeout(), "down"), (requests.ConnectionError(), "down")]:
            with mock.patch.object(gateway.line_checker, "_requests_home", side_effect=failure):
                result = gateway.probe_parse(line, self.video_url, 1)
                self.assertEqual(result["status"], expected)
        for status, expected in [(200, "up"), (429, "blocked"), (404, "down")]:
            with mock.patch.object(gateway.line_checker, "_requests_home",
                                   return_value=(status, "", "", "")) as probe:
                result = gateway.probe_parse(line, self.video_url, 1)
                self.assertEqual(result["status"], expected)
                probe.assert_called_once_with(gateway.build_parse_url(line, self.video_url), 1)

    def test_gateway_keeps_endpoint_identity_and_removes_bad_votes(self):
        from types import SimpleNamespace
        line = self.lines[0]
        with mock.patch.object(gateway.line_checker, "parse_config_lines", return_value=[line]), \
             mock.patch.object(gateway.line_checker, "probe", return_value={"id": self.line_id, "status": "up"}):
            gateway.sweep(SimpleNamespace(timeout=1, no_browser=True))
        status, data, headers = self.request("GET", "/api/lines")
        self.assertEqual(status, 200)
        self.assertEqual(headers["cache-control"], "no-store")
        self.assertEqual(data["lines"][self.line_id]["prefix"], line["prefix"])
        self.assertEqual(self.report(self.line_id, "false")[0], 400)
        self.assertNotIn(self.line_id, gateway.REPORTS)

    def test_probe_rejects_changed_endpoint_before_any_network_request(self):
        path = "/api/probe?" + urlencode({"url": self.video_url, "line": self.line_id,
                                          "prefix": "https://outdated.invalid/?url="})
        with mock.patch.object(gateway, "probe_parse") as probe:
            self.assertEqual(self.request("GET", path, headers=CLIENT_HEADERS)[0], 409)
            probe.assert_not_called()

    def test_best_cache_respects_exclusion_list(self):
        path = "/api/best?" + urlencode({"url": self.video_url})
        with mock.patch.object(gateway.Handler, "_best", return_value={"candidates": []}) as best:
            for suffix in ["", "&exclude=a,b", "&exclude=b,a", ""]:
                self.assertEqual(self.request("GET", path + suffix, headers=CLIENT_HEADERS)[0], 200)
            self.assertEqual(best.call_count, 2)

    def test_single_probe_works_without_network(self):
        fake = {
            "id": self.line_id,
            "name": "fake",
            "prefix": "https://parse.invalid/?url=",
            "parseUrl": "https://parse.invalid/",
            "status": "up",
            "ms": 1,
            "note": "",
        }
        path = "/api/probe?" + urlencode({"url": self.video_url, "line": self.line_id})
        with mock.patch.object(gateway, "probe_parse", return_value=fake) as probe:
            status, data, _ = self.request("GET", path, headers=CLIENT_HEADERS)
        self.assertEqual(status, 200)
        self.assertEqual(data["line"], fake)
        self.assertFalse(data["busy"])
        self.assertFalse(data["limited"])
        self.assertEqual(data["concurrency"]["limit"], gateway.PROBE_CONCURRENCY)
        probe.assert_called_once()
        self.assertEqual(probe.call_args.args[1], self.video_url)

    def test_probe_and_best_return_busy_state_at_capacity(self):
        probe_path = "/api/probe?" + urlencode({"url": self.video_url, "line": self.line_id})
        best_path = "/api/best?" + urlencode({"url": self.video_url, "fresh": "1"})
        for _ in range(gateway.PROBE_CONCURRENCY):
            self.assertTrue(gateway._try_begin_probe_request())
        try:
            with mock.patch.object(gateway, "probe_parse") as probe:
                for path in (probe_path, best_path):
                    with self.subTest(path=path):
                        status, data, headers = self.request("GET", path, headers=CLIENT_HEADERS)
                        self.assertEqual(status, 429)
                        self.assertTrue(data["busy"])
                        self.assertTrue(data["limited"])
                        self.assertEqual(headers.get("retry-after"), "1")
                probe.assert_not_called()
        finally:
            for _ in range(gateway.PROBE_CONCURRENCY):
                gateway._end_probe_request()

        for _ in range(gateway.PROBE_CONCURRENCY):
            self.assertTrue(gateway._acquire_probe(blocking=False))
        try:
            with mock.patch.object(gateway, "probe_parse") as probe:
                status, data, _ = self.request("GET", probe_path, headers=CLIENT_HEADERS)
                self.assertEqual(status, 429)
                self.assertTrue(data["busy"])
                self.assertEqual(data["concurrency"]["active"], gateway.PROBE_CONCURRENCY)
                probe.assert_not_called()
        finally:
            for _ in range(gateway.PROBE_CONCURRENCY):
                gateway._release_probe()

    def test_best_shape_is_preserved_with_fake_probes(self):
        def fake_probe(line, video_url, timeout):
            return {
                "id": line["id"],
                "name": line["name"],
                "prefix": line["prefix"],
                "parseUrl": line["prefix"] + video_url,
                "status": "up",
                "ms": 1,
                "note": "",
            }

        path = "/api/best?" + urlencode({"url": self.video_url, "fresh": "1"})
        with mock.patch.object(gateway, "probe_parse", side_effect=fake_probe) as probe:
            status, data, _ = self.request("GET", path, headers=CLIENT_HEADERS)
        self.assertEqual(status, 200)
        self.assertEqual(data["url"], self.video_url)
        self.assertEqual(len(data["candidates"]), len(self.lines))
        self.assertEqual(data["best"]["status"], "up")
        self.assertFalse(data["busy"])
        self.assertEqual(probe.call_count, len(self.lines))

    def test_access_log_omits_query_string(self):
        output = io.StringIO()
        with redirect_stdout(output):
            status, _, _ = self.request("GET", "/api/lines?" + urlencode({"video": self.video_url}))
        self.assertEqual(status, 200)
        logged = output.getvalue()
        self.assertIn("/api/lines", logged)
        self.assertNotIn("video=", logged)
        self.assertNotIn("private", logged)

    def test_dashboard_uses_client_header_and_safe_dom_rendering(self):
        status, html, _ = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn(gateway.CLIENT_HEADER, html)
        self.assertIn(gateway.CLIENT_HEADER_VALUE, html)
        self.assertIn("textContent", html)
        self.assertNotIn("innerHTML", html)

    # -- DNS 重绑定防护:Host 头 --
    def test_foreign_or_missing_host_is_rejected_on_every_route(self):
        port = self.port
        probe_path = "/api/probe?" + urlencode({"url": self.video_url, "line": self.line_id})
        body = json.dumps({"lineId": self.line_id, "ok": True}).encode("utf-8")
        routes = (
            ("GET", "/", None, {}),
            ("GET", "/api/lines", None, {}),
            ("GET", probe_path, None, CLIENT_HEADERS),
            ("GET", "/api/best?url=" + self.video_url, None, CLIENT_HEADERS),
            ("GET", "/nope", None, {}),
            ("POST", "/api/report", body, CLIENT_HEADERS),
            ("POST", "/nope", body, CLIENT_HEADERS),
            ("OPTIONS", "/api/probe", None, {"Origin": "http://localhost"}),
        )
        bad_hosts = [
            "evil.invalid:8787",                       # 重绑定域名
            "127.0.0.1:%d" % (port + 1),               # 端口不对
            "localhost", "[::1]", "127.0.0.1",          # 缺端口
            "localhost.:%d" % port,                    # 尾点
            "127.0.0.1.evil.invalid:%d" % port,        # 前缀伪造
            "",                                        # 空 Host
            None,                                      # 完全没有 Host 头
        ]
        for method, path, req_body, headers in routes:
            for host in bad_hosts:
                with self.subTest(method=method, path=path.split("?")[0], host=host):
                    status, resp_headers, raw = self.raw_request(method, path, headers, req_body, host=host)
                    self.assertEqual(status, 403)
                    self.assertFalse(json.loads(raw.decode("utf-8"))["ok"])
                    self.assertNotIn("access-control-allow-origin", resp_headers)
                    self.assertEqual(resp_headers.get("connection"), "close")
        with gateway.LOCK:
            self.assertEqual(gateway.REPORTS, {})     # 带伪造 Host 的回报没有入账

    def test_exact_local_hosts_are_accepted_case_insensitively(self):
        port = self.port
        for host in ("127.0.0.1:%d" % port, "localhost:%d" % port, "LOCALHOST:%d" % port,
                     "[::1]:%d" % port):
            with self.subTest(host=host):
                status, _, raw = self.raw_request("GET", "/api/lines", host=host)
                self.assertEqual(status, 200)
                self.assertIn('"lines"', raw.decode("utf-8"))
        status, _, raw = self.raw_request("GET", "/", host="localhost:%d" % port)
        self.assertEqual(status, 200)
        self.assertIn("<!doctype html>", raw.decode("utf-8").lower())

    def test_host_rejection_logs_exactly_one_line(self):
        output = io.StringIO()
        with redirect_stdout(output):
            self.raw_request("GET", "/api/lines", host="evil.invalid:8787")
        logged = output.getvalue().strip().splitlines()
        self.assertEqual(len(logged), 1)
        self.assertIn("GET /api/lines 403", logged[0])
        self.assertIn("Host 拒绝", logged[0])

    def test_log_note_is_not_repeated_on_keepalive_connection(self):
        """503 响应不关连接:同一条连接上的下一条请求不能串上上一条的“config.js 解析失败”备注。"""
        probe_path = "/api/probe?" + urlencode({"url": self.video_url, "line": self.line_id})
        conn = HTTPConnection("127.0.0.1", self.port, timeout=5)
        output = io.StringIO()
        try:
            with redirect_stdout(output), mock.patch.object(
                    gateway.line_checker, "parse_config_lines", side_effect=ValueError("bad")):
                conn.request("GET", probe_path, headers=CLIENT_HEADERS)
                resp = conn.getresponse()
                self.assertEqual(resp.status, 503)
                resp.read()                                     # 读完响应体才能复用连接
                conn.request("GET", "/api/lines")
                self.assertEqual(conn.getresponse().status, 200)
        finally:
            conn.close()
        logged = output.getvalue().strip().splitlines()
        self.assertEqual(len(logged), 2)
        self.assertIn("config.js 解析失败", logged[0])
        self.assertNotIn("config.js", logged[1])

    # -- /api/report:先鉴权、平台键封顶、滚动限流 --
    def test_report_is_authenticated_before_reading_the_body(self):
        body = json.dumps({"lineId": self.line_id, "ok": True}).encode("utf-8")
        for headers in ({}, {gateway.CLIENT_HEADER: "wrong"}, {**CLIENT_HEADERS, "Origin": "null"}):
            with self.subTest(headers=headers):
                with mock.patch.object(gateway.Handler, "_read_body",
                                       side_effect=AssertionError("未授权请求不能读请求体")) as read:
                    status, data, resp_headers = self.request("POST", "/api/report", body, headers)
                self.assertEqual(status, 403)
                self.assertFalse(data["ok"])
                self.assertEqual(resp_headers.get("connection"), "close")
                read.assert_not_called()
        with gateway.LOCK:
            self.assertEqual(gateway.REPORTS, {})

    def test_report_platform_keys_are_capped_per_line(self):
        cap = gateway.MAX_REPORT_PLATFORMS
        self.assertEqual(cap, 24)
        for i in range(cap + 6):
            self.assertEqual(self.report(self.line_id, True, "p%02d" % i)[0], 200)
        rec = gateway.REPORTS[self.line_id]
        self.assertEqual(len(rec["platforms"]), cap)        # 多出的键被忽略
        self.assertEqual(rec["ok"], cap + 6)                # 全局计数不受影响
        self.assertEqual(self.report(self.line_id, False, "p05")[0], 200)   # 已存在的键继续累计
        self.assertEqual(rec["platforms"]["p05"], {"ok": 1, "fail": 1})
        self.assertEqual(self.report(self.line_id, True, "p29")[0], 200)    # 多出的键仍被忽略
        self.assertNotIn("p29", rec["platforms"])
        self.assertEqual(rec["ok"] + rec["fail"], cap + 8)
        other = self.lines[1]["id"]                          # 平台名仍按 24 字符截断
        self.assertEqual(self.report(other, True, "x" * 40)[0], 200)
        self.assertEqual(list(gateway.REPORTS[other]["platforms"]), ["x" * 24])

    def test_report_rate_limit_counts_only_accepted_reports(self):
        self.assertEqual((gateway.REPORT_RATE_LIMIT, gateway.REPORT_RATE_WINDOW), (120, 60))
        with mock.patch.object(gateway, "REPORT_RATE_LIMIT", 3):
            for _ in range(5):   # 校验失败的回报不占额度
                self.assertEqual(self.report("unknown-line", True)[0], 400)
            for _ in range(3):
                self.assertEqual(self.report(self.line_id, True)[0], 200)
            status, data, headers = self.report(self.line_id, True)
            self.assertEqual(status, 429)
            self.assertFalse(data["ok"])
            self.assertTrue(1 <= int(headers["retry-after"]) <= gateway.REPORT_RATE_WINDOW)
            with gateway.LOCK:
                self.assertEqual(gateway.REPORTS[self.line_id]["ok"], 3)
            with gateway.LOCK:   # 窗口滚过去后恢复放行
                for i in range(len(gateway.REPORT_STAMPS)):
                    gateway.REPORT_STAMPS[i] -= gateway.REPORT_RATE_WINDOW + 1
            self.assertEqual(self.report(self.line_id, True)[0], 200)

    # -- config.js 坏掉时不掐连接 --
    def test_bad_config_returns_5xx_json_and_keeps_previous_lines(self):
        probe_path = "/api/probe?" + urlencode({"url": self.video_url, "line": self.line_id})
        best_path = "/api/best?" + urlencode({"url": self.video_url, "fresh": "1"})
        with gateway.LOCK:
            gateway.STATE["lines"] = {self.line_id: {"status": "up", "ms": 1, "prefix": "https://a.invalid/"}}
            gateway.STATE["checkedAt"] = "earlier"
        with mock.patch.object(gateway.line_checker, "parse_config_lines",
                               side_effect=ValueError("未能从 config.js 解析出任何线路")):
            status, data, _ = self.request("GET", "/api/lines")     # 上一轮线路列表原样保留
            self.assertEqual(status, 200)
            self.assertEqual(data["lines"][self.line_id]["status"], "up")
            self.assertEqual(data["checkedAt"], "earlier")
            for method, path, body in (("GET", probe_path, None), ("GET", best_path, None),
                                       ("POST", "/api/report", {"lineId": self.line_id, "ok": True})):
                with self.subTest(path=path.split("?")[0]), mock.patch.object(gateway, "probe_parse") as probe:
                    status, data, headers = self.request(method, path, body, CLIENT_HEADERS)
                    self.assertEqual(status, 503)
                    self.assertFalse(data["ok"])
                    self.assertIn("retry-after", headers)
                    probe.assert_not_called()
            # 体检线程里的 config 解析失败抛的是普通异常,sweep_loop 的 except Exception 兜得住
            class StopLoop(BaseException):
                pass
            output = io.StringIO()
            with mock.patch.object(gateway.time, "sleep", side_effect=StopLoop), redirect_stdout(output):
                with self.assertRaises(StopLoop):
                    gateway.sweep_loop(SimpleNamespace(timeout=1, no_browser=True, interval=300))
            self.assertIn("体检线程异常:ConfigUnavailable", output.getvalue())
            with gateway.LOCK:
                self.assertEqual(gateway.STATE["lines"][self.line_id]["status"], "up")
            with self.assertRaises(gateway.ConfigUnavailable) as raised:
                gateway.sweep(SimpleNamespace(timeout=1, no_browser=True))
            self.assertIsInstance(raised.exception, Exception)
        self.assertEqual(gateway.config_lines()[0]["id"], self.line_id)   # 配置恢复即恢复正常

    # -- socket 超时与请求体读取时限 --
    def test_idle_keepalive_connection_is_closed_by_handler_timeout(self):
        self.assertEqual(gateway.Handler.timeout, 30)
        with mock.patch.object(gateway.Handler, "timeout", 0.3), redirect_stdout(io.StringIO()) as output:
            sock = socket.create_connection(("127.0.0.1", self.port), timeout=5)
            try:
                started = time.monotonic()
                self.assertEqual(sock.recv(1024), b"")      # 服务端到点主动关闭空闲连接
                self.assertLess(time.monotonic() - started, 5)
            finally:
                sock.close()
        self.assertIn("关闭连接", output.getvalue())

    def test_truncated_body_is_rejected_not_parsed(self):
        body = json.dumps({"lineId": self.line_id, "ok": True}).encode("utf-8")
        status, headers, _ = self.raw_request("POST", "/api/report", CLIENT_HEADERS, body[:20],
                                              content_length=len(body), half_close=True)
        self.assertEqual(status, 400)
        self.assertEqual(headers.get("connection"), "close")
        with gateway.LOCK:
            self.assertEqual(gateway.REPORTS, {})

    def test_oversized_body_drain_does_not_wait_for_a_stalled_sender(self):
        """声明超限却停发:排空有总时限,413 照常送达而不是被线程卡死。"""
        with mock.patch.object(gateway, "BODY_DRAIN_SECONDS", 0.3):
            started = time.monotonic()
            status, headers, raw = self.raw_request(
                "POST", "/api/report", CLIENT_HEADERS, b"x" * 100,
                content_length=gateway.MAX_BODY_BYTES + 10)
            self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(status, 413)
        self.assertEqual(headers.get("connection"), "close")
        self.assertFalse(json.loads(raw.decode("utf-8"))["ok"])

    def test_slow_valid_body_hits_the_read_deadline(self):
        body = json.dumps({"lineId": self.line_id, "ok": True}).encode("utf-8")
        with mock.patch.object(gateway, "BODY_READ_SECONDS", 0.3):
            started = time.monotonic()
            status, headers, _ = self.raw_request("POST", "/api/report", CLIENT_HEADERS, body[:10],
                                                  content_length=len(body))
            self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(status, 400)
        self.assertEqual(headers.get("connection"), "close")

    def test_help_documents_allow_null_risk(self):
        proc = subprocess.run(
            [sys.executable, str(Path(gateway.__file__)), "--help"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            encoding="utf-8",
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("--allow-null", proc.stdout)
        self.assertIn("CSRF", proc.stdout)


if __name__ == "__main__":
    unittest.main()
