<div align="center">

<img src="VIP视频解析Pro/assets/icon.svg" width="68" alt="">

# VIP 视频解析 Pro 2.2.1

**粘贴播放页智能选线，输入片名找剧集，打开视频直链接着看。**

[打开公开版](https://cloudy-one1.github.io/vip-video-parser-pro/)　·　[手机预览](docs/mobile.png)　·　[本地运行](#本地运行)

![Pages 部署](https://github.com/cloudy-one1/vip-video-parser-pro/actions/workflows/pages-deploy.yml/badge.svg)
![解析线路](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/cloudy-one1/vip-video-parser-pro/main/.github/badges/lines.json)
![License](https://img.shields.io/github/license/cloudy-one1/vip-video-parser-pro)

</div>

[![VIP 视频解析 Pro 首页，支持片名、播放页和视频直链](docs/home.png)](https://cloudy-one1.github.io/vip-video-parser-pro/)

## 从一个输入框开始

| 输入 | 操作 | 可以做什么 |
| --- | --- | --- |
| 播放页链接 | 点「解析」，确认将链接交给第三方线路 | 指定线路、报告黑屏、手动换线或开启超时切换 |
| 片名 | 点「搜索」，选中结果和集数 | 多个来源并行返回，先到先显示，支持追剧和重试 |
| MP4、WebM、M3U8 等直链 | 点「播放」 | 内置播放器支持进度恢复、倍速、字幕和画中画 |
| 本机视频 | 点「本地视频」选择文件 | 直接在设备上播放，不上传文件，不写入片库 |

## 线路订阅

在「设置与数据 → 线路订阅与导入」或首页「解析线路 → 线路订阅」中添加受信任的 HTTPS 清单。维护者只需更新 JSON 文件，用户点击「检查更新」即可预览差异。确认后才会写入本机。播放期间保存的变更在退出当前播放后生效。

![订阅变更预览，使用测试清单演示](docs/subscriptions.png)

| 场景 | 处理方式 |
| --- | --- |
| 订阅改名、换地址或撤下线路 | 按来源和固定 ID 匹配，列出本机与清单的差异 |
| 你在本机改过名称、地址或分组 | 保留本机版本。手动删除的线路在该次订阅中持续忽略 |
| 仅置顶、停用某条线路 | 后续更新保留偏好。停用后不参与推荐、换线和本机体检 |
| 清单中出现已有接口 | 保留已有线路，跳过重复地址 |
| 退订 | 默认转成本地线路，也可同时移除未修改的线路 |
| 迁移设备 | 导出线路 JSON，在另一台设备导入并确认合并。已有地址的偏好沿用目标设备的设置 |

<details>
<summary><strong>维护自己的线路清单</strong></summary>

将下列示例中的地址换成你有权使用的服务，保存为 UTF-8 JSON。示例域名仅展示格式，无法播放。

~~~json
{
  "version": 1,
  "lines": [
    {
      "id": "living-room",
      "name": "客厅线路",
      "prefix": "https://example.org/play?url={url}",
      "group": "家庭"
    }
  ]
}
~~~

- 订阅条目需要唯一、稳定的 <code>id</code>，可使用英文字母、数字、下划线、点和短横线。<code>group</code> 可省略。<code>{url}</code> 代表编码后的播放页地址，省略时会追加到接口末尾。
- 使用不重定向的 HTTPS 直链，跨域时服务端需允许本站读取清单。请求不附带 Cookie 或观看历史。清单只在主动预览或检查时获取，不经第三方代理。
- 最多 20 个订阅、200 条本机线路，清单最大 256 KB。订阅地址保存在当前浏览器，导出的文件不包含订阅地址、播放历史或反馈，但接口本身可能含有私人参数。

</details>

## 智能选线与线路健康

本机体检只向启用线路的站点首页发请求，同一站点只查一次，最多同时检查 6 个站点。浏览器收到 403 等错误页也会显示响应耗时。仅收到响应的线路显示为「状态未知」，不会因此优先推荐。

1. **粘贴链接看推荐。** 参考站点可达性、近期失败、本机响应和上次使用的线路。同平台反馈权重更高，反馈每隔 7 天权重减半，30 天后退出评分。2.0 的旧反馈缺少时间戳，仅保留在累计说明里。
2. **手动选择优先。** 展开「解析线路」可指定下一次使用的线路、编辑接口、调整顺序。播放时可用下拉菜单或主页面的 Alt + 1~9 切换。
3. **换线不绕圈。** 「换线」会跳过本轮已试线路，优先考虑其他上游。开启自动换线后，每次等待页面加载最多 8 秒，一次解析最多自动切换 3 次。智能首选和超时自动切换会跳过未连通、被拦及近 30 分钟失败的线路。没有合适候选时等你手选。「上一条」可以主动返回已试线路，「停止尝试」会卸载当前页面。
4. **查看健康中心。** 每条线路展示近 30 天的入口状态和近 7 天可达天数。每天取最后一次 UTC 快照，缺测留空。连续 3 天未连通会暂停推荐，恢复后重新参与，也可手动选择。本机快测有效 10 分钟，网关结果有效 15 分钟，每日快照有效 72 小时。网关关闭或失联后回退到仍有效的记录。过期快照只用于查看历史，趋势以快照日期为终点。

![线路健康中心，显示入口趋势与本机确认统计](docs/health.png)

本机指标统计近 30 天最多 200 次解析和 500 条线路反馈。首条确认占比以全部发起的解析为分母，平均耗时和换线次数仅统计已确认的会话，耗时包含操作时间。线路统计不保存播放链接，可在健康中心清除。观看历史单独管理。

**看到黑屏怎么办？** 线路体检只检查站点入口。跨域页面即使返回错误提示，浏览器也可能触发加载完成。请在看到画面后点「确认能播」，黑屏时点「这条不行」。本站无法读取第三方页面里的播放进度。

## 从上次看到的地方继续

- **继续观看**　内置播放器记录可定位视频的播放进度。点击画面后用空格暂停，方向键快进或后退 10 秒，触屏可左右轻扫。字幕支持 UTF-8 的 SRT 和 VTT。格式和画中画支持取决于浏览器。
- **追剧与收藏**　追剧按剧集归档，收藏按链接保存。最近 50 条历史单独滚动，清空历史会保留追剧和收藏。带选集的内置视频可以自动播放下一集。
- **扫码接续**　在另一台设备上打开同一个在线链接。内置播放器会附带秒数，第三方解析页只重新打开地址。二维码在本机生成，接收设备仍需能访问该资源。
- **备份与恢复**　旧版历史和收藏会自动迁移。在右上角设置中可关闭记录、清除搜索缓存、导出片库或合并导入 2.x 备份。同一条目保留较新的记录。

## 隐私与第三方服务

仅使用你有权访问的内容。本站不提供视频托管或会员授权。线路与搜索服务由第三方运营，可能出现广告、失效、跨域限制或地区限制。

- 搜索词会发送到片库服务，也可能经过公共代理。搜索结果和剧集详情在本机缓存最多 6 小时。
- 当前页面首次使用解析线路时会提示确认。自动换线会把链接提交给其他线路。不要提交含私人凭据的链接，也不要在第三方页面输入账号或付款。
- 片库保存在当前浏览器，清除站点数据前请先导出。备份和接续链接都可能包含完整视频地址，请妥善保管。
- 可选的 [过滤脚本](userscript/parse-ad-shield.user.js) 和 [浏览器扩展](extension/README.md) 仍可使用。首页无需安装扩展。

## 本地运行

纯静态站点，无需构建。在仓库根目录运行以下命令，打开 [本地页面](http://127.0.0.1:8080/)。

```bash
python -m http.server 8080 --bind 127.0.0.1 --directory "VIP视频解析Pro"
```

也可以双击 `VIP视频解析Pro/index.html` 播放本地文件。使用 HLS 建议通过 HTTP 或 HTTPS 打开。在线版和 localhost 在支持的浏览器中可安装到设备，首次成功缓存后可离线打开页面并播放本地文件。离线缓存不保存影片。

<details>
<summary><strong>开发、测试与部署</strong></summary>

在仓库根目录运行基础测试，使用 Node.js 18+ 和 Python 3.10+。

```bash
node --test tests/core.test.js
python -m unittest discover -s tests -v
```

浏览器回归另需安装带 libvpx 的 FFmpeg，并确保能在命令行执行 `ffmpeg`。测试使用合成短片和模拟接口，覆盖错误页、搜索、进度、字幕、选集、备份恢复和断网启动。

```bash
python -m pip install playwright
python -m playwright install chromium
python tests/browser_smoke.py
python tests/routes_smoke.py
python tests/subscriptions_smoke.py
python tests/health_smoke.py
```

- 在 `VIP视频解析Pro` 目录下执行 `python tools/line_checker.py --no-browser` 可使用 requests 做 HTTP 体检。快照与徽标由 [线路体检工作流](.github/workflows/line-check.yml) 定期更新，[看门狗](.github/workflows/watchdog.yml) 检查快照是否过期。
- 本机网关可选。在 `VIP视频解析Pro` 目录安装 `python -m pip install requests`，运行 `python tools/gateway.py --no-browser`。用 localhost 或 127.0.0.1 打开站点，在设置中启用网关。默认拒绝来源为 null 的请求，包括本地文件页。
- 同时启用网关和自动换线后，首页首次尝试默认线路时，预检会把播放页地址交给本机网关，网关核对线路 ID 与地址后仅探测该线路。网关忙碌、无结果或配置不符时交由页面计时。网关预检失败和页面加载超时分别记录。网关仪表盘上的「测试全部线路」会将地址发送给每个默认站点，勿填私人链接。
- 修改过滤规则后在仓库根目录分别运行 `python tools/gen_dnr.py` 和 `python tools/gen_engine.py`。
- 推送到 `main` 或每日线路体检成功后由 [Deploy Pages](.github/workflows/pages-deploy.yml) 发布站点目录。修改离线资源列表时同步更新 `sw.js` 的缓存版本。

</details>

## 许可

项目采用 [MIT](LICENSE)。内置的 [hls.js](https://github.com/video-dev/hls.js) 采用 Apache-2.0，二维码组件采用 [MIT](VIP视频解析Pro/js/vendor/qr.LICENSE.txt)。
