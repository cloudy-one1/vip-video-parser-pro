# -*- coding: utf-8 -*-
"""从 userscript/parse-ad-shield.user.js 生成 extension/content/engine.js。
去掉 ==UserScript== 元数据块,加来源说明头。改规则请改 userscript 后重跑本脚本。"""
import os

src = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'userscript', 'parse-ad-shield.user.js')
dst = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'extension', 'content', 'engine.js')
os.makedirs(os.path.dirname(dst), exist_ok=True)

with open(src, encoding='utf-8', newline='') as f:
    t = f.read()
start = t.find('// ==UserScript==')
end = t.find('// ==/UserScript==')
assert start != -1 and end != -1, 'userscript header not found'
end = t.find('\n', end)
end = len(t) if end == -1 else end + 1

newline = '\r\n' if '\r\n' in t else '\n'

header = """/* ============================================================
 * VIP解析 Pro · 解析页净化引擎(扩展版 content script)
 * ⚠ 本文件由 tools/gen_engine.py 从 userscript/parse-ad-shield.user.js 生成,
 *   规则与 scriptlet 请改用户脚本源文件后重新生成,勿直接编辑本文件。
 * ============================================================ */
""".replace('\n', newline)
with open(dst, 'w', encoding='utf-8', newline='') as f:
    f.write(header + t[end:])
print('written:', os.path.abspath(dst))
