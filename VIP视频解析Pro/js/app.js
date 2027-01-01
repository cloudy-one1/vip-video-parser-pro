/* ========= VIP 视频解析 Pro - 主逻辑 ========= */
(function () {
  'use strict';

  const $ = (sel) => document.querySelector(sel);

  /* 纯函数核心库（js/lib/core.js，与 tests/core.test.js 单测同源） */
  if (!window.VVPRO_CORE) throw new Error('js/lib/core.js 未加载');
  const normalizeUrl = window.VVPRO_CORE.normalizeUrl;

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
  const directoryApi = window.LineDirectory,
    directoryKey = 'vvpro.directory.v1';
  // Preserve 2.1 as a fallback. Only an explicit edit creates the new atomic snapshot.
  let storedDirectory = null,
    directory = { lines, feeds: [] };
  try {
    storedDirectory = localStorage.getItem(directoryKey);
    if (storedDirectory) {
      const saved = JSON.parse(storedDirectory);
      if (
        !Array.isArray(saved.feeds) ||
        !saved.lines.every(
          (l) => l && typeof l.id === 'string' && typeof l.name === 'string' && typeof l.prefix === 'string'
        )
      )
        throw Error();
      directory = directoryApi.validate(saved);
    }
  } catch {
    toast('本机线路配置不可用，已载入旧版线路', 'error');
  }
  // Retire only untouched built-ins. Keep existing custom choices and avoid an empty directory.
  const retained = directory.lines.filter((l) => {
    const old = window.RETIRED_ROUTES?.[l.id];
    return !old || l.source || l.group || l.pinned || l.local || l.name !== old[0] || l.prefix !== old[1];
  });
  if (retained.some((l) => !l.disabled)) directory = { ...directory, lines: retained };
  let applied = directory;
  lines = directoryApi.enabled(directory);
  let activeLineId = LS.get(KEYS.active, null);
  if (!lines.some((l) => l.id === activeLineId)) activeLineId = lines[0].id;

  let autoSwitch = LS.get(KEYS.autoSwitch, false); // 超时自动换线开关
  let failMemo = LS.get(KEYS.failMemo, {}); // 线路近期失败记录：id -> 时间戳
  if (!failMemo || typeof failMemo !== 'object') failMemo = {};

  const saveLines = () => LS.set(KEYS.active, activeLineId);
  function syncDirectory() {
    const next = directoryApi.enabled(directory);
    for (const line of directory.lines) if (line.disabled) delete lineStatus[line.id];
    const stale = new Set(
      applied.lines
        .filter(
          (old) =>
            !directory.lines.some(
              (x) =>
                x.id === old.id &&
                x.prefix === old.prefix &&
                (x.upstream || '') === (old.upstream || '') &&
                JSON.stringify(x.platforms || []) === JSON.stringify(old.platforms || [])
            )
        )
        .map((x) => x.id)
    );
    if (stale.size) {
      for (const id of stale) {
        delete lineStatus[id];
        delete lineStats[id];
        delete failMemo[id];
      }
      log.events = log.events.filter((e) => !stale.has(e.id));
      for (const run of log.runs) {
        if (Array.isArray(run.samples)) run.samples = run.samples.filter((sample) => !stale.has(sample.id));
        if (stale.has(run.frameLine)) {
          delete run.frameLine;
          delete run.frameMs;
        }
      }
      for (const run of log.runs)
        if (Array.isArray(run.stalledLines))
          run.stalledLines = run.stalledLines.filter((id) => !stale.has(id));
      saveLog();
      LS.set(KEYS.failMemo, failMemo);
      LS.set(KEYS.lineStats, lineStats);
    }
    lines = next;
    applied = directory;
    if (!lines.some((x) => x.id === activeLineId)) {
      activeLineId = lines[0].id;
      explicitLine = false;
    }
    // Reconfirm disclosure before sending any link to a changed set of providers.
    accepted = false;
    saveLines();
    applySnapshot(window.LINES_STATUS);
    renderLines();
    renderLineEditor();
  }
  function commitDirectory(next) {
    directoryApi.validate(next);
    const encoded = JSON.stringify(next);
    try {
      if (localStorage.getItem(directoryKey) !== storedDirectory) throw Error('stale');
      localStorage.setItem(directoryKey, encoded);
    } catch (e) {
      throw Error(
        e.message === 'stale'
          ? '其他标签页已更改线路，请刷新后再试'
          : '无法保存，检查浏览器存储权限和剩余空间'
      );
    }
    storedDirectory = encoded;
    directory = next;
    if (!session?.run) syncDirectory();
  }

  /* ---------- 线路状态（体检） ----------
   * 数据来源两路：
   * 1) tools/line_checker.py（Scrapling 深度体检）生成的 js/lines-status.js 快照
   * 2) 页面内「⚡ 体检」按钮的浏览器快速探测（no-cors，只能判断可达性）
   */
  const lineStatus = Object.create(null); // id -> {tool, browser, gateway}
  let checking = false;

  const STATUS_META = {
    up: { cls: 'st-up', label: '站点可达' },
    blocked: { cls: 'st-blocked', label: '被拦' },
    down: { cls: 'st-down', label: '未连通' },
    unknown: { cls: 'st-unknown', label: '状态未知' },
  };

  const statusOf = (id) => engine.health(lineStatus[id], Date.now());
  function storeHttp(source, snapshot) {
    const at = Date.parse(snapshot?.checkedAt);
    for (const line of applied.lines) {
      const records = (lineStatus[line.id] ||= {});
      const entry = snapshot?.lines?.[line.id];
      if (
        line.disabled ||
        !defaultRoute(line) ||
        !entry ||
        (source === 'gateway' && entry.prefix !== line.prefix)
      ) {
        delete records[source];
        continue;
      }
      records[source] = { ...entry, source, at };
    }
  }

  function applySnapshot(snapshot) {
    storeHttp('tool', snapshot);
    renderLines();
    renderLineEditor();
  }

  function originOf(prefix) {
    try {
      return new URL(prefix).origin + '/';
    } catch (e) {
      return null;
    }
  }

  async function quickCheck() {
    if (checking) return;
    checking = true;
    const btn = $('#checkBtn');
    btn.textContent = '体检中…';
    btn.disabled = true;
    if ($('#health').open) renderHealth();
    // Subscription directories may contain 200 lines. Check each origin once, at most six at a time.
    const groups = new Map();
    for (const line of lines) {
      const home = originOf(line.prefix);
      if (!home || prefixPointsAtSelf(line.prefix)) continue;
      if (!groups.has(home)) groups.set(home, []);
      groups.get(home).push(line);
    }
    const queue = groups.entries();
    let received = 0;
    async function worker() {
      for (const [home, group] of queue) {
        const enabled = () =>
          group.filter((line) => lines.some((x) => x.id === line.id && x.prefix === line.prefix));
        if (!enabled().length) continue;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        const start = performance.now();
        let result;
        try {
          await fetch(home, {
            mode: 'no-cors',
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            cache: 'no-store',
            redirect: 'follow',
            signal: ctrl.signal,
          });
          result = {
            status: 'unknown',
            ms: Math.max(1, Math.round(performance.now() - start)),
            note: '本机收到响应，无法读取 HTTP 状态',
          };
          received++;
        } catch {
          result = { status: 'down', note: '本机未连通' };
        } finally {
          clearTimeout(timer);
        }
        for (const line of enabled()) {
          const records = (lineStatus[line.id] ||= {});
          records.browser = { ...result, source: 'browser', at: Date.now() };
        }
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(6, groups.size) }, worker));
      toast('本机收到 ' + received + ' 个站点的响应，未验证播放');
    } finally {
      checking = false;
      btn.textContent = '体检';
      btn.disabled = false;
      renderLines();
      renderRun();
    }
  }

  let currentUrl = '',
    frameLoaded = false;
  let lineStats = LS.get('vvpro.confirmedStats', {});
  if (!lineStats || typeof lineStats !== 'object') lineStats = {};
  function snapshotLabel() {
    const time = Date.parse(window.LINES_STATUS?.checkedAt);
    if (!Number.isFinite(time)) return '暂无每日快照';
    const expired = !engine.fresh('tool', time, Date.now());
    return (
      (window.LINES_STATUS.source === 'local-http' ? '发布前入口体检 ' : '每日快照 ') +
      new Date(time).toLocaleString() +
      (expired ? '（已过期，仅供回顾）' : '')
    );
  }
  function renderStatusSummary() {
    const known = lines.map((l) => statusOf(l.id)).filter((r) => r.status !== 'unknown');
    const el = $('#statusSummary');
    el.hidden = !known.length;
    el.textContent = known.filter((r) => r.status === 'up').length + '/' + known.length + ' 已测可达';
    el.title =
      '启用 ' +
      lines.length +
      ' 条，状态未知 ' +
      (lines.length - known.length) +
      ' 条。入口体检不代表实际播放。' +
      snapshotLabel();
  }
  const GATEWAY = (window.GATEWAY && window.GATEWAY.enabled !== false && window.GATEWAY.base) || null;
  let gatewayOn = false;

  const gatewayHeaders = { 'X-VVPRO-Client': 'vvpro-web' };
  let gatewayEpoch = 0;
  async function gwFetch(path, timeout) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(GATEWAY + path, {
        headers: gatewayHeaders,
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        signal: ctrl.signal,
      });
      if (!res.ok) throw Error('网关暂不可用');
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function disconnectGateway() {
    gatewayEpoch++;
    gatewayOn = false;
    storeHttp('gateway', null);
    renderLines();
    renderRun();
  }

  async function pingGateway() {
    if (!GATEWAY || !$('#gateway').checked) return;
    const epoch = gatewayEpoch;
    try {
      const data = await gwFetch('/api/lines', 1500);
      if (epoch !== gatewayEpoch || !$('#gateway').checked) return;
      if (!data?.lines || !engine.fresh('gateway', Date.parse(data.checkedAt), Date.now()))
        throw Error('网关状态过期');
      gatewayOn = true;
      storeHttp('gateway', data);
      renderLines();
      renderRun();
    } catch {
      if (epoch === gatewayEpoch && gatewayOn) disconnectGateway();
    }
  }

  function reportGateway(lineId, ok, platform) {
    const gateway = lineStatus[lineId]?.gateway;
    if (
      !$('#gateway').checked ||
      !GATEWAY ||
      !gatewayOn ||
      !engine.fresh('gateway', gateway?.at, Date.now())
    )
      return;
    try {
      fetch(GATEWAY + '/api/report', {
        method: 'POST',
        headers: { ...gatewayHeaders, 'Content-Type': 'application/json' },
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        keepalive: true,
        body: JSON.stringify({ lineId: lineId, ok: !!ok, platform: platform || '' }),
      }).catch(() => {
        /* 忽略 */
      });
    } catch (e) {
      /* 忽略 */
    }
  }

  async function gatewayPreflight(url, line, attempt) {
    // 只在首次播放(非自动换线链)时预检,且只探测当前这一条线路:
    // 视频地址不广播给其它站点。当前线明确挂了才用静态择线预切(8 秒盲等由兜底机制负责)。
    try {
      const epoch = gatewayEpoch;
      const gateway = lineStatus[line.id]?.gateway;
      if (gateway?.prefix !== line.prefix || !engine.fresh('gateway', gateway.at, Date.now())) return;
      const data = await gwFetch(
        '/api/probe?' + new URLSearchParams({ url, line: line.id, prefix: line.prefix }),
        8000
      );
      const rec = data?.line;
      if (epoch !== gatewayEpoch || rec?.id !== line.id || rec.status !== 'down') return;
      if (frameLoaded || activeLineId !== line.id || !autoSwitch) return; // 已加载成功,别折腾
      if (currentUrl !== url) return; // 用户已换视频
      if (session === attempt && $('#gateway').checked) finishAttempt(attempt, 'preflight', !willAutoSwitch(attempt));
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

  function availableLines(url, filter) {
    const embed = engine.embed(url);
    const extras = embed ? [embed] : filter ? engine.players.filter((p) => p.platform === filter) : [];
    const platform = filter || platformOf(url);
    const eligible = !url && !filter ? lines : lines.filter((l) => directoryApi.supports(l, platform));
    return [...eligible, ...extras.filter((p) => !lines.some((l) => l.id === p.id))];
  }
  function buildParseUrl(line, url) {
    const embed = engine.embed(url);
    if (embed && line.id === embed.id && !lines.includes(line)) return embed.target;
    if (line.prefix.includes('{url}')) {
      return line.prefix.replace('{url}', encodeURIComponent(url));
    }
    return line.prefix + encodeURIComponent(url);
  }

  /* ---------- 线路渲染 ---------- */
  function renderLines() {
    renderStatusSummary();
    preview();
    if ($('#health').open) renderHealth();
    const list = $('#lineList');
    list.innerHTML = '';
    lines.forEach((line, i) => {
      const st = statusOf(line.id);
      const meta = STATUS_META[st.status] || STATUS_META.unknown;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className =
        'line-chip' +
        (explicitLine && line.id === activeLineId ? ' active' : '') +
        (st.status === 'down' ? ' chip-down' : '');

      const dot = document.createElement('span');
      dot.className = 'st-dot ' + meta.cls;
      dot.title = meta.label;

      btn.append(dot, document.createTextNode((line.pinned ? '★ ' : '') + line.name));
      const bits = [
        line.prefix + '{视频地址}',
        '状态：' + meta.label + (st.note ? '（' + st.note + '）' : ''),
      ];
      if (st.http?.ms) bits.push('HTTP 体检：' + st.http.ms + ' ms');
      if (st.localMs) bits.push('本机响应：' + st.localMs + ' ms，无法读取状态码');
      // 保留 2.0 累计反馈用于悬停说明。仅使用带时间戳的事件参与推荐。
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
      const gBit = fmtStat((lineStats[line.id] || {}).all, '累计用户确认率：');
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
  function selectLine(id, automatic = false) {
    const target = currentUrl || normalizeUrl(input.value);
    const candidate = lines.find((l) => l.id === id);
    if (candidate && lib.valid(target) && !directoryApi.supports(candidate, platformOf(target)))
      return toast('该线路未声明支持这个平台', 'error');
    explicitLine = !session?.lineId;
    if (activeLineId === id) {
      renderLines();
      return;
    }
    activeLineId = id;
    saveLines();
    renderLines();
    const line = availableLines(currentUrl).find((l) => l.id === activeLineId);
    if (!line) return;
    const st = statusOf(id);
    if (st.status === 'down') toast('提醒：最近体检未能连通该线路', 'error');
    else if (st.status === 'blocked') toast('提醒：该线路可能被人机验证拦截', 'error');
    else toast('已切换线路：' + line.name);
    // 播放器开着时，自动用新线路重载当前视频，方便换线重试
    if (currentUrl && session?.lineId) play(currentUrl, { skipHistory: true, automatic });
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
    const age = Date.now() - ts;
    return Number.isFinite(ts) && age >= 0 && age < FAIL_MEMO_TTL;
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

  function pruneLineStats() {
    let dirty = false;
    Object.keys(lineStats).forEach((id) => {
      if (!directory.lines.some((l) => l.id === id) && !engine.players.some((p) => p.id === id)) {
        delete lineStats[id];
        dirty = true;
      }
    });
    if (dirty) LS.set(KEYS.lineStats, lineStats);
  }

  const engine = window.RouteEngine;
  const labels = {
    loading: '加载中',
    loaded: '待确认',
    mediaError: '播放器报错',
    stuck: '持续卡顿',
    unverified: '未确认，已换线',
    timeout: '超时',
    preflight: '网关预检未连通',
    ok: '已确认',
    black: '黑屏',
    error: '加载失败',
    stall: '卡顿',
    ads: '广告过多',
    wrong: '内容不符',
    stopped: '已停止',
    skip: '已跳过',
  };
  const dataKey = 'vvpro.routeLog';
  let log = LS.get(dataKey, {});
  if (!Array.isArray(log?.runs) || !Array.isArray(log?.events)) log = { runs: [], events: [] };
  function pruneLog() {
    const recent = (x) => Number.isFinite(x?.at) && Date.now() - x.at < 30 * engine.DAY;
    log.runs = log.runs.filter(recent).slice(-200);
    log.events = log.events.filter(recent).slice(-500);
  }
  function saveLog() {
    pruneLog();
    LS.set(dataKey, log);
  }
  pruneLog();

  function defaultRoute(line) {
    return window.DEFAULT_LINES.some((d) => d.id === line.id && d.prefix === line.prefix);
  }
  function routeRows(url, filter, quality = engine.qualityIndex(log, Date.now())) {
    const platform = filter ?? (platformOf(url) || ''),
      now = Date.now();
    const entries = availableLines(url, filter);
    // Cross-platform history is only a cold-start hint. As soon as there is
    // feedback for this platform, use it consistently across its candidates.
    const scoped = platform ? log.events.filter((e) => e.platform === platform) : [];
    const votes = scoped.length ? scoped : log.events;
    const families = directoryApi.families(
      [...lines, ...entries.filter((x) => !lines.includes(x))],
      window.DEFAULT_LINES
    );
    return entries.map((line) => {
      const original = defaultRoute(line);
      const history = engine.trend(
        original ? window.LINES_STATUS?.daily : null,
        line.id,
        window.LINES_STATUS?.checkedAt
      );
      const st = statusOf(line.id);
      const state = st.status;
      const localMs = st.localMs;
      const paused =
        history.paused &&
        engine.fresh('tool', Date.parse(window.LINES_STATUS?.checkedAt), now) &&
        !(st.source === 'gateway' && state === 'up');
      const candidate = !lines.includes(line) || line.trial === true;
      const evidence = engine.pool(log.events, line.id, platform, now, candidate);
      const recent = recentlyFailed(line.id);
      const unavailable = paused || recent || ['down', 'blocked'].includes(state);
      const tier = unavailable ? 'paused' : evidence.tier;
      return {
        id: line.id,
        name: line.name,
        state,
        tier,
        evidence,
        trialOnly: evidence.tier === 'trial',
        history,
        paused: paused || evidence.tier === 'paused',
        localMs,
        family: families.get(line.id),
        quality: quality(line.id, platform),
        valid: lib.valid(line.prefix) && !prefixPointsAtSelf(line.prefix),
        recent,
        feedback: engine.feedback(votes, line.id, platform, now, log.runs),
      };
    });
  }
  function choose(url, tried = [], previous, automatic = false) {
    const rows = routeRows(url);
    if (!tried.length && explicitLine) {
      const selected = rows.find((r) => r.id === activeLineId);
      if (selected) return selected;
    }
    const ranked = engine.rank(rows, tried, previous);
    // Only an explicit pick or a manual switch may retry a known failed provider.
    return automatic || !tried.length ? engine.automatic(ranked) : ranked[0];
  }
  function preview() {
    const url = normalizeUrl(input.value);
    const visible = lib.valid(url) && !lib.direct(url);
    $('#recommendation').hidden = !visible;
    $('#smartBtn').classList.toggle('on', !explicitLine);
    if (!visible) return;
    const row = choose(url, [], library.history.find((x) => x.url === url)?.lineId);
    const title = platformOf(url) || '播放页';
    const embed = engine.embed(url);
    $('#embedBtn').hidden = !embed;
    if (embed) {
      $('#embedBtn').textContent = '试用' + embed.name;
      $('#embedBtn').onclick = () => {
        accepted = false;
        play(url, { manualId: embed.id });
      };
    }
    const why = !row
      ? '暂无推荐，请手动选线'
      : explicitLine
        ? '手动指定'
        : row.quality?.judged
          ? '本平台稳定 ' + row.quality.stable + '/' + row.quality.judged
          : row.feedback.matched
            ? '参考本机平台反馈'
            : row.state === 'up' && row.localMs
              ? '本机响应 ' + row.localMs + ' ms'
              : STATUS_META[row.state]?.label;
    $('#recText').textContent =
      title +
      ' · ' +
      (row
        ? (explicitLine ? '已选 ' : '推荐 ') + row.name + ' · ' + engine.tierNames[row.tier] + ' · '
        : '') +
      why;
  }

  function renderHealth() {
    const platform = $('#feedbackPlatform').value;
    const quality = engine.qualityIndex(log, Date.now());
    const rows = routeRows(null, platform, quality);
    const matching = (e) => !platform || e.platform === platform;
    $('#healthTime').textContent = snapshotLabel() + ' · 趋势按 UTC 日期统计';
    $('#probeBtn').disabled = checking;
    $('#probeBtn').textContent = checking ? '正在体检…' : '本机体检';
    pruneLog();
    const runs = log.runs.filter(matching),
      events = log.events.filter(matching);
    const m = engine.metrics(runs);
    $('#poolCounts').replaceChildren(
      ...Object.entries(engine.tierNames).map(([tier, label]) =>
        el('span', label + ' ' + rows.filter((r) => r.tier === tier).length, 'tier-' + tier)
      )
    );
    $('#poolHint').textContent = platform
      ? '仅同平台记录参与升降。官方播放器仅匹配含视频 ID 的链接。'
      : '选择平台查看专用播放器和分级。未选平台时显示通用线路的基础分级。';
    const availability = engine.coverage(rows, events);
    $('#coverage').textContent =
      '可推荐 ' +
      availability.candidates +
      ' 条 · 按配置分 ' +
      availability.groups +
      ' 组 · 最近一次反馈为能播的候选 ' +
      availability.confirmed +
      ' 组' +
      (availability.confirmed < 2
        ? '。建议验证至少两组不同上游，必要时在设置中补充可信线路。'
        : '。分组仅供参考。');
    const priorities = [...new Set([...log.runs, ...log.events].map((r) => r.platform).filter(Boolean))];
    $('#platformCoverage').replaceChildren(
      ...priorities.map((name) => {
        const scoped = routeRows(null, name, quality);
        const groups = new Set(
          scoped
            .filter((r) => r.tier === 'core' || (r.tier === 'backup' && r.evidence.wins > 0))
            .map((r) => r.family)
        );
        const item = button(
          name + ' · 稳定 ' + groups.size + ' 组',
          () => {
            $('#feedbackPlatform').value = name;
            renderHealth();
          },
          groups.size >= 2 ? 'tier-core' : 'tier-trial'
        );
        return item;
      })
    );
    const signals = runs.filter((r) => Number.isFinite(r.frameMs));
    $('#mediaSample').textContent =
      '收到画面推进信号 ' +
      signals.length +
      ' 次 · 播放器报错 ' +
      events.filter((e) => e.kind === 'mediaError').length +
      ' 次 · 无信号不代表播放失败';
    const sum = (key) => runs.reduce((n, r) => n + (Number.isFinite(r[key]) ? r[key] : 0), 0);
    const watch = sum('watchMs'),
      stall = sum('stallMs'),
      errors = sum('interrupted');
    const delay = signals.length ? (sum('frameMs') / signals.length / 1000).toFixed(1) + ' 秒' : '—';
    $('#qualitySample').textContent =
      '平均首次画面信号 ' +
      delay +
      ' · 监测播放 ' +
      Math.round(watch / 1000) +
      ' 秒 · 长卡顿 ' +
      sum('stalls') +
      ' 次，占监测时间 ' +
      (watch + stall ? ((100 * stall) / (watch + stall)).toFixed(1) + '%' : '—') +
      ' · 中断后自动换线恢复画面 ' +
      (errors ? sum('recovered') + '/' + errors + ' 次' : '—');
    $('#healthSample').textContent =
      '本机近 30 天 · 发起 ' + m.total + ' 次，确认能播 ' + m.confirmed + ' 次';
    const cards = [
      [
        '可达 / 已知状态',
        rows.filter((r) => r.state === 'up').length +
          ' / ' +
          rows.filter((r) => r.state !== 'unknown').length,
      ],
      ['首条确认占比', m.total ? Math.round((100 * m.first) / m.total) + '%' : '—'],
      ['平均确认耗时', m.confirmed ? (m.elapsed / 1000).toFixed(1) + ' 秒' : '—'],
      ['确认前平均换线', m.confirmed ? m.switches.toFixed(1) + ' 次' : '—'],
    ];
    $('#healthMetrics').replaceChildren(
      ...cards.map(([name, value]) => {
        const card = el('div');
        card.append(el('small', name), el('strong', value));
        return card;
      })
    );
    const box = $('#healthRows');
    const opened = new Set([...box.querySelectorAll('details[open]')].map((n) => n.dataset.id));
    box.replaceChildren(
      ...rows.map((r) => {
        const h = r.history,
          fb = platform ? engine.feedback(events, r.id, platform, Date.now()) : r.feedback;
        const detail = el('details');
        detail.dataset.id = r.id;
        detail.open = opened.has(r.id);
        const head = el('summary', null, 'health-grid');
        const name = el('span', null, 'health-name');
        name.append(
          el('b', r.name),
          el('span', engine.tierNames[r.tier], 'pool-label tier-' + r.tier),
          el('small', STATUS_META[r.state]?.label, 'state-' + (r.paused ? 'down' : r.state))
        );
        const bars = el('span', null, 'days');
        for (const day of h.days) {
          const bar = el('i', null, 'day-' + day.state);
          bar.title = day.date + ' · ' + (day.state === 'unknown' ? '缺测' : STATUS_META[day.state].label);
          bars.append(bar);
        }
        const metric = (k, v) => {
          const n = el('span', v);
          n.dataset.label = k;
          return n;
        };
        head.append(
          name,
          bars,
          metric('7 日可达', h.count ? h.up + '/' + h.count : '—'),
          metric('本机响应', r.localMs ? r.localMs + ' ms' : '—'),
          metric('本机确认', fb.count ? fb.ok + '/' + fb.count : '—')
        );
        const counts = {};
        for (const e of events.filter((e) => e.id === r.id)) counts[e.kind] = (counts[e.kind] || 0) + 1;
        const info = el('div', null, 'health-details');
        const { http, local } = statusOf(r.id);
        const source = http
          ? (http.source === 'gateway' ? '本机网关' : '每日快照') + ' · ' + STATUS_META[http.status].label
          : '暂无有效 HTTP 体检';
        if (local) info.append(el('div', local.note + ' · ' + new Date(local.at).toLocaleTimeString()));
        info.append(
          el(
            'div',
            '连续稳定确认 ' +
              r.evidence.wins +
              ' 次 · 7 天内连续失败 ' +
              r.evidence.streak +
              ' 次 · ' +
              source +
              (r.paused ? ' · 连续 3 天未连通，暂停推荐' : '') +
              (r.recent ? ' · 近期失败，自动换线会跳过' : '')
          ),
          el(
            'div',
            '状态变化 · ' +
              (h.changes.map((d) => d.date.slice(5) + ' ' + STATUS_META[d.state].label).join(' / ') ||
                '暂无变化记录')
          ),
          el(
            'div',
            '收到画面推进信号 · ' +
              signals.filter((s) => s.frameLine === r.id).length +
              ' 次（按每次解析首条回传计） · 出现长卡顿的解析 ' +
              runs.filter((x) => Array.isArray(x.stalledLines) && x.stalledLines.includes(r.id)).length +
              ' 次'
          ),
          el(
            'div',
            '本机反馈 · ' +
              (Object.entries(counts)
                .map(([k, n]) => labels[k] + ' ' + n)
                .join(' / ') || '暂无反馈')
          )
        );
        detail.append(head, info);
        return detail;
      })
    );
  }
  $('#feedbackPlatform').onchange = renderHealth;
  $('#healthBtn').onclick = () => {
    const filter = $('#feedbackPlatform');
    const platforms = new Set([
      ...window.PLATFORMS.map((p) => p.name),
      ...[...log.runs, ...log.events].map((x) => x.platform).filter(Boolean),
    ]);
    filter.replaceChildren(new Option('全部平台', ''), ...[...platforms].map((p) => new Option(p, p)));
    renderHealth();
    $('#health').showModal();
  };
  $('#probeBtn').onclick = quickCheck;
  $('#smartBtn').onclick = () => {
    explicitLine = false;
    renderLines();
  };
  $('#pickLineBtn').onclick = () => {
    setParseMode(true);
    $('#parseSection').scrollIntoView({ block: 'nearest' });
  };
  $('#resetReports').onclick = () => {
    if (!confirm('清除本机线路反馈、超时与换线统计？不会删除片库。')) return;
    log = { runs: [], events: [] };
    saveLog();
    failMemo = {};
    LS.set(KEYS.failMemo, {});
    lineStats = {};
    LS.set(KEYS.lineStats, {});
    renderLines();
  };

  let trialRequested = false;
  function startRun(url) {
    const record = { at: Date.now(), platform: platformOf(url) || '' };
    log.runs.push(record);
    saveLog();
    const trial = trialRequested && autoSwitch;
    trialRequested = false;
    return { record, attempts: [], automatic: 0, switches: 0, trial };
  }
  function nextCandidate(s, automatic = false) {
    return choose(
      currentUrl,
      s.run.attempts.map((a) => a.id),
      undefined,
      automatic
    );
  }

  // Count only observed intervals. A missing heartbeat cannot extend a session indefinitely.
  function trackSignal(s, signal) {
    if (!s?.run) return;
    const r = s.run.record,
      now = performance.now();
    const sample = s.sample;
    if (signal === 'frames' && sample.firstMs === undefined) sample.firstMs = Math.round(now - s.started);
    if (s.signal === 'frames' || s.signal === 'stalled') {
      const delta = Math.round(Math.min(6500, now - s.observedAt));
      if (s.signal === 'frames') {
        sample.watch += delta;
        if (signal === 'frames' && now - s.observedAt <= 6500) {
          s.playingMs = (s.playingMs || 0) + delta;
          sample.longest = Math.max(sample.longest, s.playingMs);
        } else s.playingMs = 0;
      } else sample.stall += delta;
      if (s.signal === 'frames' && signal === 'frames' && now - s.observedAt <= 6500) {
        s.continuous = (s.continuous || 0) + now - s.observedAt;
        if (s.continuous >= 30000 && s.vote) stable(s, 'frames');
      } else s.continuous = 0;
      const key = s.signal === 'frames' ? 'watchMs' : 'stallMs';
      r[key] = (r[key] || 0) + Math.round(Math.min(6500, now - s.observedAt));
    }
    if (signal === 'stalled' && s.signal !== signal) {
      r.stalls = (r.stalls || 0) + 1;
      s.continuous = 0;
      r.stalledLines ??= [];
      if (!r.stalledLines.includes(s.lineId)) r.stalledLines.push(s.lineId);
      // Include the detection window in the stall, not in playback.
      const lag = Math.min(5000, sample.watch, r.watchMs || 0);
      sample.watch -= lag;
      sample.stall += lag;
      sample.stalls++;
      r.watchMs -= lag;
      r.stallMs = (r.stallMs || 0) + lag;
    }
    if (signal === 'frames' && s.run.recovering) {
      r.recovered = (r.recovered || 0) + 1;
      s.run.recovering = false;
    }
    s.signal = signal;
    s.observedAt = now;
    saveLog();
  }
  // One handshake per document. No URL, media position or title is sent.
  function watchPlayback(s, frame, target) {
    const origin = new URL(target).origin;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
      n.toString(16).padStart(2, '0')
    ).join('');
    const receive = (e) => {
      if (
        session !== s ||
        !['loaded', 'ok'].includes(s.attempt.kind) ||
        e.origin !== origin ||
        e.source !== frame.contentWindow ||
        e.data?.type !== 'vvpro:status:1' ||
        e.data.id !== id
      )
        return;
      const signal = e.data.status;
      if (!['ready', 'frames', 'media-error', 'stalled', 'inactive'].includes(signal)) return;
      if (signal === 'ready') {
        s.ready = true;
        renderTrial(s);
        return;
      }
      if (signal === 'media-error') {
        if ($('#report').open) $('#report').close();
        // 不会自动换线时不卸载页面:报错的也可能是贴片广告,画面可能自行恢复。
        finishAttempt(s, 'mediaError', !willAutoSwitch(s));
        return;
      }
      if (signal !== 'frames' && !s.frames) return;
      // Require fresh repeated observations. A silent frame or a suspended tab
      // cannot trigger an automatic switch on its own.
      const now = performance.now();
      if (
        signal !== 'stalled' ||
        !autoSwitch ||
        !s.run.stall ||
        document.hidden ||
        document.querySelector('dialog[open]') ||
        (s.signal === 'stalled' && now - s.observedAt > 6500)
      ) {
        s.stallSince = null;
      } else {
        s.stallSince ??= now;
        if (now - s.stallSince >= 15000 && s.run.automatic < AUTO_SWITCH_MAX && nextCandidate(s, true)) {
          finishAttempt(s, 'stuck');
          return;
        }
      }
      const changed = s.signal !== signal;
      trackSignal(s, signal);
      if (!changed) return;
      if (signal !== 'frames') {
        $('#playStatus').textContent = signal === 'stalled' ? '画面停滞 · 等待恢复' : '画面监测暂停';
        renderTrial(s);
        return;
      }
      clearInterval(s.tick);
      s.frames = true;
      if (s.run.record.frameMs === undefined) {
        s.run.record.frameMs = Math.max(0, Date.now() - s.run.record.at);
        s.run.record.frameLine = s.lineId;
        saveLog();
      }
      $('#playStatus').textContent =
        s.attempt.kind === 'ok' ? '已确认能播' : '播放器报告画面推进 · 内容待确认';
      renderTrial(s);
    };
    window.addEventListener('message', receive);
    s.unwatch = () => window.removeEventListener('message', receive);
    frame.contentWindow.postMessage({ type: 'vvpro:watch:1', id }, origin);
    s.seconds = 15;
    s.tick = setInterval(() => {
      if (session !== s || s.attempt.kind !== 'loaded' || s.frames) return clearInterval(s.tick);
      if (document.hidden || document.querySelector('dialog[open]')) return;
      if (!autoSwitch || !s.run.trial || s.run.automatic >= AUTO_SWITCH_MAX) return;
      s.seconds--;
      if (s.seconds <= 0) {
        clearInterval(s.tick);
        // Unknown is not failure. Don't penalize the line or unload it without a replacement.
        if (nextCandidate(s, true)) {
          s.attempt.kind = 'unverified';
          switchLine(true);
        } else {
          s.run.trial = false;
          renderTrial(s);
          $('#trialStatus').textContent = '暂无可自动切换的线路，已保留当前页面';
        }
      } else renderTrial(s);
    }, 1000);
    renderTrial(s);
  }
  function clearWatch(s) {
    clearTimeout(s.timer);
    clearInterval(s.stabilityTimer);
    clearInterval(s.tick);
    if (s.signal) trackSignal(s, null);
    s.unwatch?.();
    s.unwatch = null;
  }
  function renderTrial(s) {
    if (!s?.run || s !== session) return;
    const loaded = s.attempt.kind === 'loaded';
    const limit = s.run.automatic >= AUTO_SWITCH_MAX;
    $('#blackSwitch').hidden = !loaded && s.attempt.kind !== 'ok';
    $('#trialOption').hidden = !loaded || s.frames || !autoSwitch || limit || s.seconds <= 0;
    $('#trialMode').checked = !!s.run.trial;
    $('#stallOption').hidden = !s.frames || !autoSwitch || limit || !(loaded || s.attempt.kind === 'ok');
    $('#stallMode').checked = !!s.run.stall;
    const text = $('#trialStatus');
    text.classList.toggle(
      'counting',
      Boolean(loaded && !s.frames && autoSwitch && s.run.trial && !limit && s.seconds > 0)
    );
    if (s.signal === 'stalled')
      text.textContent =
        s.run.stall && autoSwitch && !limit && nextCandidate(s, true)
          ? '画面已停滞，持续约 20 秒将自动换线。取消勾选可继续等待。'
          : '画面已停滞至少 5 秒。可等待恢复或手动换线，跨站无法续播。';
    else if (s.signal === 'inactive') text.textContent = '暂停、拖动、结束或页面不可见时不计卡顿。';
    else if (!loaded) text.textContent = labels[s.attempt.kind];
    else if (s.mediaError && !(autoSwitch && s.run.trial && !limit))
      text.textContent = '播放器报告媒体错误。画面可能自行恢复，也可以手动换线。';
    else if (s.frames) text.textContent = '检测到视频帧在推进，已停止计时。请核对是否为正片。';
    else if (autoSwitch && s.run.trial && !limit)
      text.textContent =
        s.seconds > 0
          ? s.seconds + ' 秒后尝试下一条 · 能看请点「确认能播」'
          : '暂无可自动切换的线路，已保留当前页面';
    else
      text.textContent = s.ready
        ? '播放器已连接，等待画面信号'
        : '尚无播放信号。看到正片后请确认，黑屏可直接换线。';
  }
  $('#blackSwitch').onclick = () => finishAttempt(session, 'black');
  $('#stallMode').onchange = (event) => {
    if (!session?.run) return;
    session.run.stall = autoSwitch && event.target.checked;
    session.stallSince = null;
    renderTrial(session);
  };
  $('#trialMode').onchange = (e) => {
    const s = session;
    if (!s?.run || s.attempt.kind !== 'loaded') return;
    s.run.trial = e.target.checked && autoSwitch;
    s.seconds = 15;
    renderTrial(s);
  };
  $('#allowSwitch').onchange = (e) => {
    $('#allowTrial').disabled = !e.target.checked;
    if (!e.target.checked) $('#allowTrial').checked = false;
  };

  function renderRun() {
    const s = session;
    if (!s?.run) return;
    renderTrial(s);
    const attempts = s.run.attempts;
    const next = nextCandidate(s);
    $('#routeTitle').textContent =
      '第 ' + attempts.length + ' 次尝试 · ' + new Set(attempts.map((a) => a.id)).size + ' 条线路';
    $('#routeTrail').replaceChildren(
      ...attempts.map((a) => el('li', a.name + ' · ' + labels[a.kind], 'result-' + a.kind))
    );
    $('#prevLineBtn').disabled = !attempts.some((a) => a.id !== s.lineId);
    $('#stopLineBtn').disabled = !['loading', 'loaded', 'ok'].includes(s.attempt.kind);
    $('#switchLineBtn').disabled = !next;
    $('#badLineBtn').disabled = !['loaded', 'loading', 'ok'].includes(s.attempt.kind);
    $('#goodLineBtn').disabled = s.attempt.kind !== 'loaded';
    $('#routeTrail').scrollTop = $('#routeTrail').scrollHeight;
    $('#routeNote').textContent = !next
      ? '推荐线路已试完。可手动指定线路或重新加载。'
      : (s.run.automatic >= AUTO_SWITCH_MAX ? '已达到自动换线次数上限。' : '') +
        (next.weak || next.recent ? '仅可手动尝试 · ' : '下一条推荐 · ') +
        next.name;
  }
  // 这次失败之后会不会真的自动换线?不会的话就保留当前页面,交给用户决定。
  const willAutoSwitch = (s) =>
    autoSwitch && s.run.automatic < AUTO_SWITCH_MAX && !!nextCandidate(s, true);
  function switchLine(automatic = false) {
    const s = session;
    if (!s?.run) return;
    const next = nextCandidate(s, automatic === true);
    if (!next) {
      renderRun();
      return;
    }
    if (automatic === true) s.run.automatic++;
    else s.run.recovering = false;
    selectLine(next.id, automatic === true);
  }
  function stopAttempt(kind) {
    const s = session;
    clearWatch(s);
    s.attempt.kind = kind;
    $('#stableBtn').hidden = true;
    const idle = $('#player').cloneNode(false);
    idle.removeAttribute('src');
    idle.removeAttribute('srcdoc');
    $('#player').replaceWith(idle);
    $('#playerLoading').hidden = true;
    $('#playStatus').textContent = labels[kind];
  }
  function stable(s, source) {
    if (session !== s || !s.vote || s.vote.stable || s.attempt.kind !== 'ok') return;
    s.vote.stable = source;
    clearInterval(s.stabilityTimer);
    $('#stableBtn').hidden = true;
    $('#playStatus').textContent = '已确认稳定播放';
    saveLog();
    renderLines();
  }
  $('#stableBtn').onclick = () => {
    if (session?.vote && !$('#stableBtn').hidden) stable(session, 'manual');
  };
  // keep=true:失败照常记录,但不卸载当前页面——超时的页面可能只是慢,
  // 报错的可能是贴片广告;没有自动换线可接手时留给用户判断。
  function finishAttempt(s, kind, keep = false) {
    if (session !== s || !s?.run || !['loading', 'loaded', 'ok'].includes(s.attempt.kind)) return;
    const ok = kind === 'ok';
    const autoFailure =
      kind === 'timeout' || kind === 'preflight' || kind === 'mediaError' || kind === 'stuck';
    if ((kind === 'mediaError' || kind === 'stuck') && (s.frames || s.attempt.kind === 'ok')) {
      const r = s.run.record;
      r.interrupted = (r.interrupted || 0) + 1;
      s.run.recovering = autoSwitch && s.run.automatic < AUTO_SWITCH_MAX && !!nextCandidate(s, true);
    }
    const at = Date.now(),
      platform = platformOf(currentUrl);
    if (ok) {
      if (s.attempt.kind !== 'loaded') return;
      clearInterval(s.tick);
      clearFail(s.lineId);
      s.attempt.kind = 'ok';
      $('#playStatus').textContent = '已确认能播';
      if (s.run.record.ms === undefined)
        Object.assign(s.run.record, {
          ms: Math.max(0, at - s.run.record.at),
          attempt: s.run.attempts.length,
          switches: s.run.switches,
        });
    } else {
      if (keep) {
        if (kind === 'mediaError') s.mediaError = true;
        $('#playStatus').textContent = labels[kind] + ' · 可继续等待或手动换线';
      } else stopAttempt(kind);
      markFail(s.lineId);
    }
    const event = { id: s.lineId, kind, at, platform, runAt: s.run.record.at };
    log.events.push(event);
    if (ok) {
      s.vote = event;
      s.continuous = 0;
      let seconds = 0;
      s.stabilityTimer = setInterval(() => {
        if (session !== s || event.stable || s.attempt.kind !== 'ok')
          return clearInterval(s.stabilityTimer);
        if (
          document.hidden ||
          document.querySelector('dialog[open]') ||
          ['inactive', 'stalled'].includes(s.signal)
        )
          return;
        if (++seconds >= 30) {
          clearInterval(s.stabilityTimer);
          $('#stableBtn').hidden = false;
        }
      }, 1000);
    }
    saveLog();
    bumpStat(s.lineId, ok ? 'ok' : 'fail', platform, { bad: !ok && !autoFailure });
    reportGateway(s.lineId, ok, platform);
    renderLines();
    renderRun();
    if (!ok && !autoFailure) switchLine();
    else if (autoFailure && autoSwitch && s.run.automatic < AUTO_SWITCH_MAX) switchLine(true);
  }
  $('#prevLineBtn').onclick = () => {
    const previous = [...session.run.attempts].reverse().find((a) => a.id !== session.lineId);
    if (previous) selectLine(previous.id);
  };
  $('#stopLineBtn').onclick = () => {
    stopAttempt('stopped');
    renderRun();
  };
  $('#goodLineBtn').onclick = () => finishAttempt(session, 'ok');
  $('#badLineBtn').onclick = () => {
    const s = session;
    for (const b of document.querySelectorAll('[data-issue]')) {
      b.onclick = () => {
        $('#report').close();
        finishAttempt(s, b.dataset.issue);
      };
    }
    $('#report').showModal();
  };

  function renderAutoSwitch() {
    $('#autoSwitchBtn').textContent = autoSwitch ? '自动换线 · 开' : '自动换线 · 关';
    $('#autoSwitchBtn').classList.toggle('on', autoSwitch);
  }

  /* ---------- 平台入口：标出能识别播放页链接的平台，并给出官网入口 ---------- */
  // 清单来自 config.js 的 PLATFORMS，和链接识别同源；没有 https 入口的平台不渲染
  function renderPlatformEntries() {
    const list = $('#platformEntries');
    if (!list) return;
    const items = (window.PLATFORMS || [])
      .filter((p) => /^https:\/\//i.test(p.home || ''))
      .map((p) => {
        let host = p.home;
        try {
          host = new URL(p.home).hostname.replace(/^www\./, '');
        } catch (e) {}
        const dot = el('i');
        dot.setAttribute('aria-hidden', 'true');
        dot.style.setProperty('--dot', p.color);
        const a = el('a', null, 'platform-entry');
        a.href = p.home;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.title = '在新标签页打开' + p.name + '官网';
        a.append(dot, el('b', p.name), el('span', host));
        const li = el('li');
        li.append(a);
        return li;
      });
    list.replaceChildren(...items);
  }

  /* ---------- 线路管理 ---------- */
  function renderLineEditor() {
    if (!$('#linePanel').hidden) refreshEditor();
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

  // 接口地址是否指向本站自身(相对地址同样视作指向本站)——用于堵同源沙箱逃逸
  function prefixPointsAtSelf(prefix) {
    try {
      return new URL(prefix, location.href).origin === location.origin;
    } catch (e) {
      return false;
    }
  }

  const lib = window.VideoLibrary;
  const catalog = window.Catalog;
  const input = $('#cloudInput');
  const libraryKey = 'vvpro.library.v2';
  let library;
  try {
    library = lib.read(LS.get(libraryKey, null), LS.get(KEYS.history, []));
  } catch {
    // 读不出来的原始数据先留一份副本:空库一旦写入就会把它覆盖掉
    const brokenKey = libraryKey + '.broken-' + Date.now();
    try {
      const raw = localStorage.getItem(libraryKey);
      if (raw !== null) localStorage.setItem(brokenKey, raw);
    } catch {
      /* 隐私模式下放弃 */
    }
    library = lib.read(null, LS.get(KEYS.history, []));
    toast('片库格式异常，已保留原始数据副本，请从备份恢复', 'error');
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
  window.mountQualityMatrix({
    $,
    el,
    button,
    engine,
    openData() {
      pruneLog();
      const quality = engine.qualityIndex(log, Date.now());
      const platforms = window.PLATFORMS.map((p) => p.name);
      if ([...log.runs, ...log.events].some((r) => !r.platform)) platforms.push('');
      const current = normalizeUrl(input.value);
      const url = lib.valid(current) && !lib.direct(current) ? current : null;
      if (url && !platformOf(url) && !platforms.includes('')) platforms.push('');
      const columns = platforms.map((platform) => ({
        platform,
        rows: routeRows(null, platform, quality).filter((row) => {
          const line = lines.find((l) => l.id === row.id);
          return !line || directoryApi.supports(line, platform);
        }),
      }));
      const providers = availableLines(url);
      return {
        columns,
        currentPlatform: url ? platformOf(url) || '' : null,
        canPlay: (id) => !!url && providers.some((p) => p.id === id) && !session,
        start(id) {
          if (!url || session || normalizeUrl(input.value) !== url) return;
          $('#matrix').close();
          $('#health').close();
          accepted = false;
          play(url, { manualId: id });
        },
      };
    },
  });
  const refreshEditor = window.mountSubscriptions({
    $,
    el,
    button,
    toast,
    getState: () => directory,
    commit: commitDirectory,
    playing: () => !!session?.run,
    manage: () => {
      browse('home');
      setParseMode(true);
      $('#linePanel').hidden = false;
      renderLineEditor();
      $('#linePanel').scrollIntoView({ block: 'start' });
    },
  });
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
    // 离开搜索后清掉旧关键词:否则从追剧打开剧集再点「返回」,会重跑一次过期的搜索
    lastSearch = '';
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
  $('#externalHls').onclose = () => {
    $('#externalPreview').removeAttribute('src');
    $('#externalProvider').disabled = false;
    $('#externalPreview').hidden = true;
    $('#openExternalHls').hidden = false;
  };
  function closePlayer() {
    if (!session) return;
    clearWatch(session);
    if ($('#report').open) $('#report').close();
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
    if (applied !== directory) syncDirectory();
    renderLines();
    renderHistory();
  }
  function play(raw, opts = {}) {
    if (opts.skipHistory && session)
      opts = { ...session.opts, automatic: false, ...opts, item: session.item };
    const file = opts.file;
    const url = file ? '' : normalizeUrl(raw);
    if (!file && !lib.valid(url)) return toast('请输入有效的 HTTP 或 HTTPS 链接', 'error');
    const own = !!file || lib.direct(url);
    const prev = library.history.find((x) => x.url === url);
    const base = { ...(prev || {}), ...opts.item };
    const repeat = !own && opts.skipHistory && session?.run;
    const pick = own
      ? null
      : repeat
        ? { id: activeLineId }
        : opts.manualId
          ? { id: opts.manualId }
          : choose(url, [], base.lineId);
    const line = availableLines(url).find((x) => x.id === pick?.id);
    if (!own && line && (!lib.valid(line.prefix) || prefixPointsAtSelf(line.prefix)))
      return toast('请检查线路地址', 'error');
    if (!own && !line) {
      if (!session) {
        setParseMode(true);
        $('#home').hidden = false;
      }
      return toast('暂无可推荐的线路，请手动指定', 'error');
    }
    if (!own && !accepted) {
      pendingLine = () => {
        activeLineId = line.id;
        explicitLine = true;
        play(raw, opts);
      };
      $('#riskLine').textContent =
        (platformOf(url) || '播放页') + ' · ' + line.name + ' · ' + new URL(line.prefix).hostname;
      $('#allowSwitch').checked = autoSwitch;
      $('#allowTrial').checked = false;
      $('#allowTrial').disabled = !autoSwitch;
      $('#risk').showModal();
      return;
    }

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
    if ($('#externalHls').open) $('#externalHls').close();
    if (session) clearWatch(session);
    let run, attempt;
    if (!own) {
      activeLineId = line.id;
      explicitLine = false;
      saveLines();
      run = repeat || startRun(url);
      if (repeat) {
        if (!opts.automatic) run.recovering = false;
        if (['loading', 'loaded'].includes(session.attempt.kind)) session.attempt.kind = 'skip';
        if (session.lineId !== line.id) run.switches++;
      }
      attempt = { id: line.id, name: line.name, kind: 'loading' };
      run.attempts.push(attempt);
    }
    const s = (session = {
      file,
      item,
      opts,
      own,
      lineId: item.lineId,
      run,
      attempt,
      show: opts.show,
      index: opts.index,
    });
    if (!own) {
      s.started = performance.now();
      s.sample = { id: line.id, watch: 0, stall: 0, stalls: 0, longest: 0 };
      run.record.samples ??= [];
      run.record.samples.push(s.sample);
      if (run.record.samples.length > 64) run.record.samples.shift();
      saveLog();
    }
    currentUrl = url;
    frameLoaded = false;
    $('#home').hidden = true;
    $('#playerSection').hidden = false;
    document.body.classList.add('watching');
    $('#nowPlaying').textContent = titleOf(item);
    $('#saveBtn').hidden = $('#shareBtn').hidden = $('#newTabBtn').hidden = !!file;
    $('#externalHlsBtn').hidden = !own || !!file || !engine.publicHls(url);
    $('#externalHlsBtn').onclick = () => {
      if (session !== s || !engine.publicHls(url)) return;
      $('#externalHlsHost').textContent = new URL(url).hostname;
      const options = engine.hlsPlayers.map((p, i) => {
        const status = engine.sampleStatus(window.LINES_STATUS?.samples, p.id, Date.now());
        return new Option(p.name + ' · ' + new URL(p.prefix).hostname + ' · ' + status, i);
      });
      $('#externalProvider').replaceChildren(...options);
      // 样片体检在海外服务器上做,未通过不代表本地不可用:只作提示,不禁用;优先选样片通过的。
      const passed = options.findIndex((o) => o.text.endsWith('样片通过'));
      $('#externalProvider').selectedIndex = passed >= 0 ? passed : 0;
      $('#openExternalHls').disabled = false;
      $('#externalHls').showModal();
      $('#openExternalHls').onclick = () => {
        if (session !== s || $('#externalProvider').selectedIndex < 0) return;
        $('#player').contentWindow.postMessage({ type: 'vvpro:pause' }, '*');
        const provider = engine.hlsPlayers[$('#externalProvider').selectedIndex];
        $('#externalProvider').disabled = true;
        $('#externalPreview').src = provider.prefix + (provider.encode ? encodeURIComponent(url) : url);
        $('#externalPreview').hidden = false;
        $('#openExternalHls').hidden = true;
      };
    };
    $('#playSourceBadge').textContent = file ? '本地' : own ? '直连' : line.name;
    $('#lineActions').hidden = own;
    $('#routePanel').hidden = own;
    if (!own) {
      $('#liveLine').replaceChildren(
        ...routeRows(url).map(
          (l) => new Option(l.name + ' · ' + engine.tierNames[l.tier], l.id, false, l.id === line.id)
        )
      );
      $('#liveLine').onchange = (e) => selectLine(e.target.value);
    }
    $('#stableBtn').hidden = true;
    $('#goodLineBtn').disabled = true;
    $('#badLineBtn').disabled = false;
    $('#playStatus').textContent = '正在加载…';
    if (!own) {
      renderRun();
      renderLines();
    }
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
      if (session !== s || (!own && s.attempt.kind !== 'loading')) return;
      frame.onload = null;
      frameLoaded = true;
      clearTimeout(s.timer);
      $('#playerLoading').hidden = true;
      if (file) frame.contentWindow.postMessage({ localVideo: file }, '*');
      if (!own) {
        s.sample.loadMs = Math.round(performance.now() - s.started);
        saveLog();
        $('#playStatus').textContent = '页面已加载 · 播放待确认';
        s.attempt.kind = 'loaded';
        watchPlayback(s, frame, target);
        renderRun();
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
      if ($('#report').open) $('#report').close();
      // 不会自动换线时不卸载页面:它可能只是慢,继续加载并给出手动换线入口。
      const keep = !willAutoSwitch(s);
      if (keep) {
        $('#loadingMsg').textContent = '加载较慢，可继续等待或换一条线路试试';
        $('#loadingSwitchBtn').hidden = false;
      }
      finishAttempt(s, 'timeout', keep);
    }, 8000);
    if (!own && gatewayOn && autoSwitch && !repeat && defaultRoute(line)) gatewayPreflight(url, line, s);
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
    else disconnectGateway();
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
      toast('请选择有效的 2.x 备份文件（4 MB 以内）', 'error');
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

  $('#switchLineBtn').onclick = $('#loadingSwitchBtn').onclick = switchLine;
  $('#closePlayerBtn').onclick = closePlayer;
  $('#reloadBtn').onclick = () =>
    play(currentUrl, { skipHistory: true, start: session.item.position || 0 });
  $('#autoSwitchBtn').onclick = () => {
    autoSwitch = !autoSwitch;
    if (session?.run) {
      session.run.trial = false;
      session.run.stall = false;
      session.stallSince = null;
      renderTrial(session);
    }
    LS.set(KEYS.autoSwitch, autoSwitch);
    renderAutoSwitch();
  };
  $('#acceptRisk').onclick = () => {
    accepted = true;
    autoSwitch = $('#allowSwitch').checked;
    trialRequested = autoSwitch && $('#allowTrial').checked;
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
    preview();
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
  renderPlatformEntries();
  browse('home');
  applySnapshot(window.LINES_STATUS);
  if ($('#gateway').checked) pingGateway();
  setInterval(() => {
    if ($('#gateway').checked) pingGateway();
    renderLines();
    renderRun();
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
