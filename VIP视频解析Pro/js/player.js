(() => {
  const shell = `<style>
*{box-sizing:border-box}body{margin:0;color-scheme:dark;background:#050710;color:white;font:14px system-ui,sans-serif}
video{position:fixed;width:100%;height:100%;background:black;touch-action:pan-y}
#overlay{position:fixed;inset:0;background:#080e19;display:grid;place-content:center;padding:16px;text-align:center}
[hidden]{display:none!important}
#actions{position:fixed;top:9px;right:9px;display:flex;gap:6px;transition:opacity .2s}
button,select,label{background:#172233df;border:1px solid #ffffff32;color:white;padding:7px 10px;border-radius:8px;cursor:pointer;font:13px system-ui}
button:focus-visible,label:focus-within,select:focus-visible{outline:2px solid #69e4d4}
#actions.fade:not(:focus-within):not(:hover){opacity:0}
#tip{position:fixed;bottom:24%;left:50%;transform:translateX(-50%);background:#071221d9;padding:6px 12px;border-radius:6px;pointer-events:none}
@media(max-width:500px){button,select,label{font-size:12px;padding:5px 7px}}
</style>

<video id="video" controls playsinline></video>
<div id="overlay"><p id="msg">正在读取视频…</p><button id="retryBtn" hidden>重新加载</button></div>
<div id="actions">
  <select id="speed" aria-label="倍速"><option value="0.5">0.5×</option><option value="0.75">0.75×</option><option value="1" selected>1×</option><option value="1.25">1.25×</option><option value="1.5">1.5×</option><option value="2">2×</option></select>
  <button id="sub">字幕</button><input type="file" accept=".vtt,.srt" id="track" hidden>
  <button id="pip">画中画</button>
</div>
<span id="tip" hidden></span>
`;
  function startPlayer(query) {
    'use strict';
    const $ = (id) => document.getElementById(id);
    const media = $('video');
    const params = new URLSearchParams(query);
    let src = params.get('src'),
      startAt = Number(params.get('t')) || 0;
    let hls,
      deadline,
      tipTimer,
      fade,
      subtitle,
      lastSave = 0,
      failed = false;
    function notify(event, status) {
      if (parent !== window)
        parent.postMessage(
          { type: 'vvpro:media', event, status, position: media.currentTime, duration: media.duration },
          '*'
        );
    }
    function tip(text) {
      $('tip').textContent = text;
      $('tip').hidden = false;
      clearTimeout(tipTimer);
      tipTimer = setTimeout(() => ($('tip').hidden = true), 1700);
    }
    function showTools() {
      $('actions').classList.remove('fade');
      clearTimeout(fade);
      if (!media.paused) fade = setTimeout(() => $('actions').classList.add('fade'), 2400);
    }
    function fail(text) {
      if (failed) return;
      failed = true;
      clearTimeout(deadline);
      $('overlay').hidden = false;
      $('msg').textContent = text;
      $('retryBtn').hidden = false;
      notify('error', text);
    }
    function load() {
      hls?.destroy();
      hls = null;
      clearTimeout(deadline);
      failed = false;
      $('overlay').hidden = false;
      $('retryBtn').hidden = true;
      $('msg').textContent = '正在加载视频…';
      deadline = setTimeout(() => fail('加载超时，请检查网络或视频地址'), 20000);
      const stream = /\.m3u8$/i.test(new URL(src).pathname);
      if (stream && !media.canPlayType('application/vnd.apple.mpegurl')) {
        if (!window.Hls?.isSupported())
          return fail(
            location.href === 'about:srcdoc' ? '播放 HLS 请使用在线版或本地 HTTP 服务' : '浏览器不支持 HLS'
          );
        hls = new Hls({ maxBufferLength: 30 });
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (data.fatal)
            fail(
              data.type === Hls.ErrorTypes.NETWORK_ERROR
                ? '流请求失败，请检查网络、跨域许可或链接有效期'
                : '流解析或解码失败'
            );
        });
        hls.loadSource(src);
        hls.attachMedia(media);
      } else media.src = src;
    }
    media.onloadedmetadata = () => {
      if (failed) return;
      if (startAt > 0 && startAt < media.duration - 1 && Number.isFinite(media.duration)) {
        media.currentTime = startAt;
        tip('已恢复进度');
      }
      media.playbackRate = Number($('speed').value);
    };
    media.onloadeddata = () => {
      if (failed) return;
      clearTimeout(deadline);
      $('overlay').hidden = true;
      notify('ready', '画面已就绪');
      media.play().catch(() => notify('paused', '点击画面播放'));
    };
    media.onplaying = () => {
      failed = false;
      clearTimeout(deadline);
      $('overlay').hidden = true;
      notify('playing', '正在播放');
      showTools();
    };
    media.onwaiting = () => {
      if (!failed) notify('waiting', '正在缓冲…');
    };
    media.onpause = () => {
      if (!media.ended && !failed && media.readyState >= 2) notify('position', '已暂停');
      showTools();
    };
    media.onended = () => notify('ended', '播放结束');
    media.onseeked = () => {
      if (!failed && !media.ended && media.readyState >= 2)
        notify('position', media.paused ? '已暂停' : '正在播放');
    };
    media.ontimeupdate = () => {
      if (!media.paused && !failed && !media.ended && Date.now() - lastSave > 2000) {
        lastSave = Date.now();
        notify('position');
      }
    };
    media.onerror = () =>
      fail(
        ['加载失败', '播放已取消', '网络请求失败', '解码失败', '格式不支持或链接无效'][
          media.error?.code || 0
        ]
      );
    $('retryBtn').onclick = () => {
      startAt = media.currentTime || startAt;
      load();
    };
    $('speed').onchange = (e) => {
      media.playbackRate = Number(e.target.value);
    };
    $('pip').hidden = !document.pictureInPictureEnabled || !media.requestPictureInPicture;
    $('pip').onclick = async () => {
      try {
        if (document.pictureInPictureElement) await document.exitPictureInPicture();
        else await media.requestPictureInPicture();
      } catch {
        tip('此浏览器或视频不支持画中画');
      }
    };
    $('sub').onclick = () => $('track').click();
    $('track').onchange = async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      if (file.size > 2e6) return tip('字幕文件过大');
      let text = (await file.text()).trim();
      if (/\.srt$/i.test(file.name))
        text = 'WEBVTT\n\n' + text.replace(/(\d\d:\d\d:\d\d),(\d{3})/g, '$1.$2');
      if (!/^WEBVTT/.test(text)) return tip('请选择 UTF-8 编码的 SRT 或 VTT 字幕');
      if (subtitle) {
        URL.revokeObjectURL(subtitle.src);
        subtitle.remove();
      }
      const track = (subtitle = document.createElement('track'));
      track.kind = 'subtitles';
      track.label = file.name;
      track.default = true;
      track.onload = () => tip(track.track.cues?.length ? '字幕已载入' : '未找到字幕内容');
      track.onerror = () => tip('字幕格式错误');
      track.src = URL.createObjectURL(new Blob([text], { type: 'text/vtt' }));
      media.append(track);
      track.track.mode = 'showing';
    };
    function seek(delta) {
      if (!Number.isFinite(media.duration)) return;
      media.currentTime = Math.max(0, Math.min(media.duration, media.currentTime + delta));
      tip((delta > 0 ? '+' : '') + delta + ' 秒');
    }
    document.addEventListener('keydown', (e) => {
      if (['SELECT', 'INPUT', 'BUTTON'].includes(e.target.tagName)) return;
      if (e.key === ' ') media.paused ? media.play().catch(() => {}) : media.pause();
      else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') seek(e.key === 'ArrowRight' ? 10 : -10);
      else return;
      e.preventDefault();
    });
    let touch;
    media.ontouchstart = (e) => {
      touch = e.touches[0];
      showTools();
    };
    media.ontouchend = (e) => {
      if (!touch || touch.clientY > innerHeight - 50) return;
      const end = e.changedTouches[0],
        dx = end.clientX - touch.clientX,
        dy = end.clientY - touch.clientY;
      if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 2) seek(Math.round((dx / innerWidth) * 90));
      touch = null;
    };
    document.onpointermove = showTools;
    if (params.has('file')) {
      window.addEventListener('message', (e) => {
        if (e.source === parent && e.data?.localVideo instanceof File && !src) {
          src = URL.createObjectURL(e.data.localVideo);
          load();
        }
      });
    } else if (/^https?:\/\//i.test(src || '')) load();
    else fail('缺少有效的视频地址');
  }

  if (document.currentScript.hasAttribute('data-standalone')) {
    document.body.insertAdjacentHTML('afterbegin', shell);
    startPlayer(location.search);
  } else {
    // Offline files use the same isolated player without an iframe network request.
    window.localPlayerDocument = (query) =>
      '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="referrer" content="no-referrer"><body>' +
      shell +
      '<script>(' +
      startPlayer.toString() +
      ')(' +
      JSON.stringify(query).replace(/</g, '\\u003c') +
      ')</script></body></html>';
  }
})();
