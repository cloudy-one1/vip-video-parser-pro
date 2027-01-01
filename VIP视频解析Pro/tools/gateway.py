# -*- coding: utf-8 -*-
"""本地线路网关 —— VIP 视频解析 Pro 的可选增强层

一个只跑在本机的轻量 HTTP 服务,把线路体检从「每天一次的 CI 快照」
升级成「分钟级的常驻管家」:

  - 后台定期体检 js/config.js 里的默认线路(复用 line_checker 的探测与归类)
  - GET  /api/lines   最新体检快照(前端启动后自动拉取,合并进线路状态)
  - GET  /api/probe   播放前按需探测【当前一条】线路(隐私设计:视频地址只发给
                      即将播放它的那个站点,不广播给全部线路)
  - GET  /api/best    全线路并发探测(仅限网关仪表盘手动测试框使用;前端不再调用)
  - POST /api/report  前端回报播放成功/失败,网关汇总成短期失败记忆
  - GET  /            仪表盘:线路状态表 + 预检测试框

用法(项目根目录下):
  python tools/gateway.py                  # 默认 127.0.0.1:8787,每 5 分钟体检
  python tools/gateway.py --port 8790      # 换端口(记得同步改 js/config.js 的 GATEWAY.base)
  python tools/gateway.py --no-browser     # 体检只走 HTTP 层,不启用无头浏览器复核
  python tools/gateway.py --interval 60    # 体检间隔(秒)
  python tools/gateway.py --allow https://example.com   # 额外放行的 Origin
  python tools/gateway.py --allow-null    # 仅信任的 file:// 页面需要显式开启

说明:
  - 网关体检的是 config.js 里的默认线路;页面里后来添加的自定义线路只存在
    于浏览器 localStorage,前端自己的快速体检仍然覆盖它们。
  - 安全边界:默认只监听 127.0.0.1;所有请求(不分方法/路径)先校验 Host 必须精确等于
    127.0.0.1/localhost/[::1]:<实际端口>(防 DNS 重绑定);/api/* 校验 Origin 白名单
    (localhost、本站 Pages),Origin: null 默认拒绝。--allow-null 仅用于可信
    file:// 页面;null 无法验证真实来源,沙箱或跨站页面也可能使用,开启有 CSRF 风险。
"""

import argparse
import copy
import json
import sys
import threading
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlparse

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
import line_checker  # noqa: E402  (同目录,复用探测/归类)

CONFIG_JS = ROOT / "js" / "config.js"

GATEWAY_VERSION = "gateway/1.1"
PAGES_ORIGIN = "https://cloudy-one1.github.io"
CLIENT_HEADER = "X-VVPRO-Client"
CLIENT_HEADER_VALUE = "vvpro-web"
MAX_BODY_BYTES = 65536
MAX_BODY_DRAIN_BYTES = 1024 * 1024  # 超限时最多读掉这么多字节，避免关闭时把 413 响应一起 reset
BODY_READ_SECONDS = 10     # 读完一个合法请求体的总时限(秒):慢速对端不能把线程钉死
BODY_DRAIN_SECONDS = 5     # 排空超限/未授权请求体的总时限(秒),同上
PROBE_CONCURRENCY = 4       # 同时处理的预检请求数与实际出站探测数上限
BEST_CACHE_TTL = 90          # /api/best 结果缓存(秒):同一条视频短时间内不重复探测
REPORT_TTL = 30 * 60         # 前端回报的失败记忆有效期(秒),与前端 failMemo 同口径
MAX_REPORT_PLATFORMS = 24    # 每条线路最多记录的平台维度键数(超出只计全局,不新开平台)
REPORT_RATE_LIMIT = 120      # 滚动 REPORT_RATE_WINDOW 秒内最多接受的 /api/report 笔数
REPORT_RATE_WINDOW = 60

# ---------- 共享状态(被体检线程与 HTTP 线程读写,一律走 LOCK) ----------
LOCK = threading.Lock()
STATE = {"lines": {}, "checkedAt": None}     # lines: id -> {status, ms, note, via, code, title}
BEST_CACHE = {}                              # (视频地址, 排除列表) -> {"ts":..., "result": {...}}
REPORTS = {}                                 # lineId -> {ok,fail,lastAt,lastFailAt,platforms}
REPORT_STAMPS = deque()                      # 滚动窗口内已接受的回报时间戳(限流用)

