# VIP 视频解析 Pro · 播放检测与页面净化

把「解析页净化」从用户脚本升级为**本地加载的 MV3 扩展**,补上用户脚本够不到的最后一层:**网络层广告拦截**(declarativeNetRequest)。

## 2.3 播放检测

在 [在线版](https://cloudy-one1.github.io/vip-video-parser-pro/) 打开线路后，扩展只观察直接嵌入页面中单个占据至少 30% 视口的可见视频。视频时间和已显示帧数连续推进才报告画面信号。网络、解码或格式错误持续约两秒才会报告媒体错误。启用自动换线后，错误信号可触发重试。

只回传状态和本次请求的标识。检测代码不读取视频地址、不上传画面、不收集播放进度。没有视频、多播放器、嵌套页面、重定向或未获扩展授权的域名都可能没有信号。收到信号仍需自行确认是不是正片。

### 自有播放器接入

自有或已授权播放器也可直接回传状态，无需安装扩展。父页面加载完成后向指定的线路来源发送 <code>{type: 'vvpro:watch:1', id}</code>。子页面校验来源和父窗口后，用同一个 id 回传 <code>{type: 'vvpro:status:1', id, status}</code>。目标来源应精确指定，不能广播。

| status | 含义 |
| --- | --- |
| <code>ready</code> | 已连接，等待画面 |
| <code>frames</code> | 视频帧连续推进，停止试播倒计时 |
| <code>media-error</code> | 播放器报告明确错误 |

父页面只处理来自当前 iframe、与目标来源及本次标识匹配的消息。首次收到画面或错误信号后停止监听。检测脚本见 [playback.js](content/playback.js)。

## 三层能力

| 层 | 机制 | 来源文件 |
|---|---|---|
| 网络层 | DNR 静态规则:广告域名请求在发出前被拦(含弹窗导航 main_frame) | `rules/dnr.json`(由 `tools/gen_dnr.py` 生成) |
| 行为层 | 9 个 scriptlet:消弹窗/断属性/防劫持/防刷新循环 | `content/engine.js` |
| 视觉层 | 化妆品过滤 + 动态广告节点清扫 | 同上 |

**精准防御原则**:全部规则的 `initiatorDomains` 限定为规则清单中的线路站 + 嵌套播放器域(`1ljx.com`) + 无损云播放器(`wsyzy.vip`)——**只在你解析视频时生效,日常上网零影响**;统计类脚本(51.la 等)刻意不拦;视频流绝不触碰。

## 安装(Chrome / Edge)

1. 下载/克隆本仓库,记住 `extension/` 文件夹的位置;
2. 打开 `chrome://extensions`(Edge: `edge://extensions`);
3. 右上角开启「开发者模式」;
4. 点「加载已解压的扩展程序」,选择本仓库的 `extension/` 文件夹;
5. 旧版用户更新扩展目录并在扩展管理页点「重新加载」。刷新在线版，支持检测的线路加载后会提示「播放器已连接」或画面推进。

> Firefox 113+ 理论兼容(MV3 DNR),未充分测试;建议 Chrome/Edge。

## 维护

- **改广告域名/子串**:编辑**仓库根目录** `tools/gen_dnr.py` 的 `LISTED_AD_DOMAINS` / `URL_FILTER_PATTERNS`,重跑 `python tools/gen_dnr.py`;
- **改 scriptlet / 化妆品规则**:编辑 `userscript/parse-ad-shield.user.js`(单一事实源),重跑**仓库根目录**的 `python tools/gen_engine.py` 同步到扩展(CI 的 line-check 会自动校验生成物未漂移);
- 版本号在 `manifest.json` 与用户脚本头部,改动时同步。

## 为什么要扩展层

用户脚本运行在页面上下文,只能"挂钩 + 断供 + 藏匿";广告请求本身仍会发出(加载、耗流量、触发跳转意图)。MV3 的 `declarativeNetRequest` 在**浏览器网络栈里直接拒绝**这些请求——这是扩展与用户脚本的本质分界,也是本扩展存在的唯一理由。
