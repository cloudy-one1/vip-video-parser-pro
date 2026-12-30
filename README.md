<div align="center">

<img src="VIP视频解析Pro/assets/icon.svg" width="68" alt="">

# VIP 视频解析 Pro 2.0

**粘贴播放页选线路，输入片名找剧集，打开视频直链接着看。**

[打开在线版](https://cloudy-one1.github.io/vip-video-parser-pro/)　·　[手机预览](docs/mobile.png)　·　[本地运行](#本地运行)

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

**线路怎么选？** 展开「解析线路」可查看站点可达性、编辑接口和调整顺序。播放时可从下拉菜单切换，或在主页面按 `Alt + 1~9`。开启自动换线后，页面 8 秒无响应会尝试其他线路，最多自动切换 3 次。

**看到黑屏怎么办？** 线路体检只检查站点入口。跨域页面即使返回错误提示，浏览器也可能触发加载完成。请在看到画面后点「确认能播」，黑屏时点「这条不行」。本站无法读取第三方页面里的播放进度。

## 从上次看到的地方继续

- **继续观看**　内置播放器记录可定位视频的播放进度。点击画面后用空格暂停，方向键快进或后退 10 秒，触屏可左右轻扫。字幕支持 UTF-8 的 SRT 和 VTT。格式和画中画支持取决于浏览器。
- **追剧与收藏**　追剧按剧集归档，收藏按链接保存。最近 50 条历史单独滚动，清空历史会保留追剧和收藏。带选集的内置视频可以自动播放下一集。
- **扫码接续**　在另一台设备上打开同一个在线链接。内置播放器会附带秒数，第三方解析页只重新打开地址。二维码在本机生成，接收设备仍需能访问该资源。
- **备份与恢复**　旧版历史和收藏会自动迁移。在右上角设置中可关闭记录、清除搜索缓存、导出片库或合并导入 2.0 备份。同一条目保留较新的记录。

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
```

- 在 `VIP视频解析Pro` 目录下执行 `python tools/line_checker.py --no-browser` 可使用 requests 做 HTTP 体检。快照与徽标由 [线路体检工作流](.github/workflows/line-check.yml) 定期更新，[看门狗](.github/workflows/watchdog.yml) 检查快照是否过期。
- 本机网关可用 `python tools/gateway.py` 启动，在站点设置中手动启用。网关地址为 `127.0.0.1:8787`，播放预检会向网关传入视频地址。
- 修改过滤规则后在仓库根目录分别运行 `python tools/gen_dnr.py` 和 `python tools/gen_engine.py`。
- 推送到 `main` 后由 [Deploy Pages](.github/workflows/pages-deploy.yml) 发布站点目录。修改离线资源列表时同步更新 `sw.js` 的缓存版本。

</details>

## 许可

项目采用 [MIT](LICENSE)。内置的 [hls.js](https://github.com/video-dev/hls.js) 采用 Apache-2.0，二维码组件采用 [MIT](VIP视频解析Pro/js/vendor/qr.LICENSE.txt)。