# 预检入口与真实出站探测分别限流:/api/best 内部并发不会放大全局出站并发。
PROBE_REQUEST_SLOTS = threading.BoundedSemaphore(PROBE_CONCURRENCY)
PROBE_SLOTS = threading.BoundedSemaphore(PROBE_CONCURRENCY)
PROBE_STATE_LOCK = threading.Lock()
PROBE_ACTIVE = 0


def log(msg):
    print("[%s] %s" % (datetime.now().strftime("%H:%M:%S"), msg), flush=True)


def _prune_reports_locked(now):
    """调用方必须持有 LOCK;lastAt 决定所有回报(含成功记录)的生命周期。"""
    expired = [line_id for line_id, rec in REPORTS.items()
               if now - (rec.get("lastAt") or 0) > REPORT_TTL]
    for line_id in expired:
        REPORTS.pop(line_id, None)


def _admit_report_locked(now):
    """调用方必须持有 LOCK;/api/report 滚动窗口限流。放行则记一笔并返回 None,
    超限返回建议的重试等待秒数。只有校验通过、真正被接受的回报才占额度。"""
    while REPORT_STAMPS and now - REPORT_STAMPS[0] >= REPORT_RATE_WINDOW:
        REPORT_STAMPS.popleft()
    if len(REPORT_STAMPS) >= REPORT_RATE_LIMIT:
        return max(1, int(round(REPORT_RATE_WINDOW - (now - REPORT_STAMPS[0]))))
    REPORT_STAMPS.append(now)
    return None


def _try_begin_probe_request():
    return PROBE_REQUEST_SLOTS.acquire(blocking=False)


def _end_probe_request():
    PROBE_REQUEST_SLOTS.release()


def _acquire_probe(blocking):
    global PROBE_ACTIVE
    if not PROBE_SLOTS.acquire(blocking=blocking):
        return False
    with PROBE_STATE_LOCK:
        PROBE_ACTIVE += 1
    return True


def _release_probe():
    global PROBE_ACTIVE
    with PROBE_STATE_LOCK:
        PROBE_ACTIVE -= 1
    PROBE_SLOTS.release()


def _probe_meta(busy=False):
    with PROBE_STATE_LOCK:
        active = PROBE_ACTIVE
    return {"busy": busy, "limited": busy,
            "concurrency": {"limit": PROBE_CONCURRENCY, "active": active}}


# ---------- 配置 ----------
class ConfigUnavailable(Exception):
    """config.js 解析不出线路(格式坏了/文件缺失)。是普通异常:体检线程与请求线程都能兜住,
    不会像 SystemExit 那样让线程无声死掉、把连接直接掐断。"""


def config_lines():
    """当前默认线路列表;解析失败一律转成 ConfigUnavailable(原因带在消息里)。"""
    try:
        return line_checker.parse_config_lines(CONFIG_JS)
    except Exception as exc:
        raise ConfigUnavailable("%s: %s" % (type(exc).__name__, exc)) from exc


# ---------- 探测 ----------
def build_parse_url(line, video_url):
    """与前端 buildParseUrl 同逻辑:支持 {url} 占位符,否则拼接在末尾。"""
    prefix = line["prefix"]
    if "{url}" in prefix:
        return prefix.replace("{url}", quote(video_url, safe=""))
    return prefix + quote(video_url, safe="")


def classify_play(code, title, text):
    """播放页探测结果的归类(比 classify 宽:解析页合法跳转到播放器域是常态,
    不做停放/跳转劫持判定,只认连接失败/CF 拦截/HTTP 状态)。"""
    low = ((title or "") + " " + (text or "")[:4000]).lower()
    if code == 0:
        return "down", "连接失败(超时/DNS/拒连)"
    if any(m in low for m in line_checker.CF_MARKERS):
        return "blocked", "疑似人机验证页(Cloudflare)"
    if 200 <= code < 400:
        return "up", ""
    if code in (401, 403, 429, 503):
        return "blocked", "HTTP %d(可能被拦截或限流)" % code
    return "down", "HTTP %s" % (code or "?")


