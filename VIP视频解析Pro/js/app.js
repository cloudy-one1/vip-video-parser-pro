/* ========= VIP 视频解析 Pro - 主逻辑 ========= */
(function () {
  'use strict';

  const $ = (sel) => document.querySelector(sel);

  /* 纯函数核心库（js/lib/core.js，与 tests/core.test.js 单测同源） */
  if (!window.VVPRO_CORE) throw new Error('js/lib/core.js 未加载');
  const normalizeUrl = window.VVPRO_CORE.normalizeUrl;
  const familyOf = window.VVPRO_CORE.familyOf;

  /* ---------- 本地存储 ---------- */
  const LS = {
    get(key, fallback) {
      try {
        const v = localStorage.getItem(key);
        return v === null ? fallback : JSON.parse(v);
      } catch (e) {
        return fallback;
      }
    },
    set(key, val) {
      try {
        localStorage.setItem(key, JSON.stringify(val));
      } catch (e) {
        // 配额爆了：牺牲云搜索缓存再试一次。localStorage 配额按 origin 共享，
        // 不处理的话缓存膨胀会连坐，把 lineStats/观看记录的持久化也一起静默拖死
        if (key !== 'vvpro.cloudCache') {
          try {
            localStorage.removeItem('vvpro.cloudCache');
            localStorage.setItem(key, JSON.stringify(val));
          } catch (e2) {
            /* 隐私模式下放弃 */
          }
        }
      }
    },
  };

  const KEYS = {
    lines: 'vvpro.lines',
    linesVer: 'vvpro.linesVer',
    active: 'vvpro.activeLine',
    history: 'vvpro.history',
    autoSwitch: 'vvpro.autoSwitch',
    failMemo: 'vvpro.failMemo',
    lineStats: 'vvpro.confirmedStats',
    parseMode: 'vvpro.parseModeOn',
  };

  const AUTO_SWITCH_MAX = 3; // 加载超时后最多自动换线次数
  const FAIL_MEMO_TTL = 30 * 60e3; // 线路失败记忆有效期（30 分钟）

  /* ---------- 提示气泡 ---------- */
  function toast(msg, type) {
    const el = document.createElement('div');
    el.className = 'toast' + (type ? ' ' + type : '');
    el.textContent = msg;
    $('#toastBox').appendChild(el);
    setTimeout(() => {
      el.classList.add('hide');
      setTimeout(() => el.remove(), 350);
    }, 2400);
  }

  /* ---------- 状态 ---------- */
  let lines = LS.get(KEYS.lines, null);
  if (Array.isArray(lines))
    lines = lines.filter(
      (l) => l && typeof l.id === 'string' && typeof l.name === 'string' && typeof l.prefix === 'string'
    );
  if (!Array.isArray(lines) || !lines.length) lines = window.DEFAULT_LINES.map((l) => Object.assign({}, l));
  // 内容政策迁移：自动清掉「未被用户改动过」的除名默认线路（bdjx 播放页出现成人广告插页）
  if (window.REMOVED_DEFAULT_LINES) {
    const kept = lines.filter((l) => window.REMOVED_DEFAULT_LINES[l.id] !== l.prefix);
    if (kept.length && kept.length !== lines.length) {
      lines = kept;
      LS.set(KEYS.lines, lines);
    }
  }
  if (!lines.length) lines = window.DEFAULT_LINES.map((l) => Object.assign({}, l));
  // 默认线路版本升级：增量合并新增线路到存量设备（v2 = 2026-11-15 增补 HLS解析/FongMi）。
  // 存量设备升级前删掉的默认线会被补回一次；不想要的话在编辑器里再删一次即可。
  const LINES_VERSION = 2;
  if ((LS.get(KEYS.linesVer, 0) | 0) < LINES_VERSION) {
    let merged = false;
    window.DEFAULT_LINES.forEach((d) => {
      if (!lines.some((l) => l.id === d.id || l.prefix === d.prefix)) {
        lines.push(Object.assign({}, d));
        merged = true;
      }
    });
    LS.set(KEYS.linesVer, LINES_VERSION);
    if (merged) LS.set(KEYS.lines, lines);
  }
  // 老设备存档线路补上默认线的上游家族标记（换线同族降权用），幂等
  let famPatched = false;
  lines.forEach((l) => {
    if (!l.up) {
      const d = window.DEFAULT_LINES.find((x) => x.id === l.id || x.prefix === l.prefix);
      if (d && d.up) {
        l.up = d.up;
        famPatched = true;
      }
    }
  });
  if (famPatched) LS.set(KEYS.lines, lines);
  let activeLineId = LS.get(KEYS.active, null);
  if (!lines.some((l) => l.id === activeLineId)) activeLineId = lines[0].id;

  let autoSwitch = LS.get(KEYS.autoSwitch, false); // 超时自动换线开关
  let failMemo = LS.get(KEYS.failMemo, {}); // 线路近期失败记录：id -> 时间戳
  if (!failMemo || typeof failMemo !== 'object') failMemo = {};

  const saveLines = () => {
    LS.set(KEYS.lines, lines);
    LS.set(KEYS.active, activeLineId);
  };

  /* ---------- 线路状态（体检） ----------
   * 数据来源两路：
   * 1) tools/line_checker.py（Scrapling 深度体检）生成的 js/lines-status.js 快照
   * 2) 页面内「⚡ 体检」按钮的浏览器快速探测（no-cors，只能判断可达性）
   */
  let lineStatus = {}; // id -> { status, code, ms, title, note, checkedAt, source }
  let snapshotTime = null;
  let checking = false;

  const STATUS_META = {
    up: { cls: 'st-up', label: '站点可达' },
    blocked: { cls: 'st-blocked', label: '被拦' },
    down: { cls: 'st-down', label: '失效' },
    unknown: { cls: 'st-unknown', label: '未体检' },
  };

  const statusOf = (id) => lineStatus[id] || { status: 'unknown' };

  function applyStatus(id, rec) {
    lineStatus[id] = Object.assign({}, lineStatus[id], rec);
    renderLines();
    renderLineEditor();
    renderStatusSummary();
  }

  function applySnapshot(snapshot) {
    if (!snapshot || !snapshot.lines) return;
    snapshotTime = snapshot.checkedAt || null;
    Object.entries(snapshot.lines).forEach(([id, s]) => {
      // 网关是分钟级实时体检,优先级高于每日快照;已合并网关数据的线路不再被快照覆盖
      if (lineStatus[id] && lineStatus[id].source === 'gateway') return;
      lineStatus[id] = Object.assign({}, lineStatus[id], s, { source: 'tool' });
    });
    renderLines();
    renderLineEditor();
    renderStatusSummary();
  }

  function loadStatusSnapshot() {
    // 动态注入脚本：快照不存在时静默失败，file:// 与 http:// 下都可用
    const s = document.createElement('script');
    s.src = 'js/lines-status.js';
    s.onload = () => {
      if (window.LINES_STATUS) applySnapshot(window.LINES_STATUS);
    };
    s.onerror = () => {
      /* 无快照，仅剩浏览器快速体检 */
    };
    document.head.appendChild(s);
  }

  function originOf(prefix) {
    try {
      return new URL(prefix).origin + '/';
    } catch (e) {
      return null;
    }
  }

  function quickCheck() {
    if (checking) return;
    checking = true;
    const btn = $('#checkBtn');
    btn.textContent = '⏳ 体检中…';
    btn.disabled = true;
    let pending = lines.length;

    const settle = () => {
      renderLines();
      renderStatusSummary();
      if (--pending > 0) return;
      checking = false;
      btn.textContent = '⚡ 体检';
      btn.disabled = false;
      const up = lines.filter((l) => statusOf(l.id).status === 'up').length;
      toast('查完了：' + up + '/' + lines.length + ' 条通');
    };

    lines.forEach((line) => {
      const home = originOf(line.prefix);
      if (!home) {
        applyStatus(line.id, { status: 'down', note: '接口地址无效', source: 'browser' });
        settle();
        return;
      }
      const t0 = performance.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      // no-cors 模式：任何 HTTP 响应都算「可达」，网络层失败才算「不可达」（粗粒度）
      fetch(home, { mode: 'no-cors', cache: 'no-store', redirect: 'follow', signal: ctrl.signal })
        .then(() =>
          applyStatus(line.id, {
            status: 'up',
            ms: Math.round(performance.now() - t0),
            source: 'browser',
            note: '浏览器快速探测可达',
          })
        )
        .catch(() => applyStatus(line.id, { status: 'down', source: 'browser', note: '浏览器探测不可达' }))
        .finally(() => {
          clearTimeout(timer);
          settle();
        });
    });
  }

  let currentUrl = '',
    frameLoaded = false;
  let lineStats = LS.get('vvpro.confirmedStats', {});
  if (!lineStats || typeof lineStats !== 'object') lineStats = {};
  function renderStatusSummary() {
    const known = lines.filter((l) => statusOf(l.id).status !== 'unknown');
    const el = $('#statusSummary');
    el.hidden = !known.length;
    el.textContent =
      known.filter((l) => statusOf(l.id).status === 'up').length + '/' + lines.length + ' 站点可达';
    el.title =
      '入口体检不代表实际播放。最近快照：' +
      (snapshotTime ? new Date(snapshotTime).toLocaleString() : '无');
  }
  const GATEWAY = (window.GATEWAY && window.GATEWAY.enabled !== false && window.GATEWAY.base) || null;
  let gatewayOn = false;

  function gwFetch(path, opts) {
    opts = opts || {};
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeout || 3000);
    return fetch(
      GATEWAY + path,
      Object.assign({ cache: 'no-store' }, opts, { signal: ctrl.signal })
    ).finally(() => clearTimeout(timer));
  }

  function applyGatewayStatus(data) {
    if (!data || !data.lines) return;
    if (data.checkedAt) snapshotTime = data.checkedAt;
    Object.entries(data.lines).forEach(([id, s]) => {
      lineStatus[id] = Object.assign({}, lineStatus[id], s, { source: 'gateway' });
    });
    renderLines();
    renderLineEditor();
    renderStatusSummary();
  }

  function pingGateway() {
    if (!GATEWAY) return;
    gwFetch('/api/lines', { timeout: 1500 })
      .then((r) => r.json())
      .then((data) => {
        gatewayOn = true;
        applyGatewayStatus(data);
      })
      .catch(() => {
        gatewayOn = false;
      });
  }

  function reportGateway(lineId, ok, platform) {
    if (!$('#gateway').checked || !GATEWAY || !gatewayOn || !lineId) return;
    try {
      fetch(GATEWAY + '/api/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        keepalive: true,
        body: JSON.stringify({ lineId: lineId, ok: !!ok, platform: platform || '' }),
      }).catch(() => {
        /* 忽略 */
      });
    } catch (e) {
      /* 忽略 */
    }
  }

  async function gatewayPreflight(url, line) {
    // 只在首次播放(非自动换线链)时预检,且只探测当前这一条线路:
    // 视频地址不广播给其它站点。当前线明确挂了才用静态择线预切(8 秒盲等由兜底机制负责)。
    try {
      const res = await gwFetch(
        '/api/probe?url=' + encodeURIComponent(url) + '&line=' + encodeURIComponent(line.id),
        { timeout: 13000 }
      );
      const data = await res.json();
      const rec = data && data.line;
      if (!rec || rec.status !== 'down') return; // 活着/被拦/未知 → 不打扰
      if (frameLoaded || activeLineId !== line.id || !autoSwitch) return; // 已加载成功,别折腾
      if (currentUrl !== url) return; // 用户已换视频
      const target = nextHealthyLine(line.id, [line.id], true, platformOf(url));
      if (!target || target.id === activeLineId) return;
      activeLineId = target.id;
      saveLines();
      renderLines();
      toast('网关预检:「' + line.name + '」探测不通,已预切到「' + target.name + '」');
      play(url, { skipHistory: true, tried: [line.id] });
    } catch (e) {
      /* 网关不在或超时,静默 */
    }
  }

  /* ---------- 平台识别 ---------- */
  function detectPlatform(url) {
    let host;
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch (e) {
      return null;
    }
    return window.PLATFORMS.find((p) => p.hosts.some((h) => host === h || host.endsWith('.' + h)));
  }

  function platformOf(url) {
    const p = url ? detectPlatform(url) : null;
    return p ? p.name : null;
  }

  /* ---------- 链接处理 ---------- */
  // normalizeUrl 已移至 js/lib/core.js（单测同源）

  function buildParseUrl(line, url) {
    if (line.prefix.includes('{url}')) {
      return line.prefix.replace('{url}', encodeURIComponent(url));
    }
    return line.prefix + encodeURIComponent(url);
  }

  /* ---------- 线路渲染 ---------- */
  function renderLines() {
    renderStatusSummary();
    const list = $('#lineList');
    list.innerHTML = '';
    lines.forEach((line, i) => {
      const st = statusOf(line.id);
      const meta = STATUS_META[st.status] || STATUS_META.unknown;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className =
        'line-chip' +
        (line.id === activeLineId ? ' active' : '') +
        (st.status === 'down' ? ' chip-down' : '');

      const dot = document.createElement('span');
      dot.className = 'st-dot ' + meta.cls;
      dot.title = meta.label;

      btn.append(dot, document.createTextNode(line.name));
      const bits = [
        line.prefix + '{视频地址}',
        '状态：' + meta.label + (st.note ? '（' + st.note + '）' : ''),
      ];
      if (st.ms) bits.push('延迟：' + st.ms + 'ms');
      // 口径如实命名：确认播放 =「用户确认率」，不是「能播出画面」；👎 黑屏反馈以 bad 单列计权
      const fmtStat = (rec, label) => {
        if (!rec) return null;
        const bad = rec.bad || 0;
        const total = (rec.ok || 0) + (rec.fail || 0);
        if (!total) return null;
        return (
          label +
          Math.round(((rec.ok || 0) / total) * 100) +
          '%（' +
          (rec.ok || 0) +
          '/' +
          total +
          (bad ? '，含 👎×' + bad : '') +
          '）'
        );
      };
      const gBit = fmtStat((lineStats[line.id] || {}).all, '用户确认率：');
      if (gBit) bits.push(gBit);
      const platform = platformOf(currentUrl);
      if (platform) {
        const pRec = (lineStats[line.id] || {})[platform];
        if (pRec && (pRec.ok || 0) + (pRec.fail || 0) >= 3) {
          const pBit = fmtStat(pRec, platform + '确认率：');
          if (pBit) bits.push(pBit);
        }
      }
      if (i < 9) bits.push('Alt+' + (i + 1));
      btn.title = bits.join('\n');
      btn.addEventListener('click', () => selectLine(line.id));
      list.appendChild(btn);
    });
  }

  let explicitLine = false;
  function selectLine(id) {
    explicitLine = true;
    if (activeLineId === id) return;
    activeLineId = id;
    saveLines();
    renderLines();
    const line = lines.find((l) => l.id === activeLineId);
    const st = statusOf(id);
    if (st.status === 'down') toast('提醒：该线路体检显示已失效', 'error');
    else if (st.status === 'blocked') toast('提醒：该线路可能被人机验证拦截', 'error');
    else toast('已切换线路：' + line.name);
    // 播放器开着时，自动用新线路重载当前视频，方便换线重试
    if (currentUrl && session?.lineId) play(currentUrl, { skipHistory: true });
  }

  /* ---------- 智能换线 ---------- */
  /* 失败记忆：线路加载超时后短期记一笔，智能换线先绕开它 */
  function markFail(lineId) {
    failMemo[lineId] = Date.now();
    LS.set(KEYS.failMemo, failMemo);
  }

  function clearFail(lineId) {
    if (lineId in failMemo) {
      delete failMemo[lineId];
      LS.set(KEYS.failMemo, failMemo);
    }
  }

  function pruneFailMemo() {
    const now = Date.now();
    Object.keys(failMemo).forEach((id) => {
      if (now - failMemo[id] > FAIL_MEMO_TTL) clearFail(id);
    });
  }

  function recentlyFailed(id) {
    const ts = failMemo[id];
    return !!ts && Date.now() - ts < FAIL_MEMO_TTL;
  }

  /* ---------- 线路质量统计（本地长期学习，带平台维度） ----------
   * 确认播放 / 超时 / 手动反馈都会累计；智能换线在体检可用的线路里优先选成功率高的。
   * 平台维度：确认播放但黑屏/解析失败只有 👎 能捕捉——那才是「这条线配不配这个平台」的
   * 关键信号；超时更多代表线路挂了，全局和平台各记一笔即可。
   */
  function bumpStat(lineId, kind, platform, opts) {
    if (!lineId) return;
    // 👎 手动反馈（黑屏/画面有问题）是最有信息量的信号：一次顶两笔（fail + 独立 bad 惩罚计数）
    const bad = !!(opts && opts.bad);
    const rec = lineStats[lineId] || { all: { ok: 0, fail: 0 } };
    if (!rec.all) rec.all = { ok: 0, fail: 0 };
    rec.all[kind]++;
    if (bad) rec.all.bad = (rec.all.bad || 0) + 1;
    if (platform) {
      if (!rec[platform]) rec[platform] = { ok: 0, fail: 0 };
      rec[platform][kind]++;
      if (bad) rec[platform].bad = (rec[platform].bad || 0) + 1;
    }
    lineStats[lineId] = rec;
    LS.set(KEYS.lineStats, lineStats);
  }

  function scoreOf(lineId, platform) {
    const rec = lineStats[lineId];
    if (!rec) return null;
    // 排序权重：ok / (ok + fail + bad)，👎 每次额外记一笔惩罚
    const calc = (d) => {
      if (!d) return null;
      const bad = d.bad || 0;
      const total = (d.ok || 0) + (d.fail || 0) + bad;
      return total ? (d.ok || 0) / total : null;
    };
    // 平台样本足够（>=3，bad 计入样本）时优先用平台维度，样本不足退回全局
    if (platform && rec[platform]) {
      const p = rec[platform];
      const t = (p.ok || 0) + (p.fail || 0) + (p.bad || 0);
      if (t >= 3) return calc(p);
    }
    return calc(rec.all);
  }

  function pruneLineStats() {
    let dirty = false;
    Object.keys(lineStats).forEach((id) => {
      if (!lines.some((l) => l.id === id)) {
        delete lineStats[id];
        dirty = true;
      }
    });
    if (dirty) LS.set(KEYS.lineStats, lineStats);
  }

  function nextHealthyLine(fromId, excludeIds, avoidDown, platform) {
    // 分层择线 + 同上游家族降权的纯逻辑在 js/lib/core.js（单测同源），这里只注入本地状态
    return window.VVPRO_CORE.nextHealthyLine(lines, fromId, excludeIds, avoidDown, platform, {
      statusOf: statusOf,
      recentlyFailed: recentlyFailed,
      scoreOf: scoreOf,
    });
  }

  function switchLine() {
    if (lines.length < 2) {
      toast('只有一条线路，无法换线', 'error');
      return;
    }
    const target = nextHealthyLine(activeLineId, [activeLineId], true, platformOf(currentUrl));
    if (!target || target.id === activeLineId) {
      toast('没有其他线路可换', 'error');
      return;
    }
    activeLineId = target.id;
    saveLines();
    renderLines();
    toast('已换到线路：' + target.name);
    if (currentUrl) play(currentUrl, { skipHistory: true });
  }

  function renderAutoSwitch() {
    $('#autoSwitchBtn').textContent = autoSwitch ? '自动换线 · 开' : '自动换线 · 关';
    $('#autoSwitchBtn').classList.toggle('on', autoSwitch);
  }

  /* ---------- 线路管理 ---------- */
  function renderLineEditor() {
    const ul = $('#lineEditorList');
    ul.innerHTML = '';
    lines.forEach((line, i) => {
      const li = document.createElement('li');
      li.className = 'line-editor-item';

      const st = statusOf(line.id);
      const meta = STATUS_META[st.status] || STATUS_META.unknown;
      const dot = document.createElement('span');
      dot.className = 'st-dot ' + meta.cls;
      dot.title = meta.label + (st.note ? '（' + st.note + '）' : '');

      const nameI = document.createElement('input');
      nameI.type = 'text';
      nameI.value = line.name;
      nameI.placeholder = '线路名称';
      nameI.title = '线路名称';

      const prefixI = document.createElement('input');
      prefixI.type = 'text';
      prefixI.value = line.prefix;
      prefixI.placeholder = 'https://接口地址/?url= 或含 {url} 占位符';
      prefixI.title = '接口地址';

      const commit = () => {
        const name = nameI.value.trim();
        const prefix = prefixI.value.trim();
        if (name) line.name = name;
        if (prefix && !/^https?:\/\//i.test(prefix)) {
          toast('接口地址需以 http(s):// 开头', 'error');
          prefixI.value = line.prefix;
        } else if (prefix && prefixPointsAtSelf(prefix)) {
          // 指向本站自身的接口地址会让同源文档进 allow-same-origin 沙箱,构成逃逸路径
          toast('接口地址不能指向本站自身', 'error');
          prefixI.value = line.prefix;
        } else if (prefix) {
          line.prefix = prefix;
        }
        saveLines();
        renderLines();
      };
      nameI.addEventListener('change', commit);
      prefixI.addEventListener('change', commit);

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn ghost small';
      del.textContent = '删除';
      del.addEventListener('click', () => {
        if (lines.length <= 1) {
          toast('至少需要保留一条线路', 'error');
          return;
        }
        lines = lines.filter((l) => l.id !== line.id);
        if (!lines.some((l) => l.id === activeLineId)) activeLineId = lines[0].id;
        saveLines();
        renderLines();
        renderLineEditor();
        toast('线路已删除');
      });

      // 排序：↑↓ 调整顺序，决定 Alt+1~9 与智能换线的优先级
      const move = (dir) => {
        const j = i + dir;
        if (j < 0 || j >= lines.length) return;
        const tmp = lines[i];
        lines[i] = lines[j];
        lines[j] = tmp;
        saveLines();
        renderLines();
        renderLineEditor();
      };
      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'btn ghost small';
      upBtn.textContent = '↑';
      upBtn.title = '上移（排得越靠前，换线优先级越高）';
      upBtn.disabled = i === 0;
      upBtn.addEventListener('click', () => move(-1));
      const downBtn = document.createElement('button');
      downBtn.type = 'button';
      downBtn.className = 'btn ghost small';
      downBtn.textContent = '↓';
      downBtn.title = '下移';
      downBtn.disabled = i === lines.length - 1;
      downBtn.addEventListener('click', () => move(1));

      li.append(dot, nameI, prefixI, upBtn, downBtn, del);
      ul.appendChild(li);
    });
  }
  let parseModeOn = LS.get(KEYS.parseMode, false);
  function renderParseMode() {
    $('#parseSection').hidden = !parseModeOn;
    const btn = $('#parseModeBtn');
    btn.textContent = parseModeOn ? '收起线路  ︿' : '解析线路  ﹀';
    btn.classList.toggle('on', parseModeOn);
    btn.setAttribute('aria-expanded', String(parseModeOn));
  }
  function setParseMode(on) {
    parseModeOn = !!on;
    LS.set(KEYS.parseMode, parseModeOn);
    renderParseMode();
    if (parseModeOn) renderLines();
  }

  $('#resetLinesBtn').addEventListener('click', () => {
    lines = window.DEFAULT_LINES.map((l) => Object.assign({}, l));
    activeLineId = lines[0].id;
    saveLines();
    renderLines();
    renderLineEditor();
    toast('已恢复默认线路');
  });

  // 接口地址是否指向本站自身(相对地址同样视作指向本站)——用于堵同源沙箱逃逸
  function prefixPointsAtSelf(prefix) {
    try {
      return new URL(prefix, location.href).origin === location.origin;
    } catch (e) {
      return false;
    }
  }

  $('#addLineForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('#newLineName').value.trim();
    const prefix = $('#newLinePrefix').value.trim();
    if (!name || !prefix) return;
    if (!/^https?:\/\//i.test(prefix)) {
      toast('接口地址需以 http(s):// 开头', 'error');
      return;
    }
    if (prefixPointsAtSelf(prefix)) {
      toast('接口地址不能指向本站自身', 'error');
      return;
    }
    lines.push({ id: 'custom-' + Date.now(), name: name, prefix: prefix });
    saveLines();
    renderLines();
    renderLineEditor();
    $('#newLineName').value = '';
    $('#newLinePrefix').value = '';
    toast('线路「' + name + '」已添加');
  });

  const lib = window.VideoLibrary;
  const catalog = window.Catalog;
  const input = $('#cloudInput');
  const libraryKey = 'vvpro.library.v2';
  let library;
  try {
    library = lib.read(LS.get(libraryKey, null), LS.get(KEYS.history, []));
  } catch {
    library = lib.read(null, LS.get(KEYS.history, []));
    toast('片库格式异常，请从备份恢复', 'error');
  }
  let session = null,
    view = 'home',
    lastSearch = '',
    requestId = 0,
    pendingLine,
    accepted = false;
  const el = (tag, text, cls) => {
    const n = document.createElement(tag);
    if (text) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  };
  function button(label, fn, cls) {
    const btn = el('button', label, cls);
    btn.type = 'button';
    btn.onclick = fn;
    return btn;
  }
  const titleOf = (x) => x.title || new URL(x.url).hostname;
  function poster(x) {
    const art = el('div', null, 'poster');
    art.style.setProperty(
      '--tone',
      ((x.name || titleOf(x)).split('').reduce((a, c) => a + c.charCodeAt(0), 0) % 160) - 70 + 'deg'
    );
    if (lib.valid(x.pic)) {
      const img = el('img');
      img.loading = 'lazy';
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      img.onerror = () => img.remove();
      img.src = x.pic;
      art.append(img);
    }
    return art;
  }

  // One atomic snapshot. Only recent history is capped; favorites and follows have independent keys.
  function persist() {
    try {
      localStorage.setItem(libraryKey, JSON.stringify(library));
      localStorage.removeItem(KEYS.history);
    } catch {
      try {
        localStorage.removeItem('vvpro.cloudCache');
        localStorage.setItem(libraryKey, JSON.stringify(library));
      } catch {
        toast('浏览器存储空间不足，请导出片库备份', 'error');
      }
    }
  }
  function has(list, item, key = 'url') {
    return library[list].some((x) => x[key] === item[key]);
  }
  function toggle(list, item, key = 'url') {
    if (has(list, item, key)) library[list] = library[list].filter((x) => x[key] !== item[key]);
    else library[list].unshift({ ...item });
    persist();
    renderHistory();
    updateButtons();
  }
  function record(s) {
    if (s.file || !$('#remember').checked) return;
    const item = { ...s.item, time: Date.now() };
    const updating = library.history[0]?.url === item.url && library.history[0].duration === item.duration;
    library.history = [item, ...library.history.filter((x) => x.url !== item.url)].slice(0, 50);
    for (const [list, key] of [
      ['favorites', 'url'],
      ['following', 'series'],
    ]) {
      if (has(list, item, key))
        library[list] = [item, ...library[list].filter((x) => x[key] !== item[key])];
    }
    persist();
    if (!updating) renderHistory();
    else if (item.duration) {
      const card = [...$('#historyList').querySelectorAll('.entry')].find((b) => b.title === item.url);
      if (card) {
        card.querySelector('.stamp').textContent = progressLabel(item);
        const bar = card.querySelector('i');
        if (bar) bar.style.width = Math.min(100, (item.position / item.duration) * 100) + '%';
      }
    }
  }
  function updateButtons() {
    if (!session) return;
    $('#saveBtn').textContent = has('favorites', session.item) ? '★ 已收藏' : '☆ 收藏';
    $('#followBtn').textContent = has('following', session.item, 'series') ? '已追剧' : '＋ 追剧';
  }
  const progressLabel = (x) =>
    x.ended
      ? '已看完'
      : x.duration
        ? lib.clock(x.position) + ' / ' + lib.clock(x.duration)
        : x.platform || '播放页';
  function renderHistory() {
    const home = view === 'home';
    const items = library[home ? 'history' : view === 'series' ? 'following' : view];
    const q = $('#historySearch').value.trim().toLowerCase();
    const filtered = items.filter((x) =>
      [x.url, x.platform, x.name, x.title].join(' ').toLowerCase().includes(q)
    );
    const rows = home ? filtered.slice(0, 5) : filtered;
    const labels = { home: '继续观看', history: '观看历史', favorites: '我的收藏', series: '我的追剧' };
    $('#shelfTitle').textContent = labels[view];
    $('#count').textContent = home ? '' : String(filtered.length);
    $('#historyToolbar').hidden = home || !items.length;
    $('#allBtn').hidden = !home || !items.length;
    $('#clearHistoryBtn').hidden = view !== 'history';
    $('#historyEmpty').hidden = !!rows.length;
    $('#historyEmpty h3').textContent = q
      ? '没有匹配的记录'
      : {
          home: '从第一部影片开始',
          history: '还没有观看记录',
          favorites: '还没有收藏',
          series: '还没有追剧',
        }[view];
    $('#historyEmpty p').textContent = q
      ? '换个关键词试试'
      : {
          home: '播放过的影片会出现在这里，随时回来接着看。',
          history: '历史仅保存在当前浏览器。',
          favorites: '在播放器中点「收藏」，清空历史也会保留。',
          series: '打开剧集后点「追剧」，下次从上次观看的那一集开始。',
        }[view];
    $('#emptyBtn').textContent = q ? '重置筛选' : '去搜索 ↗';
    const list = $('#historyList');
    list.replaceChildren();
    for (const x of rows) {
      const tile = el('article');
      const open = button('', () => replay(library.history.find((h) => h.url === x.url) || x), 'entry');
      const art = poster(x);
      const played = x.duration > 0;
      art.append(el('span', progressLabel(x), 'stamp'));
      if (played) {
        const bar = el('i');
        bar.style.width = Math.min(100, (x.position / x.duration) * 100) + '%';
        art.append(bar);
      }
      open.title = x.url;
      open.append(
        art,
        el('strong', titleOf(x)),
        el('small', new Date(x.time).toLocaleDateString() + ' · ' + (x.lineId ? '线路解析' : '直连播放'))
      );
      const fav = button(
        has('favorites', x) ? '★' : '☆',
        () => toggle('favorites', library.history.find((h) => h.url === x.url) || x),
        'star'
      );
      fav.title = has('favorites', x) ? '取消收藏' : '收藏';
      tile.append(open, fav);
      if (view === 'series')
        tile.append(button('取消追剧', () => toggle('following', x, 'series'), 'remove'));
      if (view === 'history') tile.append(button('删除', () => toggle('history', x), 'remove'));
      list.append(tile);
    }
  }
  function browse(next) {
    closePlayer();
    dismissSearch();
    view = next;
    $('#home').hidden = view !== 'home';
    $('#historySearch').value = '';
    for (const b of document.querySelectorAll('nav button'))
      b.setAttribute('aria-current', String(b.dataset.view === view));
    renderHistory();
    window.scrollTo(0, 0);
  }
  function replay(item) {
    closePlayer();
    if (item.series && item.name) {
      const [src, ...rest] = item.series.split(':');
      openDetail({ src, id: rest.join(':'), name: item.name, pic: item.pic }, item);
    } else play(item.url, { item });
  }
  function dismissSearch() {
    requestId++;
    catalog.cancel();
    $('#searchPanel').hidden = true;
  }
  function results(heading) {
    $('#home').hidden = false;
    $('#searchPanel').hidden = false;
    $('#searchPanelTitle').textContent = heading;
    const box = $('#searchPanelBody');
    box.replaceChildren();
    return box;
  }
  function search(q, refresh = false) {
    lastSearch = q;
    const id = ++requestId;
    results('正在搜索「' + q + '」…');
    catalog.search(q, ({ items, pending, failed, total, cached }) => {
      if (id !== requestId) return;
      const box = results('「' + q + '」 ' + items.length + ' 个结果');
      const state = el('div', null, 'row hint');
      state.append(
        el(
          'span',
          cached
            ? '最近搜索 · 本地缓存'
            : pending
              ? '还有 ' + pending + ' 个来源正在搜索…'
              : failed === total
                ? '所有来源均连接失败，请检查网络后重试。'
                : failed
                  ? '有 ' + failed + ' 个来源未响应，结果可能不完整。'
                  : items.length
                    ? '已完成全部来源搜索'
                    : '没有找到相关影片，试试其他片名。'
        )
      );
      if (!pending) state.append(button(failed ? '重试' : '刷新', () => search(q, true)));
      box.append(state);
      const grid = el('div', null, 'cand-grid');
      for (const c of items) {
        const card = button('', () => openDetail(c), 'cand-card');
        const art = poster(c);
        art.append(el('span', window.CLOUD.SOURCES.find((x) => x.id === c.src)?.name || '片库', 'stamp'));
        card.append(art, el('strong', c.name));
        grid.append(card);
      }
      box.append(grid);
    });
  }
  async function openDetail(c, item, refresh = false) {
    const id = ++requestId;
    results('正在读取「' + c.name + '」…');
    const back = () => (lastSearch ? search(lastSearch) : browse(view));
    try {
      const { episodes } = await catalog.detail(c, refresh);
      if (id !== requestId) return;
      if (!episodes.length) throw Error();
      const show = { c, episodes };
      if (item) {
        const i = episodes.findIndex(
          (ep) => ep.url === item.url || c.name + ' · ' + ep.name === item.title
        );
        if (i >= 0) {
          episode(show, i, item);
          return;
        }
      }
      const box = results(c.name + ' · ' + episodes.length + ' 集');
      box.append(button('← 返回', back), episodeGrid(show, -1));
    } catch {
      if (id !== requestId) return;
      const box = results('暂时无法获取剧集');
      box.append(
        button('← 返回', back),
        button('重试', () => openDetail(c, item, true))
      );
      if (item) box.append(button('打开上次地址', () => play(item.url, { item })));
    }
  }
  function episodeGrid(show, index) {
    const grid = el('div', null, 'ep-grid');
    show.episodes.forEach((ep, i) =>
      grid.append(
        button(
          ep.name || '第 ' + (i + 1) + ' 集',
          () => episode(show, i),
          i === index ? 'ep-btn on' : 'ep-btn'
        )
      )
    );
    return grid;
  }
  function episode(show, index, old) {
    const ep = show.episodes[index],
      c = show.c;
    if (!ep) return;
    const item = {
      ...old,
      name: c.name,
      series: catalog.keyOf(c),
      pic: c.pic,
      title: c.name + ' · ' + ep.name,
    };
    play(ep.url, { show, index, item });
  }

  // Replace the iframe on every attempt. Events from stale documents never update this session.
  function closePlayer() {
    if (!session) return;
    clearTimeout(session.timer);
    session = null;
    currentUrl = '';
    frameLoaded = false;
    const idle = $('#player').cloneNode(false);
    idle.removeAttribute('src');
    idle.removeAttribute('srcdoc');
    $('#player').replaceWith(idle);
    $('#playerSection').hidden = true;
    $('#home').hidden = view !== 'home';
    document.body.classList.remove('watching');
    renderHistory();
  }
  function play(raw, opts = {}) {
    if (opts.skipHistory && session) opts = { ...session.opts, ...opts, item: session.item };
    const file = opts.file;
    const url = file ? '' : normalizeUrl(raw);
    if (!file && !lib.valid(url)) return toast('请输入有效的 HTTP 或 HTTPS 链接', 'error');
    const own = !!file || lib.direct(url);
    if (!own && !accepted) {
      pendingLine = () => play(raw, opts);
      $('#allowSwitch').checked = autoSwitch;
      $('#risk').showModal();
      return;
    }
    const prev = library.history.find((x) => x.url === url);
    const base = { ...(prev || {}), ...opts.item };
    if (
      !explicitLine &&
      !opts.skipHistory &&
      base.lineId &&
      lines.some((l) => l.id === base.lineId) &&
      !recentlyFailed(base.lineId)
    ) {
      activeLineId = base.lineId;
      saveLines();
      renderLines();
    }
    const line = lines.find((x) => x.id === activeLineId);
    if (!own && !line) return toast('请先选择线路');
    const resume = opts.start ?? (base.ended ? 0 : base.position || 0);
    const item = file
      ? { title: file.name }
      : lib.clean({
          ...base,
          url,
          position: resume,
          lineId: own ? '' : line.id,
          platform: platformOf(url) || (own ? '直连' : '播放页'),
        });
    const target = own
      ? 'player.html?src=' + encodeURIComponent(url) + '&t=' + resume + (file ? '&file=1' : '')
      : buildParseUrl(line, url);
    if (!own && (!lib.valid(target) || prefixPointsAtSelf(target))) return toast('请检查线路地址', 'error');
    dismissSearch();
    if (session) clearTimeout(session.timer);
    if (!own) explicitLine = false;
    const s = (session = {
      file,
      item,
      opts,
      own,
      lineId: item.lineId,
      show: opts.show,
      index: opts.index,
    });
    currentUrl = url;
    frameLoaded = false;
    $('#home').hidden = true;
    $('#playerSection').hidden = false;
    document.body.classList.add('watching');
    $('#nowPlaying').textContent = titleOf(item);
    $('#saveBtn').hidden = $('#shareBtn').hidden = $('#newTabBtn').hidden = !!file;
    $('#playSourceBadge').textContent = file ? '本地' : own ? '直连' : line.name;
    $('#lineActions').hidden = own;
    if (!own) {
      $('#liveLine').replaceChildren(
        ...lines.map((l) => new Option(l.name, l.id, false, l.id === line.id))
      );
      $('#liveLine').onchange = (e) => selectLine(e.target.value);
    }
    $('#goodLineBtn').disabled = true;
    $('#badLineBtn').disabled = false;
    $('#playStatus').textContent = '正在加载…';
    $('#playTip').textContent = own
      ? '点击画面后按空格暂停，← / → 快进快退 10 秒。手机可左右轻扫。'
      : '第三方页面无法读取真实进度。看到画面后可确认能播，请勿点击广告、付款或下载。';
    $('#episodes').hidden = !s.show;
    if (s.show) {
      $('#episodeGrid').replaceWith(episodeGrid(s.show, s.index));
      $('#episodes .ep-grid').id = 'episodeGrid';
      $('#nextBtn').disabled = s.index + 1 >= s.show.episodes.length;
    }
    updateButtons();
    $('#playerLoading').hidden = false;
    $('#loadingSwitchBtn').hidden = true;
    $('#loadingMsg').textContent = '正在加载…';
    const frame = $('#player').cloneNode(false);
    frame.sandbox = own ? 'allow-scripts' : 'allow-scripts allow-same-origin';
    frame.onload = () => {
      if (session !== s) return;
      frame.onload = null;
      frameLoaded = true;
      clearTimeout(s.timer);
      $('#playerLoading').hidden = true;
      if (file) frame.contentWindow.postMessage({ localVideo: file }, '*');
      if (!own) {
        $('#playStatus').textContent = '页面已加载 · 播放待确认';
        $('#goodLineBtn').disabled = false;
      }
    };
    frame.removeAttribute('src');
    frame.removeAttribute('srcdoc');
    if (file || (own && location.protocol === 'file:'))
      frame.srcdoc = window.localPlayerDocument(new URL(target, location.href).search);
    else frame.src = target;
    $('#player').replaceWith(frame);
    $('#newTabBtn').onclick = () => window.open(target, '_blank', 'noopener,noreferrer');
    s.timer = setTimeout(() => {
      if (session !== s || frameLoaded) return;
      $('#loadingMsg').textContent = '加载超时，请重试';
      if (own) return;
      markFail(line.id);
      bumpStat(line.id, 'fail', platformOf(url));
      reportGateway(line.id, false, platformOf(url));
      const tried = opts.tried || [];
      if (autoSwitch && tried.length < AUTO_SWITCH_MAX) {
        const next = nextHealthyLine(line.id, [...tried, line.id], true, platformOf(url));
        if (next) {
          activeLineId = next.id;
          saveLines();
          renderLines();
          play(url, { skipHistory: true, tried: [...tried, line.id] });
          return;
        }
      }
      $('#loadingSwitchBtn').hidden = false;
    }, 8000);
    if (!own && gatewayOn && autoSwitch && !opts.tried) gatewayPreflight(url, line);
    if (!own) record(s);
    window.scrollTo(0, 0);
  }
  window.addEventListener('message', (e) => {
    const s = session,
      d = e.data;
    if (
      !s?.own ||
      e.source !== $('#player').contentWindow ||
      e.origin !== 'null' ||
      d?.type !== 'vvpro:media'
    )
      return;
    if (typeof d.status === 'string') $('#playStatus').textContent = d.status.slice(0, 95);
    if (!['position', 'ended', 'playing'].includes(d.event)) return;
    const duration = Number.isFinite(d.duration) ? Math.max(0, d.duration) : 0;
    s.item.duration = duration;
    s.item.position = Number.isFinite(d.position) ? Math.min(duration, Math.max(0, d.position)) : 0;
    s.item.ended = d.event === 'ended';
    record(s);
    if (s.item.ended && s.show && $('#autoNext').checked) episode(s.show, s.index + 1);
  });
  function confirmLine(ok) {
    const s = session;
    if (!s?.lineId) return;
    const id = s.lineId,
      plat = platformOf(currentUrl);
    if (ok) clearFail(id);
    else markFail(id);
    bumpStat(id, ok ? 'ok' : 'fail', plat, { bad: !ok });
    reportGateway(id, ok, plat);
    renderLines();
    $('#goodLineBtn').disabled = true;
    if (ok) $('#playStatus').textContent = '已确认能播';
    else {
      $('#badLineBtn').disabled = true;
      switchLine();
    }
  }
  function transfer() {
    if (!currentUrl || !session) return;
    const site = new URL('./', location.href);
    const local = site.protocol === 'file:' || /^(127\.0\.0\.1|localhost|\[::1\])$/.test(site.hostname);
    if (local) return toast('请在手机可访问的站点上使用扫码接续');
    const t = Math.floor(session.item.position || 0);
    site.hash = new URLSearchParams({ url: currentUrl, t }).toString();
    const box = $('#code');
    box.replaceChildren();
    try {
      const qr = new LocalQR(0, 1);
      qr.addData(site.href);
      qr.make();
      const size = qr.getModuleCount();
      const canvas = el('canvas');
      canvas.width = canvas.height = (size + 8) * 6;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = 'black';
      for (let i = 0; i < size; i++)
        for (let j = 0; j < size; j++) {
          if (qr.isDark(i, j)) ctx.fillRect((j + 4) * 6, (i + 4) * 6, 6, 6);
        }
      box.append(canvas);
    } catch {
      box.textContent = '地址过长或二维码不可用，请复制链接。';
    }
    $('#shareLink').value = site.href;
    $('#handoff').textContent = t ? '从 ' + lib.clock(t) + ' 接着看' : '在另一台设备打开当前视频';
    $('#transfer').showModal();
  }
  $('#shareBtn').onclick = transfer;
  $('#copyBtn').onclick = async () => {
    try {
      await navigator.clipboard.writeText($('#shareLink').value);
      $('#copyBtn').textContent = '已复制';
    } catch {
      $('#shareLink').select();
      $('#copyBtn').textContent = '请手动复制';
    }
  };
  $('#transfer').onclose = () => {
    $('#copyBtn').textContent = '复制链接';
    $('#code').replaceChildren();
    $('#shareLink').value = '';
  };
  $('#toolsBtn').onclick = () => $('#settings').showModal();
  for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close();
  for (const b of document.querySelectorAll('[data-view]')) b.onclick = () => browse(b.dataset.view);
  $('#emptyBtn').onclick = () => {
    if ($('#historySearch').value) {
      $('#historySearch').value = '';
      renderHistory();
    } else {
      browse('home');
      input.focus();
    }
  };
  $('#remember').checked = LS.get('vvpro.remember', true);
  $('#remember').onchange = (e) => LS.set('vvpro.remember', e.target.checked);
  $('#gateway').checked = LS.get('vvpro.gateway', false);
  $('#gateway').onchange = (e) => {
    LS.set('vvpro.gateway', e.target.checked);
    if (e.target.checked) pingGateway();
    else gatewayOn = false;
  };
  $('#flushBtn').onclick = () => {
    dismissSearch();
    catalog.clear();
    $('#settings').close();
    toast('搜索缓存已清除');
  };
  $('#exportBtn').onclick = () => {
    const a = el('a');
    a.href = URL.createObjectURL(
      new Blob([JSON.stringify({ version: 2, ...library })], { type: 'application/json' })
    );
    a.download = 'vip-video-library.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  $('#importBtn').onclick = () => $('#importFile').click();
  $('#importFile').onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      if (file.size > 4 * 1024 * 1024) throw Error();
      const raw = JSON.parse(await file.text());
      if (raw?.version !== 2) throw Error();
      const data = lib.read(raw);
      library.history = lib.merge(library.history, data.history, 'url', 50);
      library.favorites = lib.merge(library.favorites, data.favorites);
      library.following = lib.merge(library.following, data.following, 'series');
      persist();
      renderHistory();
      updateButtons();
      toast('已合并片库');
    } catch {
      toast('请选择有效的 2.0 备份文件（4 MB 以内）', 'error');
    }
    $('#settings').close();
  };
  $('#clearHistoryBtn').onclick = () => {
    if (confirm('清空观看历史？收藏和追剧会保留。')) {
      library.history = [];
      persist();
      $('#historySearch').value = '';
      renderHistory();
    }
  };
  $('#historySearch').oninput = renderHistory;
  $('#autoNext').checked = LS.get('vvpro.autoNext', true);
  $('#autoNext').onchange = (e) => LS.set('vvpro.autoNext', e.target.checked);
  $('#nextBtn').onclick = () => episode(session.show, session.index + 1);
  $('#saveBtn').onclick = () => toggle('favorites', session.item);
  $('#followBtn').onclick = () => toggle('following', session.item, 'series');
  $('#goodLineBtn').onclick = () => confirmLine(true);
  $('#badLineBtn').onclick = () => confirmLine(false);
  $('#switchLineBtn').onclick = $('#loadingSwitchBtn').onclick = switchLine;
  $('#closePlayerBtn').onclick = closePlayer;
  $('#reloadBtn').onclick = () =>
    play(currentUrl, { skipHistory: true, tried: undefined, start: session.item.position || 0 });
  $('#autoSwitchBtn').onclick = () => {
    autoSwitch = !autoSwitch;
    LS.set(KEYS.autoSwitch, autoSwitch);
    renderAutoSwitch();
  };
  $('#acceptRisk').onclick = () => {
    accepted = true;
    autoSwitch = $('#allowSwitch').checked;
    LS.set(KEYS.autoSwitch, autoSwitch);
    renderAutoSwitch();
    $('#risk').close();
    pendingLine?.();
    pendingLine = null;
  };
  $('#risk').onclose = () => {
    pendingLine = null;
  };
  $('#localBtn').onclick = () => $('#localFile').click();
  $('#localFile').onchange = (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) play('', { file });
  };
  $('#searchPanelClose').onclick = () => {
    dismissSearch();
    $('#home').hidden = view !== 'home';
  };
  $('#parseModeBtn').onclick = () => setParseMode(!parseModeOn);
  $('#manageBtn').onclick = () => {
    const p = $('#linePanel');
    p.hidden = !p.hidden;
    if (!p.hidden) renderLineEditor();
  };
  $('#checkBtn').onclick = quickCheck;
  $('#searchForm').onsubmit = (e) => {
    e.preventDefault();
    const q = input.value.trim();
    if (!q) return;
    if (normalizeUrl(q)) play(q);
    else if (/^[a-z]+:\/\//i.test(q)) toast('请使用 HTTP 或 HTTPS 链接', 'error');
    else search(q);
  };
  input.oninput = () => {
    const url = normalizeUrl(input.value);
    $('#cloudSearchBtn').textContent = url ? (lib.direct(url) ? '播放' : '解析') : '搜索';
    if (!$('#searchPanel').hidden) dismissSearch();
  };
  $('#pasteBtn').onclick = async () => {
    try {
      input.value = await navigator.clipboard.readText();
      input.oninput();
    } catch {
      toast('无法访问剪贴板，请手动粘贴');
    }
    input.focus();
  };
  document.addEventListener('keydown', (e) => {
    if (e.isComposing || document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape') {
      if (session) closePlayer();
      else if (!$('#searchPanel').hidden) dismissSearch();
      else if (!$('#linePanel').hidden) $('#linePanel').hidden = true;
      else if (e.target === input) {
        input.value = '';
        input.oninput();
      }
    }
    if (/INPUT|TEXTAREA/.test(e.target.tagName)) return;
    if (e.altKey && /^[1-9]$/.test(e.key) && (session?.lineId || parseModeOn)) {
      const l = lines[Number(e.key) - 1];
      if (l) {
        selectLine(l.id);
        e.preventDefault();
      }
    }
  });
  pruneFailMemo();
  pruneLineStats();
  renderAutoSwitch();
  renderParseMode();
  renderLines();
  browse('home');
  loadStatusSnapshot();
  if ($('#gateway').checked) pingGateway();
  setInterval(() => {
    if ($('#gateway').checked) pingGateway();
  }, 60000);
  if (location.protocol !== 'file:' && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    $('#installBtn').hidden = false;
    $('#installBtn').onclick = async () => {
      await e.prompt();
      $('#installBtn').hidden = true;
    };
  });
  const fragment = new URLSearchParams(location.hash.slice(1));
  const shared = fragment.get('url') || new URLSearchParams(location.search).get('url');
  if (shared && lib.valid(shared)) {
    // Consume the handoff once. Reloading must not replay it over a restored library.
    if (location.protocol !== 'file:') {
      const clean = new URL(location.href);
      clean.searchParams.delete('url');
      if (fragment.has('url')) clean.hash = '';
      history.replaceState(null, '', clean.href);
    }
    input.value = shared;
    input.oninput();
    play(shared, { start: Math.max(0, Number(fragment.get('t')) || 0) });
  }
})();
