/* ========= 默认解析线路 =========
 * prefix 里可用 {url} 占位符表示视频链接的位置；
 * 不写占位符时，视频链接会编码后拼在接口地址末尾。
 * 清单来源：老默认线路 + 88lin/video_vip 维护的接口清单，
 * 经 tools/line_checker.py 深度体检筛选（2026-11-14，当日 10/11 通过），
 * 按响应速度排序。解析站时效性差，失效后可在页面里编辑或删除。
 *
 * 除名记录：
 *  - bd.jx.cn（BD解析）：2026-11-14 播放页实测出现成人广告插页，内容政策除名。
 *  - jx.aidouer.net（爱豆）/ jx.hls.one（HLS）：2026-11-15 上游指纹分析发现两站同上游，
 *    且均已发布告别页（「江湖路远，后会无期」）服务关停，除名。
 *
 * 2026-11-15 增补：来源 yinghezhinan.com 解析接口合集 + 88lin/video_vip，
 * 9 条候选经 line_checker 深度体检，FongMi 入选（七哥×2 为 Cloudflare 质询拦截、
 * 937/花旗/Ai超级/RdfPlayer 连接失败，均未入选；HLS解析同日入选又因上述告别页除名）。
 */
/* up = 上游家族指纹（2026-11-15 家族指纹分析）：智能换线对同族降权，
 * 避免「8090→789（同运营者）」这类换汤不换药的假重试。无 up 的线路按 id 独立成族。 */
window.DEFAULT_LINES = [
  { id: 'lxyy',       name: 'LXYY解析',  prefix: 'https://jx.lxyy.club/index.php?url=',  up: 'lx' },
  { id: 'aibox',      name: 'AiBox解析', prefix: 'https://aibox.eu.org/?url=',            up: 'aibox' },
  { id: 'maccms',     name: 'MacCms解析', prefix: 'https://free.maccms.xyz/?url=',        up: 'qilin' },
  { id: 'im1907',     name: 'IM1907',    prefix: 'https://im1907.top/?jx=',               up: 'nnpp' },
  { id: 'yemu',       name: '夜幕解析',   prefix: 'https://www.yemu.xyz/?url=',           up: 'yemu' },
  { id: '8090g',      name: '8090解析',  prefix: 'https://www.8090g.cn/?url=',            up: '8090' },
  { id: 'txnp',       name: 'TXNQ解析',  prefix: 'https://bfq.txnp.cn/player?url=',       up: 'txnp' },
  { id: 'jx789',      name: '789解析',   prefix: 'https://jiexi.789jiexi.com/?url=',      up: '8090' },
];

// No successful daily entry check in 29 observations through 2026-12-30.
// Only pristine legacy copies are retired. Local edits and subscriptions are independent.
window.RETIRED_ROUTES = {
  okjx: ['OK解析', 'https://okjx.cc/?url='],
  fongmi: ['FongMi', 'https://json.fongmi.cc/web?url=']
};

/* 已除名的默认线路（内容政策/服务关停）：app.js 会在加载时自动清掉「未被用户改动过」的这些线 */
window.REMOVED_DEFAULT_LINES = {
  bdjx: 'https://bd.jx.cn/?url=',
  aidouer: 'https://jx.aidouer.net/?url=',
  hlsone: 'https://jx.hls.one/?url='
};

/* ========= 无损云搜索配置 =========
 * 片名搜索 → 候选 → 选集 → m3u8 直连，参考 88lin/video_vip 的「无损云解析」。
 * 资源库 API 无 CORS 头，浏览器端经公共代理中转（尽力而为，失败自动降级）。
 *
 * 资源源聚合：候选卡同名去重（源顺序即优先级），单源失败不影响其余源。
 * protocol:
 *  - 'cms'     标准苹果CMS：search(?ac=detail&wd=) 一次带回详情（含 vod_play_url），
 *              搜索时顺手把详情种进缓存，点击候选零等待；
 *  - 'suggest' 无忧专用：suggest 搜索只回 id/name/pic，详情点击时再走 detail&ids=。
 * 候选源 2026-11-15 实测（curl 直连，狂飙/繁花双探针）：非凡（狂飙77集+繁花59集）/
 * 暴风（狂飙39集）/360（繁花30集）补齐无忧片库缺口；量子 SSL 断连、卧龙/天空返回非
 * JSON、极速/红牛无正主命中，均未入选。覆盖缺口见 README 云搜索说明。
 */
