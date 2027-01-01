# -*- coding: utf-8 -*-
"""生成 extension/rules/dnr.json(MV3 declarativeNetRequest 静态规则)。

规则设计:
- **只对解析站生效**:所有规则的 initiatorDomains 限定为线路站 + 嵌套播放器域,
  绝不影响日常上网(这是"精准防御",不是通用广告拦截器)。
- 广告域名 → requestDomains 精确拦(含 main_frame,弹窗跳转在导航层就被掐断)。
  域名型 pattern 写在这里(listed_domains)。
- 路径/子串型 pattern → regexFilter 拦(锚定 scheme/host/path,不匹配 ?/# 后的查询与片段;
  不含 main_frame 防误伤导航)。

改了 patterns 后在本目录重跑:  python tools/gen_dnr.py
"""
import json
import os
import re

# 解析站与嵌套播放器域(initiator 限定)
# 注:bd.jx.cn(内容政策)/aidouer.net(服务关停)已于 2026-11-14/15 除名;
#     okjx.cc(域名停放)与 fongmi.cc(长期不通)已于 2026-12-31(2.3)除名;
#     wsyzy.vip 官方播放器回退已随 2.x 删除,不再有页面加载它
INITIATOR_DOMAINS = [
    'lxyy.club', 'aibox.eu.org', '1ljx.com', 'maccms.xyz', 'im1907.top',
    'yemu.xyz', '8090g.cn', 'txnp.cn', '789jiexi.com',
    # 2.6 起的三个 HLS 备用播放器(第三方 HLS 试播对话框直接加载其页面)
    'yutujx.com', 'xinlangjiexi.com', 'jisuzyjx.com'
]

# 域名型广告源 → requestDomains 拦截(顺带掐掉 main_frame 弹窗导航)
LISTED_AD_DOMAINS = [
    'googlesyndication.com', 'doubleclick.net', 'googletagservices.com',
    'popads.net', 'popcash.net', 'propellerads.com', 'clickadu.com',
    'exoclick.com', 'hilltopads.net', 'adskeeper.com', 'mgid.com',
    'adsterra.com', 'adcash.com', 'zeropark.com', 'bidvertiser.com',
    'juicyads.com', 'trafficstars.com', 'onclckds.com', 'adplexity.com'
]

# 子串型广告源 → regexFilter 拦(只检查 ?/# 之前的 scheme/host/path,不拦 main_frame)。
# 文件名型 pattern(/ad.js、/ads.js)后面只允许跟查询串、片段或结尾:RE2 不支持前瞻断言,
# 边界用 ([?#].*)?$ 表达,否则 /ad.js 仍会连带拦下 /ad.json、/ad.jsp。
def anchored_url_pattern(pattern, filename=False):
    tail = r'([?#].*)?$' if filename else ''
    return r'(?i)^[a-z][a-z0-9+.-]*://[^?#]*' + re.escape(pattern) + tail


URL_FILTER_PATTERNS = [
    anchored_url_pattern('/pagead/'),
    anchored_url_pattern('/ads.js', filename=True),
    anchored_url_pattern('/ad.js', filename=True),
    anchored_url_pattern('popunder'),
    anchored_url_pattern('adservice'),
    anchored_url_pattern('/adsystem/'),
    anchored_url_pattern('/adserver'),
    anchored_url_pattern('propeller'),
    anchored_url_pattern('rollercdn')
]

REQUEST_TYPES_MEDIA = ['script', 'sub_frame', 'image', 'xmlhttprequest', 'ping', 'media', 'other']

rules = []
rid = 1

for domain in LISTED_AD_DOMAINS:
    rules.append({
        'id': rid,
        'priority': 1,
        'action': {'type': 'block'},
        'condition': {
            'requestDomains': [domain],
            'initiatorDomains': INITIATOR_DOMAINS,
            'resourceTypes': ['main_frame', 'sub_frame', 'script', 'image',
                              'xmlhttprequest', 'ping', 'media', 'other']
        }
    })
    rid += 1

for pattern in URL_FILTER_PATTERNS:
    rules.append({
        'id': rid,
        'priority': 1,
        'action': {'type': 'block'},
        'condition': {
            'regexFilter': pattern,
            'initiatorDomains': INITIATOR_DOMAINS,
            'resourceTypes': ['sub_frame', 'script', 'image', 'xmlhttprequest', 'ping', 'other']
        }
    })
    rid += 1

out = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'extension', 'rules', 'dnr.json')
os.makedirs(os.path.dirname(out), exist_ok=True)
with open(out, 'w', encoding='utf-8') as f:
    json.dump(rules, f, ensure_ascii=False, indent=1)
print('written:', os.path.abspath(out), '| rules:', len(rules))