def probe_parse(line, video_url, timeout):
    """带真实视频地址探测解析页(HTTP-only),返回轻量记录。"""
    target = build_parse_url(line, video_url)
    rec = {"id": line["id"], "name": line["name"], "prefix": line["prefix"],
           "parseUrl": target, "status": "down", "ms": None, "note": ""}
    t0 = time.perf_counter()
    try:
        # Reuse the lightweight HTTP client. Missing dependencies and internal errors
        # are not evidence against the selected provider.
        import requests
        try:
            code, title, text, _ = line_checker._requests_home(target, timeout)
            rec["status"], rec["note"] = classify_play(code, title, text)
        except (requests.Timeout, requests.ConnectionError):
            rec["status"], rec["note"] = classify_play(0, "", "")
    except Exception:
        rec["status"], rec["note"] = "unknown", "本机预检不可用"
    rec["ms"] = round((time.perf_counter() - t0) * 1000)
    return rec


def sweep(args):
    """一轮后台体检:HTTP 并发探测全部线路;非 up 的再用无头浏览器复核。
    config.js 坏掉时抛 ConfigUnavailable:STATE 保留上一轮结果,由 sweep_loop 记日志后继续。"""
    lines = config_lines()
    results = {}
    with ThreadPoolExecutor(max_workers=8) as ex:
        futs = {ex.submit(line_checker.probe, l, args.timeout, False, False): l for l in lines}
        for f in as_completed(futs):
            r = f.result()
            results[r["id"]] = r
    rechecked = 0
    if not args.no_browser:
        for l in lines:
            r = results[l["id"]]
            if r["status"] != "up":
                rb = line_checker.probe(l, args.timeout, False, True)  # HTTP 重测 + 浏览器复核
                if rb["via"] == "browser":
                    results[l["id"]] = rb
                    rechecked += 1
    prefixes = {line["id"]: line["prefix"] for line in lines}
    slim = {}
    for k, r in results.items():
        slim[k] = {kk: r[kk] for kk in ("status", "ms", "note", "via", "code") if r.get(kk) is not None}
        slim[k]["prefix"] = prefixes[k]
    checked_at = datetime.now().astimezone().isoformat(timespec="seconds")
    with LOCK:
        STATE["lines"] = slim
        STATE["checkedAt"] = checked_at
    alive = sum(1 for r in results.values() if r["status"] == "up")
    log("体检完成:%d/%d up,浏览器复核 %d 条,耗时 %.1fs"
        % (alive, len(results), rechecked, time.perf_counter() - _T0[0]))


_T0 = [time.perf_counter()]


def sweep_loop(args):
    while True:
        try:
            _T0[0] = time.perf_counter()
            sweep(args)
        except Exception as exc:
            log("体检线程异常:%s: %s" % (type(exc).__name__, exc))
        time.sleep(max(30, args.interval))


# ---------- HTTP ----------
def origin_allowed(origin, extra, allow_null=False):
    if not origin:
        return True                      # 同源请求/curl 无 Origin
    low = origin.strip().lower()
    if low == "null":
        return bool(allow_null)          # file:// 的 null 默认不可信
    # 按 hostname 判断本机来源;不用 startswith 前缀匹配,防 http://localhost.evil.com 这类绕过
    try:
        p = urlparse(low)
        host = (p.hostname or "").lower()
    except ValueError:
        return False
    if p.scheme in ("http", "https") and host in ("localhost", "127.0.0.1", "::1"):
        return True
    if low.rstrip("/") == PAGES_ORIGIN:
        return True
    return low.rstrip("/") in extra


class RequestBodyTooLarge(Exception):
    pass


class InvalidBodyLength(Exception):
    pass


class IncompleteBody(Exception):
    """请求体没在时限内收齐(对端太慢或提前关闭):连接已不可信,调用方回 4xx 并关闭。"""


