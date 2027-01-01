# -*- coding: utf-8 -*-
"""净化规则单测:覆盖范围、执行世界、DNR 正负例与生成物一致性。"""
import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
USERSCRIPT_PATH = ROOT / "userscript" / "parse-ad-shield.user.js"
MANIFEST_PATH = ROOT / "extension" / "manifest.json"
DNR_PATH = ROOT / "extension" / "rules" / "dnr.json"
ENGINE_PATH = ROOT / "extension" / "content" / "engine.js"

USERSCRIPT = USERSCRIPT_PATH.read_text(encoding="utf-8")
MANIFEST = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
DNR_RULES = json.loads(DNR_PATH.read_text(encoding="utf-8"))

DEFAULT_INITIATOR = "jx.lxyy.club"
# 2.6 起的三个 HLS 备用播放器
HLS_HOSTS = ("yutujx.com", "xinlangjiexi.com", "jisuzyjx.com")
# 已除名或已不再加载的域:不应再出现在任何规则里
RETIRED_HOSTS = ("okjx.cc", "wsyzy.vip", "fongmi.cc")


def domain_matches(host, domain):
    return host == domain or host.endswith("." + domain)


def rule_matches(rule, url, initiator=DEFAULT_INITIATOR, resource_type="script"):
    condition = rule["condition"]
    if not any(domain_matches(initiator, domain) for domain in condition["initiatorDomains"]):
        return False
    if resource_type not in condition["resourceTypes"]:
        return False
    if "requestDomains" in condition:
        host = (urlsplit(url).hostname or "").lower()
        if not any(domain_matches(host, domain) for domain in condition["requestDomains"]):
            return False
    if "regexFilter" in condition and re.search(condition["regexFilter"], url) is None:
        return False
    if "urlFilter" in condition and condition["urlFilter"] not in url:
        return False
    return True


def normalize_newlines(data):
    return data.replace(b"\r\n", b"\n")


class CoverageTests(unittest.TestCase):
    def test_versions(self):
        # manifest 版本跟随站点版本;用户脚本独立编号。
        self.assertEqual(MANIFEST["version"], "2.7.1")
        self.assertIn("// @version      2.0.2", USERSCRIPT)
        self.assertIn("var VERSION = '2.0.2';", USERSCRIPT)
        self.assertGreaterEqual(int(MANIFEST["minimum_chrome_version"]), 111)

    def test_hls_backup_hosts_are_covered_everywhere(self):
        self.assertTrue(DNR_RULES)
        for host in HLS_HOSTS:
            pattern = "*://*.%s/*" % host
            with self.subTest(host=host):
                self.assertRegex(
                    USERSCRIPT, r"(?m)^// @match[ \t]+\*://\*\." + re.escape(host) + r"/\*[ \t]*$"
                )
                self.assertIn(pattern, MANIFEST["host_permissions"])
                for script in MANIFEST["content_scripts"]:
                    self.assertIn(pattern, script["matches"])
                for rule in DNR_RULES:
                    self.assertIn(host, rule["condition"]["initiatorDomains"])

    def test_retired_hosts_are_removed(self):
        manifest_text = MANIFEST_PATH.read_text(encoding="utf-8")
        rules_text = DNR_PATH.read_text(encoding="utf-8")
        match_lines = "\n".join(line for line in USERSCRIPT.splitlines() if "// @match" in line)
        for host in RETIRED_HOSTS:
            with self.subTest(host=host):
                self.assertNotIn(host, manifest_text)
                self.assertNotIn(host, rules_text)
                self.assertNotIn(host, match_lines)

    def test_content_scripts_run_in_the_right_world(self):
        engine = [s for s in MANIFEST["content_scripts"] if "content/engine.js" in s["js"]]
        playback = [s for s in MANIFEST["content_scripts"] if "content/playback.js" in s["js"]]
        self.assertEqual(len(engine), 1)
        self.assertEqual(len(playback), 1)
        # 挂钩 window.open / Notification 必须与页面脚本同世界,否则对页面无效
        self.assertEqual(engine[0]["world"], "MAIN")
        # 状态回传只读 DOM,留在隔离世界
        self.assertNotIn("world", playback[0])
        self.assertEqual(engine[0]["matches"], playback[0]["matches"])
        for script in (engine[0], playback[0]):
            self.assertEqual(script["run_at"], "document_start")
            self.assertTrue(script["all_frames"])