window.CLOUD = {
  SOURCES: [
    { id: 'ffzy',  name: '非凡', protocol: 'cms',
      search: 'https://api.ffzyapi.com/api.php/provide/vod/?ac=detail&wd=',
      detail: 'https://api.ffzyapi.com/api.php/provide/vod/?ac=detail&ids=' },
    { id: 'bfzy',  name: '暴风', protocol: 'cms',
      search: 'https://bfzyapi.com/api.php/provide/vod/?ac=detail&wd=',
      detail: 'https://bfzyapi.com/api.php/provide/vod/?ac=detail&ids=' },
    { id: 'zy360', name: '360',  protocol: 'cms',
      search: 'https://360zy5.com/api.php/provide/vod/?ac=detail&wd=',
      detail: 'https://360zy5.com/api.php/provide/vod/?ac=detail&ids=' },
    { id: 'wsyzy', name: '无忧', protocol: 'suggest',
      search: 'https://wsyzy.cc/index.php/ajax/suggest?mid=1&wd=',
      detail: 'https://api.wsyzy.net/api.php/provide/vod/?ac=detail&ids=' }
  ],
  /* 代理链：按序尝试，成功者记入 localStorage 下次优先 */
  PROXIES: [
    u => u,
    u => 'https://api.allorigins.win/raw?url=' + encodeURIComponent(u),
    u => 'https://cors.eu.org/' + u,
    u => 'https://test.cors.workers.dev/?' + u
  ],
  CACHE_TTL: 6 * 3600e3,   // 搜索/详情缓存 6 小时
  TIMEOUT: 12000
};

/* ========= 本地网关(可选增强) =========
 * python tools/gateway.py 起的本机服务:分钟级线路体检 + 播放前预检 + 失败回报。
 * 在设置里启用后每分钟自动探测,网关在线即接入;不在时一切照旧,零依赖。
 * 隐私口径:播放前只对当前线路做单线预检(/api/probe),视频地址不广播给其它站点;
 * 全线路并发的 /api/best 仅限网关仪表盘手动测试。
 * 换端口时同步改这里的 base。
 */
window.GATEWAY = {
  enabled: true,
  base: 'http://127.0.0.1:8787'
};

/* ========= 平台识别规则 =========
 * 用于在输入链接时显示来源平台徽标、给历史记录上色。
 * home 是官网入口：首页「平台入口」按这张表渲染，点开新标签页进官网，
 * 找到剧集后复制播放页地址再回来粘贴。入口域名必须落在 hosts 的识别范围内，
 * 否则从入口复制回来的链接不会被认成该平台（tests/core.test.js 有校验）。
 */
window.PLATFORMS = [
  { name: '腾讯视频',  hosts: ['qq.com'],            color: '#ff6b35', home: 'https://v.qq.com/' },
  { name: '爱奇艺',    hosts: ['iqiyi.com', 'iq.com'], color: '#00be06', home: 'https://www.iqiyi.com/' },
  { name: '优酷',      hosts: ['youku.com'],          color: '#1ba7ff', home: 'https://www.youku.com/' },
  { name: '芒果TV',    hosts: ['mgtv.com'],           color: '#ff5f00', home: 'https://www.mgtv.com/' },
  { name: '哔哩哔哩',  hosts: ['bilibili.com', 'b23.tv'], color: '#fb7299', home: 'https://www.bilibili.com/' },
  { name: '搜狐视频',  hosts: ['tv.sohu.com'],        color: '#ffd11a', home: 'https://tv.sohu.com/' },
  { name: '乐视视频',  hosts: ['le.com'],             color: '#e43b3b', home: 'https://www.le.com/' },
  { name: 'PPTV',      hosts: ['pptv.com'],           color: '#00b4ff', home: 'https://www.pptv.com/' },
  { name: '1905电影网', hosts: ['1905.com'],           color: '#d4a03c', home: 'https://www.1905.com/' }
];