class Handler(BaseHTTPRequestHandler):
    server_version = GATEWAY_VERSION
    protocol_version = "HTTP/1.1"
    timeout = 30                          # 空闲 keep-alive 连接/单个 socket 读写超时(秒):线程不会被永久占住
    allow_extra = frozenset()            # main() 里注入
    allow_null = False                   # main() 里注入

    # -- 基础工具 --
    def _safe_request_path(self):
        try:
            return urlparse(getattr(self, "path", "") or "").path or "/"
        except Exception:
            return "/"

    def _take_log_note(self):
        """取走一次性日志备注(用后即清,避免随 keep-alive 连接串到下一条请求的日志上)。"""
        note = getattr(self, "_log_note", "")
        self._log_note = ""
        return note

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except ConnectionError:
            # 对端中途 RST/断开(浏览器关页、刷新):这条连接已废,安静关掉,不打无意义的堆栈
            self.close_connection = True

    def log_request(self, code="-", size="-"):
        self._logged_status = code
        note = self._take_log_note()
        log("%s %s %s%s" % (getattr(self, "command", "-"),
                            self._safe_request_path(), code, " " + note if note else ""))

    def log_message(self, fmt, *args):
        # 不格式化 BaseHTTPRequestHandler 的原始 requestline/错误文本,避免 query 里的视频 URL 落日志。
        if fmt.startswith("Request timed out"):   # socket 超时(多为空闲 keep-alive):旧 command/path 已无意义
            log("- - - %s" % (self._take_log_note() or "请求超时,关闭连接"))
            return
        note = self._take_log_note()
        log("%s %s %s%s" % (getattr(self, "command", "-"),
                            self._safe_request_path(), getattr(self, "_logged_status", "-"),
                            " " + note if note else ""))

    def _cors(self):
        origin = self.headers.get("Origin")
        if origin_allowed(origin, self.allow_extra, self.allow_null):
            self.send_header("Access-Control-Allow-Origin", origin or "*")
            self.send_header("Vary", "Origin")

    def _send_json(self, obj, status=200, headers=None, cors=True):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        if cors:
            self._cors()
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def _send_probe_json(self, obj, status=200, headers=None):
        payload = dict(obj)
        payload.update(_probe_meta(busy=status == 429))
        self._send_json(payload, status, headers)

    def _reject_bad_host(self):
        """DNS 重绑定防护:每个方法、每条路径都先校验 Host。重绑定页面把恶意域名解析到
        127.0.0.1 后,它发出的请求没有 Origin 也算"同源",只有 Host 会暴露真实域名——
        因此 Host 必须精确等于 127.0.0.1/localhost/[::1]:<实际监听端口>
        (大小写不敏感,不接受尾点),缺失即拒。拒绝时不带 Access-Control-Allow-Origin。"""
        host = " ".join((self.headers.get("Host") or "").split()).lower()
        port = self.server.server_address[1]
        if host in ("127.0.0.1:%d" % port, "localhost:%d" % port, "[::1]:%d" % port):
            return False
        self._log_note = "Host 拒绝(%s)" % (host[:80] or "缺失")
        self._drain_declared_body()
        self._send_json({"ok": False, "error": "Host 不匹配本机网关地址"}, 403,
                        {"Connection": "close"}, cors=False)
        return True

    def _deny(self, payload, probe=False, before_body=False):
        """403 拒答。before_body=True 表示还没读请求体(先鉴权再读体):先把已声明的
        请求体做有界排空再关连接——残余字节既不会被当成下一个请求,响应也不会被 reset 吞掉。"""
        if before_body:
            self._drain_declared_body()
        send = self._send_probe_json if probe else self._send_json
        send(payload, 403, {"Connection": "close"} if before_body else None)

    def _reject_origin(self, probe=False, before_body=False):
        origin = self.headers.get("Origin")
        if not origin_allowed(origin, self.allow_extra, self.allow_null):
            self._deny({"ok": False, "error": "Origin 不在白名单"}, probe, before_body)
            return True
        return False

    def _require_client(self, probe=False, before_body=False):
        if self.headers.get(CLIENT_HEADER) != CLIENT_HEADER_VALUE:
            self._deny({"ok": False, "error": "缺少或无效的 %s 请求头" % CLIENT_HEADER},
                       probe, before_body)
            return True
        return False

    def _config_lines(self, probe=False):
        """当前线路列表;config.js 解析失败时回 503 JSON 并返回 None(不掐断连接)。"""
        try:
            return config_lines()
        except ConfigUnavailable as exc:
            self._log_note = "config.js 解析失败(%s)" % exc
            send = self._send_probe_json if probe else self._send_json
            send({"ok": False, "error": "线路配置暂不可用,请稍后重试"}, 503, {"Retry-After": "30"})
            return None

    def do_OPTIONS(self):
        if self._reject_bad_host():
            return
        self.send_response(204)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, " + CLIENT_HEADER)
        self.send_header("Access-Control-Max-Age", "86400")
        self._cors()
        self.end_headers()

    def _read_bounded(self, n, seconds):
        """最多读 n 字节请求体,总时限 seconds 秒。用 read1 逐段读、每段前检查总时限:
        对端每隔几十秒才滴一字节也拖不住线程(单次 socket 读超时随之收紧,读完恢复)。"""
        deadline = time.monotonic() + seconds
        try:
            self.connection.settimeout(min(self.timeout, seconds))
        except OSError:
            pass
        buf = bytearray()
        try:
            while len(buf) < n:
                if time.monotonic() >= deadline:
                    break
                try:
                    chunk = self.rfile.read1(min(n - len(buf), 16384))
                except OSError:      # 含 socket.timeout:对端停发/断开
                    break
                if not chunk:
                    break
                buf += chunk
        finally:
            try:
                self.connection.settimeout(self.timeout)
            except OSError:
                pass
        return bytes(buf)

    def _drain_declared_body(self):
        """不消费请求体却要拒答并关闭连接时调用:把 Content-Length 声明的请求体做有界排空
        (最多 MAX_BODY_DRAIN_BYTES 字节、BODY_DRAIN_SECONDS 秒),再关连接。"""
        self.close_connection = True
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return
        if 0 < n <= MAX_BODY_DRAIN_BYTES:
            self._read_bounded(n, BODY_DRAIN_SECONDS)

    def _read_body(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            self.close_connection = True
            raise InvalidBodyLength()
        if n < 0:
            self.close_connection = True
            raise InvalidBodyLength()
        if n > MAX_BODY_BYTES:
            # 小幅度超限时先读掉请求体，避免客户端仍在写入导致 TCP reset 把 413 响应一起吞掉；
            # 特别大的请求直接关闭，限制内存与阻塞时间。
            if n <= MAX_BODY_DRAIN_BYTES:
                self._read_bounded(n, BODY_DRAIN_SECONDS)
            self.close_connection = True
            raise RequestBodyTooLarge()
        raw = self._read_bounded(n, BODY_READ_SECONDS) if n else b""
        if len(raw) != n:
            self.close_connection = True
            raise IncompleteBody()
        try:
            return json.loads(raw.decode("utf-8")) if raw else {}
        except Exception:
            return None

    # -- 路由 --
    def do_GET(self):
        if self._reject_bad_host():
            return
        u = urlparse(self.path)
        q = parse_qs(u.query)
        if u.path == "/":
            self._send_dashboard()
        elif u.path == "/api/lines":
            if self._reject_origin():
                return
            now = time.time()
            with LOCK:
                _prune_reports_locked(now)
                payload = {"gateway": GATEWAY_VERSION, "checkedAt": STATE["checkedAt"],
                           "lines": dict(STATE["lines"]), "reports": copy.deepcopy(REPORTS)}
            self._send_json(payload)
        elif u.path == "/api/probe":
            if self._reject_origin(probe=True):
                return
            if self._require_client(probe=True):
                return
            video_url = (q.get("url") or [""])[0].strip()
            line_id = (q.get("line") or [""])[0].strip()
            if not video_url.startswith(("http://", "https://")):
                self._send_probe_json({"ok": False, "error": "缺少合法的 url 参数"}, 400)
                return
            lines = self._config_lines(probe=True)
            if lines is None:
                return
            line_def = next((l for l in lines if l["id"] == line_id), None)
            if not line_def:
                self._send_probe_json({"ok": False, "error": "未知线路 id"}, 400)
                return
            if "prefix" in q and q["prefix"] != [line_def["prefix"]]:
                self._send_probe_json({"ok": False, "error": "线路地址已变化，请刷新体检"}, 409)
                return
            if not _try_begin_probe_request():
                self._send_probe_json({"ok": False, "error": "预检繁忙,请稍后重试"},
                                      429, {"Retry-After": "1"})
                return
            if not _acquire_probe(blocking=False):
                _end_probe_request()
                self._send_probe_json({"ok": False, "error": "预检繁忙,请稍后重试"},
                                      429, {"Retry-After": "1"})
                return
            try:
                # 隐私边界:单线探测——视频地址只出现在用户自己选中的那条线路的请求里
                rec = probe_parse(line_def, video_url, self.probe_timeout)
            finally:
                _release_probe()
                _end_probe_request()
            self._send_probe_json({"gateway": GATEWAY_VERSION, "line": rec})
        elif u.path == "/api/best":
            if self._reject_origin(probe=True):
                return
            if self._require_client(probe=True):
                return
            video_url = (q.get("url") or [""])[0].strip()
            if not video_url.startswith(("http://", "https://")):
                self._send_probe_json({"ok": False, "error": "缺少合法的 url 参数"}, 400)
                return
            exclude = set(filter(None, (q.get("exclude") or [""])[0].split(",")))
            fresh = (q.get("fresh") or ["0"])[0] == "1"
            key = (video_url, tuple(sorted(exclude)))
            with LOCK:
                now = time.time()
                for old in [k for k, v in BEST_CACHE.items() if now - v["ts"] >= BEST_CACHE_TTL]:
                    del BEST_CACHE[old]
                cached = BEST_CACHE.get(key)
            if cached and not fresh:
                self._send_probe_json(cached["result"])
                return
            if not _try_begin_probe_request():
                self._send_probe_json({"ok": False, "error": "预检繁忙,请稍后重试"},
                                      429, {"Retry-After": "1"})
                return
            try:
                result = self._best(video_url, exclude)
            except ConfigUnavailable:
                result = None      # config.js 坏了:回 503 JSON,不掐断连接
                self._log_note = "config.js 解析失败"
            finally:
                _end_probe_request()
            if result is None:
                self._send_probe_json({"ok": False, "error": "线路配置暂不可用,请稍后重试"},
                                      503, {"Retry-After": "30"})
                return
            with LOCK:
                if key not in BEST_CACHE and len(BEST_CACHE) >= 32:
                    del BEST_CACHE[min(BEST_CACHE, key=lambda k: BEST_CACHE[k]["ts"])]
                BEST_CACHE[key] = {"ts": time.time(), "result": result}
            self._send_probe_json(result)
        else:
            self._send_json({"ok": False, "error": "not found"}, 404)

    def do_POST(self):
        if self._reject_bad_host():
            return
        u = urlparse(self.path)
        # 先鉴权再读请求体:未授权请求的请求体不解析,只做有界排空后关闭连接(见 _deny)
        if self._reject_origin(before_body=True) or self._require_client(before_body=True):
            return
        if u.path != "/api/report":
            self._drain_declared_body()
            self._send_json({"ok": False, "error": "not found"}, 404, {"Connection": "close"})
            return
        try:
            body = self._read_body()
        except RequestBodyTooLarge:
            self._send_json({"ok": False, "error": "请求体过大(上限 %d 字节)" % MAX_BODY_BYTES},
                            413, {"Connection": "close"})
            return
        except InvalidBodyLength:
            self._send_json({"ok": False, "error": "无效的 Content-Length"},
                            400, {"Connection": "close"})
            return
        except IncompleteBody:
            self._send_json({"ok": False, "error": "请求体未在时限内收齐"},
                            400, {"Connection": "close"})
            return
        if body is None:
            self._send_json({"ok": False, "error": "请求体不是合法 JSON"}, 400)
            return
        if not isinstance(body, dict):
            self._send_json({"ok": False, "error": "请求体必须是 JSON 对象"}, 400)
            return
        raw_line_id = body.get("lineId")
        if not isinstance(raw_line_id, str) or not raw_line_id.strip():
            self._send_json({"ok": False, "error": "缺少 lineId"}, 400)
            return
        line_id = raw_line_id.strip()
        lines = self._config_lines()
        if lines is None:
            return
        valid_ids = {l["id"] for l in lines}
        if line_id not in valid_ids:
            self._send_json({"ok": False, "error": "未知线路 id"}, 400)
            return
        platform = str(body.get("platform") or "")[:24]
        ok = body.get("ok")
        if not isinstance(ok, bool):
            self._send_json({"ok": False, "error": "ok 必须为布尔值"}, 400)
            return
        now = time.time()
        with LOCK:
            _prune_reports_locked(now)
            # 滚动窗口限流:只有走到这里(校验全过、真正会被接受)的回报才占额度
            retry_after = _admit_report_locked(now)
            if retry_after is None:
                rec = REPORTS.setdefault(line_id, {"ok": 0, "fail": 0, "lastAt": now,
                                                   "lastFailAt": 0, "platforms": {}})
                rec["lastAt"] = now
                if ok:
                    rec["ok"] += 1
                else:
                    rec["fail"] += 1
                    rec["lastFailAt"] = now
                if platform:   # 平台维度聚合(与前端 lineStats 同口径:全局+平台各一笔)
                    plats = rec.setdefault("platforms", {})
                    # 平台键数封顶:超出部分仍计入全局 ok/fail,只是不再新开平台维度(防脚本刷键)
                    if platform in plats or len(plats) < MAX_REPORT_PLATFORMS:
                        p = plats.setdefault(platform, {"ok": 0, "fail": 0})
                        p["ok" if ok else "fail"] += 1
            # 顺手清理过旧的预检缓存
            for k in [k for k, v in BEST_CACHE.items() if now - v["ts"] > 3600]:
                BEST_CACHE.pop(k, None)
        if retry_after is not None:
            self._send_json({"ok": False, "error": "回报过于频繁,请稍后再试"}, 429,
                            {"Retry-After": str(retry_after)})
            return
        self._send_json({"ok": True})

    # -- 按需预检 --
    def _best(self, video_url, exclude):
        lines = [l for l in config_lines() if l["id"] not in exclude]
        results = []

        def run(line):
            _acquire_probe(blocking=True)
            try:
                return probe_parse(line, video_url, self.probe_timeout)
            finally:
                _release_probe()

        if lines:
            with ThreadPoolExecutor(max_workers=min(PROBE_CONCURRENCY, len(lines))) as ex:
                futs = [ex.submit(run, l) for l in lines]
                results = [f.result() for f in as_completed(futs)]
        order = {"up": 0, "blocked": 1, "down": 2}
        results.sort(key=lambda r: (order.get(r["status"], 3), r["ms"] if r["ms"] is not None else 9e9))
        best = next((r for r in results if r["status"] == "up"), None)
        return {"gateway": GATEWAY_VERSION, "url": video_url,
                "checkedAt": datetime.now().astimezone().isoformat(timespec="seconds"),
                "best": best, "candidates": results}

    # -- 仪表盘 --
    def _send_dashboard(self):
        html = DASHBOARD_HTML.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(html)))
        self.end_headers()
        self.wfile.write(html)