class DnrRuleTests(unittest.TestCase):
    def is_blocked(self, url, initiator=DEFAULT_INITIATOR, resource_type="script"):
        return any(
            rule_matches(rule, url, initiator=initiator, resource_type=resource_type)
            for rule in DNR_RULES
        )

    def test_path_rule_positive_examples(self):
        for url in (
            "https://ads.example/ads.js",
            "https://ads.example/ad.js?campaign=1",
            "https://ads.example/pagead/banner",
            "https://ads.example/popunder.js",
        ):
            with self.subTest(url=url):
                self.assertTrue(self.is_blocked(url))

    def test_path_rule_ignores_query_and_fragment(self):
        for url in (
            "https://video.example/watch?next=/ad.js",
            "https://video.example/watch?next=/ads.js",
            "https://video.example/watch?next=/pagead/",
            "https://video.example/watch#next=/ad.js",
        ):
            with self.subTest(url=url):
                self.assertFalse(self.is_blocked(url))

    def test_path_rule_does_not_over_match_similar_names(self):
        # 子串未锚定时 /ad.js 会连带拦下 /ad.json、/ad.jsp
        for url in ("https://cdn.example/ad.json", "https://cdn.example/ad.jsp"):
            with self.subTest(url=url):
                self.assertFalse(self.is_blocked(url))

    def test_rules_apply_to_hls_backup_hosts(self):
        self.assertTrue(self.is_blocked("https://ads.example/ad.js", initiator="www.xinlangjiexi.com"))
        self.assertFalse(self.is_blocked("https://ads.example/ad.js", initiator="example.com"))

    def test_substring_rules_keep_scope_restrictions(self):
        self.assertFalse(self.is_blocked("https://ads.example/ads.js", resource_type="media"))
        self.assertFalse(self.is_blocked("https://ads.example/ads.js", resource_type="main_frame"))
        self.assertFalse(self.is_blocked("https://ads.example/ads.js", initiator="example.com"))
        for rule in DNR_RULES:
            condition = rule["condition"]
            if "regexFilter" in condition or "urlFilter" in condition:
                with self.subTest(rule_id=rule["id"]):
                    self.assertIn("regexFilter", condition)
                    self.assertNotIn("urlFilter", condition)
                    self.assertNotIn("main_frame", condition["resourceTypes"])
                    self.assertNotIn("media", condition["resourceTypes"])


class GeneratedArtifactTests(unittest.TestCase):
    def test_generators_reproduce_checked_in_artifacts(self):
        with tempfile.TemporaryDirectory() as tmp:
            temp_root = Path(tmp)
            for dirname in ("tools", "userscript", "extension"):
                shutil.copytree(
                    ROOT / dirname,
                    temp_root / dirname,
                    ignore=shutil.ignore_patterns("__pycache__"),
                )
            for generator in ("gen_dnr.py", "gen_engine.py"):
                subprocess.run(
                    [sys.executable, str(temp_root / "tools" / generator)],
                    cwd=temp_root,
                    check=True,
                    capture_output=True,
                )
            # 按换行归一化后比较:Windows 检出为 CRLF,生成器与平台相关
            self.assertEqual(
                normalize_newlines((temp_root / "extension" / "rules" / "dnr.json").read_bytes()),
                normalize_newlines(DNR_PATH.read_bytes()),
            )
            self.assertEqual(
                normalize_newlines((temp_root / "extension" / "content" / "engine.js").read_bytes()),
                normalize_newlines(ENGINE_PATH.read_bytes()),
            )

    def test_gen_engine_preserves_lf_and_crlf(self):
        generator = (ROOT / "tools" / "gen_engine.py").read_bytes()
        metadata = "// ==UserScript==\n// @name Test\n// ==/UserScript==\n"
        body = "(function () {\n  'use strict';\n})();\n"
        for newline in (b"\n", b"\r\n"):
            with self.subTest(newline=newline):
                with tempfile.TemporaryDirectory() as tmp:
                    temp_root = Path(tmp)
                    (temp_root / "tools").mkdir()
                    (temp_root / "userscript").mkdir()
                    (temp_root / "tools" / "gen_engine.py").write_bytes(generator)
                    source = (metadata + body).replace("\n", newline.decode("ascii"))
                    (temp_root / "userscript" / "parse-ad-shield.user.js").write_bytes(
                        source.encode("utf-8")
                    )
                    subprocess.run(
                        [sys.executable, str(temp_root / "tools" / "gen_engine.py")],
                        cwd=temp_root,
                        check=True,
                        capture_output=True,
                    )
                    output = (temp_root / "extension" / "content" / "engine.js").read_bytes()
                    expected_body = body.replace("\n", newline.decode("ascii")).encode("utf-8")
                    self.assertTrue(output.endswith(expected_body))
                    if newline == b"\r\n":
                        self.assertIn(b"\r\n", output)
                        self.assertNotIn(b"\n", output.replace(b"\r\n", b""))
                    else:
                        self.assertNotIn(b"\r\n", output)


if __name__ == "__main__":
    unittest.main()