DASHBOARD_HTML = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>解析线路网关</title>
<style>
  body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#101418;color:#d5dae2;
       max-width:760px;margin:40px auto;padding:0 16px}
  h1{font-size:20px} h1 small{color:#8a93a3;font-weight:400;font-size:13px}
  table{width:100%;border-collapse:collapse;margin:16px 0;font-size:14px}
  th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #232a33}
  th{color:#8a93a3;font-weight:600;font-size:12px}
  .up{color:#2dd4bf}.down{color:#f87171}.blocked{color:#fbbf24}
  .meta{color:#8a93a3;font-size:12px}
  form{display:flex;gap:8px;margin:16px 0}
  input{flex:1;background:#1a2028;border:1px solid #2a323d;color:#d5dae2;border-radius:8px;padding:8px 10px}
  button{background:#2dd4bf;border:none;color:#0c1216;border-radius:8px;padding:8px 14px;cursor:pointer;font-weight:600}
  pre{background:#1a2028;border-radius:8px;padding:10px;font-size:12px;overflow:auto;white-space:pre-wrap}
</style></head><body>
<h1>解析线路网关 <small id="meta"></small></h1>
<p class="meta">全线测试会将地址发送给所有默认站点。仅使用已获授权的公开测试链接，勿含私人参数。</p>
<form onsubmit="return testBest(event)">
  <input id="u" placeholder="粘贴视频地址,测试 /api/best 预检" size="40">
  <button>测试全部线路</button>
</form>
<pre id="out">预检结果会显示在这里</pre>
<table><thead><tr><th>状态</th><th>线路</th><th>延迟</th><th>说明</th><th>回报(ok/fail)</th></tr></thead>
<tbody id="rows"></tbody></table>
<p class="meta" id="checked"></p>
<script>
const clientHeaders={'X-VVPRO-Client':'vvpro-web'};
function cell(text, cls){
  const td=document.createElement('td');
  td.textContent=String(text ?? '-');
  if(cls) td.className=cls;
  return td;
}
async function refresh(){
  try{
    const d = await (await fetch('/api/lines',{cache:'no-store',headers:clientHeaders})).json();
    document.getElementById('meta').textContent = d.gateway;
    document.getElementById('checked').textContent = d.checkedAt ? '最近体检:' + d.checkedAt : '尚未完成首轮体检…';
    const order={up:0,blocked:1,down:2,unknown:3};
    const entries=Object.entries(d.lines||{}).sort((a,b)=>{
      const as=String((a[1]&&a[1].status)||'unknown');
      const bs=String((b[1]&&b[1].status)||'unknown');
      return (order[as]??9)-(order[bs]??9);
    });
    const rows=document.getElementById('rows');
    rows.textContent='';
    for(const [id,s0] of entries){
      const s=s0||{};
      const status=String(s.status||'unknown');
      const cls=['up','down','blocked','unknown'].includes(status)?status:'unknown';
      const r=d.reports&&d.reports[id];
      const tr=document.createElement('tr');
      tr.appendChild(cell(status,cls));
      tr.appendChild(cell(id));
      tr.appendChild(cell(s.ms?s.ms+'ms':'-'));
      tr.appendChild(cell(s.note||''));
      tr.appendChild(cell(r?r.ok+'/'+r.fail:'-','meta'));
      rows.appendChild(tr);
    }
    if(!entries.length){
      const tr=document.createElement('tr');
      const td=document.createElement('td');
      td.colSpan=5;
      td.className='meta';
      td.textContent='还没有数据';
      tr.appendChild(td);
      rows.appendChild(tr);
    }
  }catch(e){ document.getElementById('checked').textContent = '读取失败:'+e; }
  setTimeout(refresh, 15000);
}
async function testBest(ev){
  ev.preventDefault();
  const u=document.getElementById('u').value.trim();
  if(!u) return false;
  document.getElementById('out').textContent='探测中…(全部线路并发,约 2~8 秒)';
  try{
    const d=await (await fetch('/api/best?url='+encodeURIComponent(u)+'&fresh=1',{cache:'no-store',headers:clientHeaders})).json();
    document.getElementById('out').textContent=JSON.stringify(d,null,2);
    refresh();
  }catch(e){ document.getElementById('out').textContent='失败:'+e; }
  return false;
}
refresh();
</script></body></html>
"""


def main():
    ap = argparse.ArgumentParser(description="VIP 视频解析 Pro 本地线路网关")
    ap.add_argument("--host", default="127.0.0.1", help="监听地址(默认仅本机)")
    ap.add_argument("--port", type=int, default=8787, help="监听端口(默认 8787)")
    ap.add_argument("--interval", type=int, default=300, help="后台体检间隔秒数(默认 300)")
    ap.add_argument("--timeout", type=int, default=10, help="首页体检单站超时秒数(默认 10)")
    ap.add_argument("--probe-timeout", type=int, default=7, help="/api/probe、/api/best 预检单站超时秒数(默认 7)")
    ap.add_argument("--no-browser", action="store_true", help="体检不启用无头浏览器复核(更快,但可能保守)")
    ap.add_argument("--allow", action="append", default=[], help="额外放行的 Origin(可重复)")
    ap.add_argument("--allow-null", action="store_true",
                    help="允许 Origin: null(仅限可信 file:// 页面;null 无法验证来源,沙箱/跨站页面也可能使用,有 CSRF 风险)")
    args = ap.parse_args()
    Handler.allow_extra = frozenset(o.lower().rstrip("/") for o in args.allow)
    Handler.allow_null = args.allow_null
    Handler.probe_timeout = args.probe_timeout

    threading.Thread(target=sweep_loop, args=(args,), daemon=True).start()
    try:
        srv = ThreadingHTTPServer((args.host, args.port), Handler)
    except OSError as exc:
        print("端口 %d 起不来:%s" % (args.port, exc), file=sys.stderr)
        sys.exit(1)
    log("%s 已启动:http://%s:%d/  体检间隔 %ds  浏览器复核:%s"
        % (GATEWAY_VERSION, args.host, args.port, args.interval, "关" if args.no_browser else "开"))
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        log("收到 Ctrl+C,退出")


if __name__ == "__main__":
    main()
