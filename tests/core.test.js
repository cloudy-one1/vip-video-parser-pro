/* 前端纯函数核心库单测:node --test tests/ 执行(Node 18+)。
 * core.js 是 UMD,CJS require 即可用。 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const core = require('../VIP视频解析Pro/js/lib/core.js');

/* ---------- normalizeUrl ---------- */
test('normalizeUrl: 裸域名自动补 https', () => {
  assert.strictEqual(core.normalizeUrl('v.qq.com/x/cover/abc'), 'https://v.qq.com/x/cover/abc');
});
test('normalizeUrl: 完整链接原样返回', () => {
  assert.strictEqual(
    core.normalizeUrl('https://www.iqiyi.com/v/abc.html?a=1'),
    'https://www.iqiyi.com/v/abc.html?a=1'
  );
});
test('normalizeUrl: 非链接与空值返回 null', () => {
  assert.strictEqual(core.normalizeUrl('庆余年'), null);
  assert.strictEqual(core.normalizeUrl(''), null);
  assert.strictEqual(core.normalizeUrl(null), null);
  assert.strictEqual(core.normalizeUrl('localhost:8000/x'), null); // 无点不算域名
});
test('normalizeUrl: 非 http(s) 协议拒绝', () => {
  assert.strictEqual(core.normalizeUrl('javascript:alert(1)'), null);
  assert.strictEqual(core.normalizeUrl('ftp://example.com/x'), null);
});
test('normalizeUrl: 带点号的片名不当成网址', () => {
  // 场景式发布名、组合名、版本号:末段不是常见顶级域,交给搜索
  for (const title of ['The.Walking.Dead', 'Dr.Stone', 'S.H.E', '2.0']) {
    assert.strictEqual(core.normalizeUrl(title), null, title);
  }
});
test('normalizeUrl: 裸主机名仍按链接处理', () => {
  assert.strictEqual(core.normalizeUrl('example.com'), 'https://example.com/');
  assert.strictEqual(core.normalizeUrl('www.iqiyi.com'), 'https://www.iqiyi.com/');
  assert.strictEqual(core.normalizeUrl('m.bilibili.com'), 'https://m.bilibili.com/');
  assert.strictEqual(core.normalizeUrl('jx.lxyy.club'), 'https://jx.lxyy.club/');
  assert.strictEqual(core.normalizeUrl('1.2.3.4:8080/x'), 'https://1.2.3.4:8080/x');
  // 带路径的输入即使是冷门后缀也按链接处理
  assert.strictEqual(core.normalizeUrl('player.example/m3u8'), 'https://player.example/m3u8');
});

/* ---------- parseEpisodes ---------- */
test('parseEpisodes: 优选 m3u8 直链更多的组(非凡 share页坑)', () => {
  const playUrl =
    '分享页$https://s/1.html#第1集$https://a/1.m3u8$$$' + '第1集$https://a/1.m3u8#第2集$https://a/2.m3u8';
  const eps = core.parseEpisodes(playUrl);
  assert.strictEqual(eps.length, 2);
  assert.strictEqual(eps[0].url, 'https://a/1.m3u8');
  assert.strictEqual(eps[1].name, '第2集');
});
test('parseEpisodes: m3u8 数相同取集数多的组', () => {
  const eps = core.parseEpisodes('第1集$https://a/1.m3u8$$$第1集$https://b/1.m3u8#第2集$https://b/2.m3u8');
  assert.strictEqual(eps.length, 2);
  assert.strictEqual(eps[0].url, 'https://b/1.m3u8');
});
test('parseEpisodes: 裸链接(无 $ 分隔)按序号命名,不拿 URL 当按钮文字', () => {
  const eps = core.parseEpisodes('https://x/v.m3u8');
  assert.strictEqual(eps.length, 1);
  assert.strictEqual(eps[0].url, 'https://x/v.m3u8');
  assert.strictEqual(eps[0].name, '第1集');
});
test('parseEpisodes: 混合形态下缺名条目按位置命名', () => {
  const eps = core.parseEpisodes('第1集$https://x/1.m3u8#https://x/2.m3u8');
  assert.strictEqual(eps.length, 2);
  assert.strictEqual(eps[0].name, '第1集');
  assert.strictEqual(eps[1].name, '第2集');
});
test('parseEpisodes: 过滤非 http 项', () => {
  const eps = core.parseEpisodes('第1集$/vod/1.m3u8#第2集$https://x/2.m3u8');
  assert.strictEqual(eps.length, 1);
  assert.strictEqual(eps[0].name, '第2集');
});
test('parseEpisodes: 空输入返回空数组', () => {
  assert.deepStrictEqual(core.parseEpisodes(''), []);
  assert.deepStrictEqual(core.parseEpisodes(null), []);
});
test('parseEpisodes: 地址里的 $ 不被当作分隔符截断', () => {
  const eps = core.parseEpisodes('第1集$https://cdn.example/a$b.m3u8#https://cdn.example/c$d.m3u8');
  assert.strictEqual(eps.length, 2);
  assert.strictEqual(eps[0].name, '第1集');
  assert.strictEqual(eps[0].url, 'https://cdn.example/a$b.m3u8');
  assert.strictEqual(eps[1].url, 'https://cdn.example/c$d.m3u8');
});

/* ---------- rankCloudResults ---------- */
test('rankCloudResults: 正主与季名前置(main 角标)', () => {
  const list = [
    { id: '1', name: '庆余年短剧版' },
    { id: '2', name: '庆余年第二季' },
    { id: '3', name: '庆余年' },
    { id: '4', name: '我的庆余年同人' },
  ];
  const out = core.rankCloudResults(list, '庆余年');
  assert.strictEqual(out[0].name, '庆余年');
  assert.strictEqual(out[0].main, true);
  assert.strictEqual(out[1].name, '庆余年第二季');
  assert.strictEqual(out[1].main, true);
  assert.strictEqual(out[2].name, '庆余年短剧版');
  assert.strictEqual(out[2].main, false);
});
test('rankCloudResults: 排序后截断到 12 条', () => {
  const list = Array.from({ length: 30 }, (_, i) => ({ id: String(i), name: '片名' + i }));
  assert.strictEqual(core.rankCloudResults(list, '片名').length, 12);
});
test('rankCloudResults: 空关键词不产生 main 角标(含片名分支恒真,全落第 2 档)', () => {
  const out = core.rankCloudResults([{ id: '1', name: '随便' }], '');
  assert.strictEqual(out[0].rank, 2);
  assert.strictEqual(out[0].main, false);
});

/* ---------- familyOf ---------- */
test('familyOf: 无 up 字段的线路按 id 独立成族', () => {
  assert.strictEqual(core.familyOf({ id: 'custom-1' }), 'custom-1');
  assert.strictEqual(core.familyOf({ id: 'x', up: '8090' }), '8090');
});

/* ---------- nextHealthyLine ---------- */
const mkDeps = (statusMap, failedSet, scoreMap) => ({
  statusOf: (id) => ({ status: statusMap[id] || 'unknown' }),
  recentlyFailed: (id) => !!(failedSet && failedSet.has(id)),
  scoreOf: (id) => (scoreMap && typeof scoreMap[id] === 'number' ? scoreMap[id] : null),
});

const LINES = [
  { id: 'a8090', name: '8090', prefix: 'https://8090.example/?url=', up: '8090' },
  { id: 'j789', name: '789', prefix: 'https://789.example/?url=', up: '8090' },
  { id: 'other', name: '其他', prefix: 'https://o.example/?url=', up: 'o' },
];

test('nextHealthyLine: 同上游家族降权,优先真不同的上游', () => {
  const deps = mkDeps({ a8090: 'up', j789: 'up', other: 'up' });
  const pick = core.nextHealthyLine(LINES, 'a8090', ['a8090'], true, null, deps);
  assert.strictEqual(pick.id, 'other'); // 789 与 8090 同运营者,不算真重试
});
test('nextHealthyLine: 只剩同族时仍返回同族兜底', () => {
  const deps = mkDeps({ a8090: 'up', j789: 'up', other: 'down' });
  const pick = core.nextHealthyLine(LINES, 'a8090', ['a8090'], true, null, deps);
  assert.strictEqual(pick.id, 'j789');
});
test('nextHealthyLine: 近期失败过的线路退到第二优先', () => {
  const deps = mkDeps({ a8090: 'up', j789: 'up', other: 'up' }, new Set(['other']));
  const pick = core.nextHealthyLine(LINES, 'a8090', ['a8090'], true, null, deps);
  assert.strictEqual(pick.id, 'j789');
});
test('nextHealthyLine: 同族候选之间按成功率择优', () => {
  const LINES2 = [
    { id: 'x1', prefix: 'https://x1/?url=', up: 'fam' },
    { id: 'x2', prefix: 'https://x2/?url=', up: 'fam' },
    { id: 'x3', prefix: 'https://x3/?url=', up: 'fam3' },
  ];
  const deps = mkDeps({ x1: 'up', x2: 'up', x3: 'down' }, null, { x1: 0.4, x2: 0.9 });
  const pick = core.nextHealthyLine(LINES2, 'x1', ['x1'], true, null, deps);
  assert.strictEqual(pick.id, 'x2');
});
test('nextHealthyLine: 自定义线(无家族)不触发降权', () => {
  const LINES3 = [
    { id: 'custom-1', prefix: 'https://c1/?url=' },
    { id: 'x1', prefix: 'https://x1/?url=', up: 'fam' },
    { id: 'x2', prefix: 'https://x2/?url=', up: 'fam' },
  ];
  const deps = mkDeps({ 'custom-1': 'up', x1: 'up', x2: 'up' });
  const pick = core.nextHealthyLine(LINES3, 'custom-1', ['custom-1'], true, null, deps);
  assert.strictEqual(pick.id, 'x1'); // 无数据时稳定排序保持原序
});
test('nextHealthyLine: 全部被排除返回 null', () => {
  const deps = mkDeps({ a8090: 'up', j789: 'up', other: 'up' });
  const pick = core.nextHealthyLine(LINES, 'a8090', ['a8090', 'j789', 'other'], true, null, deps);
  assert.strictEqual(pick, null);
});
test('nextHealthyLine: 起点不存在返回 null', () => {
  const deps = mkDeps({});
  assert.strictEqual(core.nextHealthyLine(LINES, 'nope', [], true, null, deps), null);
});

const library = require('../VIP视频解析Pro/js/lib/library.js');

test('片库迁移时收藏与最近 50 条历史独立', () => {
  const old = Array.from({ length: 51 }, (_, time) => ({
    time,
    url: 'https://film.test/' + time,
    fav: !time,
  }));
  const { history, favorites } = library.read(null, old);
  assert.strictEqual(history.length, 50);
  assert.strictEqual(history[0].time, 50);
  assert.strictEqual(favorites[0].url, old[0].url);
});

test('备份不接受本地文件、带密码的链接、脚本或非法结构', () => {
  for (const url of ['javascript:alert(1)', 'file:///movie', 'https://user:pw@film.test', 'blob:abc']) {
    assert.strictEqual(library.clean({ url }), null);
  }
  assert.throws(() => library.read({ history: [] }));
});

test('看路径判断媒体类型，保留查询参数与片段', () => {
  assert.ok(library.direct('https://film.test/clip.M3U8?id=1#t=3'));
  assert.ok(library.direct('https://film.test/a.mp4'));
  assert.ok(!library.direct('https://film.test/watch?next=video.mp4'));
});

test('合并追剧保留每部剧最新一集，进度不超出时长', () => {
  const a = { url: 'https://film.test/a', time: 1, series: 'a:1' };
  const b = { ...a, url: 'https://film.test/b', time: 2, duration: 100, position: 102 };
  const merged = library.merge([b], [a], 'series');
  assert.strictEqual(merged.length, 1);
  assert.strictEqual(merged[0].url, b.url);
  assert.strictEqual(merged[0].position, 100);
  assert.strictEqual(library.clock(3661), '1:01:01');
});

const routes = require('../VIP视频解析Pro/js/lib/routes.js');
const row = (id, extra = {}) => ({
  id,
  valid: true,
  family: id,
  state: 'up',
  recent: false,
  feedback: { score: 0.5 },
  ...extra,
});

test('缺测不计入可达率，也不构成连续三次失败', () => {
  const daily = { '2026-12-01': { a: 'up' }, '2026-12-03': { a: 'down' }, '2026-12-04': { a: 'down' } };
  const h = routes.trend(daily, 'a', '2026-12-04T23:00:00Z');
  assert.deepStrictEqual([h.days.length, h.up, h.count, h.paused], [30, 1, 3, false]);
  assert.strictEqual(h.changes.length, 0);
  daily['2026-12-05'] = { a: 'down' };
  assert.ok(routes.trend(daily, 'a', '2026-12-05').paused);
  daily['2026-12-06'] = { a: 'up' };
  const recovered = routes.trend(daily, 'a', '2026-12-06');
  assert.ok(!recovered.paused);
  assert.strictEqual(recovered.changes[0].date, '2026-12-06');
});

test('有时间戳的反馈半衰期为 7 天，30 天到期，同平台优先', () => {
  const now = Date.now();
  const score = (days, platform) =>
    routes.feedback(
      [{ id: 'a', at: now - days * routes.DAY, platform: 'P', kind: 'ok' }],
      'a',
      platform,
      now
    ).score;
  assert.strictEqual(score(0, 'Q'), 2 / 3);
  assert.strictEqual(score(7, 'Q'), 1.5 / 2.5);
  assert.strictEqual(score(30, 'P'), 0.5);
  assert.ok(score(0, 'P') > score(0, 'Q'));
});

test('跳过已试、暂停和无效线路，尽量选择不同上游', () => {
  const rows = [
    row('a'),
    row('b', { family: 'a' }),
    row('c', { paused: true }),
    row('d', { valid: false }),
    row('e'),
  ];
  assert.deepStrictEqual(
    routes.rank(rows, ['a']).map((r) => r.id),
    ['e', 'b']
  );
  assert.deepStrictEqual(routes.rank(rows, ['a', 'b', 'e']), []);
});

test('本机延迟可打破平局，近期失败优先避开', () => {
  const rows = [row('a', { localMs: 600 }), row('b', { localMs: 100 }), row('c', { state: 'down' })];
  assert.strictEqual(routes.rank(rows)[0].id, 'b');
  rows[1].recent = true;
  assert.strictEqual(routes.rank(rows)[0].id, 'a');
});

test('首条确认占比包含未确认请求，耗时与换线次数只算已确认会话', () => {
  const result = routes.metrics([
    {},
    { ms: 2000, attempt: 1, switches: 0 },
    { ms: 4000, attempt: 4, switches: 2 },
  ]);
  assert.deepStrictEqual(result, { total: 3, first: 1, confirmed: 2, elapsed: 3000, switches: 1 });
  assert.strictEqual(routes.metrics([]).elapsed, null);
});

const directory = require('../VIP视频解析Pro/js/lib/directory.js');
const origin = 'https://screen.test';
const feed = { id: 'source1', name: '样本', url: 'https://list.test/a?token=private' };
const initial = { lines: [{ id: 'builtin', name: '本机', prefix: 'https://local.test/?url=' }], feeds: [] };
const remote = { id: 'builtin', name: '外部', prefix: 'https://film.test/?url={url}' };
const parseFeed = (rows) => directory.parse(JSON.stringify({ version: 1, lines: rows }), origin, true);
const planFeed = (state, rows, source = feed) =>
  directory.plan(state, parseFeed(rows), source, () => 'my-id', 42);

test('订阅格式校验拒绝非法地址、占位符、重复键、空文件和超限清单', () => {
  for (const prefix of [
    origin + '/?url=',
    'https://{url}.test/',
    'http://sample.test/',
    'javascript:alert(1)',
    'https://user:pass@sample.test/',
    'https://a.test/{url}/{url}',
  ]) {
    assert.throws(() => parseFeed([{ ...remote, prefix }]));
  }
  assert.throws(() => parseFeed([]));
  assert.throws(() => parseFeed([{ ...remote, id: null }]));
  assert.throws(() => parseFeed([remote, { ...remote, prefix: 'https://other.test/' }]));
  assert.throws(() => parseFeed([remote, { ...remote, id: 'second', prefix: 'https://film.test/?url=' }]));
  assert.throws(() => directory.parse('a'.repeat(directory.MAX_BYTES + 1), origin, true));
  assert.throws(() => directory.address('http://example.org/list', origin, true));
});

test('订阅预览不会修改本机列表，远端 ID 与偏好不能覆盖本地', () => {
  const draft = planFeed(initial, [{ ...remote, disabled: true, pinned: true }]);
  assert.strictEqual(initial.lines.length, 1);
  assert.deepStrictEqual(
    draft.changes.map((c) => c.kind),
    ['add']
  );
  assert.strictEqual(draft.state.lines[1].id, 'my-id');
  assert.strictEqual(draft.state.lines[1].disabled, false);
  assert.strictEqual(draft.state.lines[1].pinned, false);
  assert.strictEqual(draft.state.lines[0].name, '本机');
});

test('更新保留本机的置顶、停用和编辑，并按来源隔离', () => {
  const state = planFeed(initial, [remote]).state;
  Object.assign(state.lines[1], { disabled: true, pinned: true });
  const changed = planFeed(state, [{ ...remote, name: '改名' }]).state;
  assert.strictEqual(changed.lines[1].name, '改名');
  assert.deepStrictEqual(directory.enabled(changed), initial.lines);
  assert.ok(changed.lines[1].pinned);
  changed.lines[1].local = true;
  assert.strictEqual(planFeed(changed, [remote]).changes[0].kind, 'keep');
  assert.strictEqual(planFeed(changed, [remote], { ...feed, id: 'source2' }).changes[0].kind, 'duplicate');
  assert.strictEqual(directory.unsubscribe(changed, feed.id, false).lines[1].name, '改名');
});

test('手动删除的线路不会被下一轮订阅恢复', () => {
  const state = planFeed(initial, [remote]).state;
  const deleted = directory.remove(state, state.lines[1]);
  const update = planFeed(deleted, [remote], deleted.feeds[0]);
  assert.strictEqual(update.changes[0].kind, 'ignored');
  assert.deepStrictEqual(update.state.lines, initial.lines);
});

test('退订可保留为本地或移除，不能移除最后一条启用线路', () => {
  const state = planFeed(initial, [remote]).state;
  const kept = directory.unsubscribe(state, feed.id, true);
  assert.ok(!kept.lines[1].source);
  assert.strictEqual(kept.feeds.length, 0);
  assert.deepStrictEqual(directory.unsubscribe(state, feed.id, false), initial);
  assert.throws(() => directory.remove(initial, initial.lines[0]));
  assert.throws(() => directory.validate({ lines: [{ ...remote, disabled: true }], feeds: [] }));
});

test('导出的 JSON 保留分组与偏好，排除订阅信息，合并时跳过重复接口', () => {
  const state = planFeed(initial, [remote]).state;
  Object.assign(state.lines[1], { pinned: true, group: '家庭' });
  const exported = JSON.stringify(directory.snapshot(state));
  assert.ok(!exported.includes('private'));
  const items = directory.parse(exported, origin, false);
  const merged = directory.plan(initial, items, null, () => 'copy', 123);
  assert.deepStrictEqual(
    merged.changes.map((c) => c.kind),
    ['duplicate', 'add']
  );
  assert.strictEqual(directory.enabled(merged.state)[0].group, '家庭');
});

test('快测的 opaque 响应不能覆盖错误状态或给未知线路加绿色标记', () => {
  const now = Date.now();
  const browser = { status: 'unknown', source: 'browser', ms: 10, at: now };
  for (const status of ['down', 'blocked', 'up']) {
    const rec = routes.health({ tool: { source: 'tool', status, at: now }, browser }, now);
    assert.strictEqual(rec.status, status);
    assert.strictEqual(rec.localMs, 10);
  }
  assert.strictEqual(routes.health({ browser }, now).status, 'unknown');
});

test('网关、本机网络失败和每日快照分别过期，来源可回退', () => {
  const now = Date.now();
  const records = {
    tool: { status: 'blocked', source: 'tool', at: now },
    gateway: { status: 'up', source: 'gateway', at: now },
    browser: { status: 'down', source: 'browser', at: now },
  };
  assert.strictEqual(routes.health(records, now).status, 'down');
  assert.strictEqual(routes.health(records, now + 600001).status, 'up');
  assert.strictEqual(routes.health(records, now + 900001).status, 'blocked');
  assert.strictEqual(routes.health(records, now + 3 * routes.DAY + 1).status, 'unknown');
  assert.strictEqual(routes.health(records, now - 1).status, 'unknown');
  assert.strictEqual(routes.fresh('tool', NaN, now), false);
});

test('超时自动换线不选近期失败、被拦和失效的入口，手动保留', () => {
  const risk = [row('a', { recent: true }), row('b', { state: 'down' }), row('c', { state: 'blocked' })];
  assert.strictEqual(routes.rank(risk).length, 3);
  assert.strictEqual(routes.automatic(routes.rank(risk)), undefined);
  assert.strictEqual(routes.automatic(routes.rank([...risk, row('d', { state: 'unknown' })])).id, 'd');
});

test('本机收到未知状态的快速响应不构成速度加分', () => {
  const rows = [row('a', { state: 'unknown' }), row('b', { state: 'unknown', localMs: 10 })];
  assert.strictEqual(routes.rank(rows)[0].id, 'a');
});

test('线路覆盖按上游去重，排除近期失败和已失效的确认', () => {
  const row = (id, family, attrs = {}) => ({ id, family, valid: true, feedback: { score: 0.5 }, ...attrs });
  const rows = [
    row('a', 'shared'),
    row('b', 'shared'),
    row('c', 'c'),
    row('d', 'd', { recent: true }),
    row('e', 'e', { state: 'down' }),
    row('f', 'f', { paused: true }),
  ];
  const events = rows.map(({ id }) => ({ id, at: 1, kind: 'ok' }));
  events.push({ id: 'c', at: 2, kind: 'mediaError' });
  assert.deepStrictEqual(routes.coverage(rows, events), { candidates: 3, groups: 2, confirmed: 1 });
  assert.strictEqual(routes.coverage(rows, []).confirmed, 0);
});

test('长卡顿短期影响同平台排序，保留用户反馈计数', () => {
  const now = Date.now();
  const runs = [{ at: now, platform: 'P', stalledLines: ['a'] }];
  const rate = (platform, days) => routes.feedback([], 'a', platform, now + days * routes.DAY, runs);
  assert.strictEqual(rate('P', 0).count, 0);
  assert.ok(rate('P', 0).score < rate('P', 2).score);
  assert.strictEqual(rate('Q', 0).score, 0.5);
  assert.strictEqual(rate('P', 7).score, 0.5);
});

test('官方播放器仅转换白名单内的播放页和视频编号', () => {
  assert.equal(
    routes.embed('https://www.bilibili.com/video/BV1ptxuzjEM7/?p=2&secret=x').target,
    'https://player.bilibili.com/player.html?bvid=BV1ptxuzjEM7&p=2&autoplay=0'
  );
  assert.equal(
    routes.embed('https://v.youku.com/v_show/id_XMTg4ODE3NDYwOA==.html#foo').target,
    'https://player.youku.com/embed/XMTg4ODE3NDYwOA=='
  );
  assert.equal(
    routes.embed('https://v.qq.com/x/page/p0841bviac9.html?private=1').target,
    'https://v.qq.com/txp/iframe/player.html?vid=p0841bviac9'
  );
  for (const url of [
    'https://v.qq.com.evil.test/x/page/p0841bviac9.html',
    'https://v.qq.com/x/cover/example.html',
    'https://www.bilibili.com/video/av1?p=0',
    'https://x@v.qq.com/x/page/p0841bviac9.html',
    'https://b23.tv/x',
    'https://example.org/?url=v.youku.com',
  ])
    assert.equal(routes.embed(url), null);
});

test('待验证升级需要两次独立稳定记录才进入核心，期间失败重置连续记录', () => {
  const now = 100 * routes.DAY;
  const outcome = (kind, offset, runAt, platform = '腾讯视频') => ({
    id: 'a',
    kind,
    platform,
    at: now - offset,
    stable: kind === 'ok' ? 'frames' : undefined,
    runAt,
  });
  const classify = (events) => routes.pool(events, 'a', '腾讯视频', now, true).tier;
  const a = outcome('ok', 50, 1),
    b = outcome('ok', 30, 2);
  assert.equal(classify([]), 'trial');
  assert.equal(classify([{ ...a, stable: null }]), 'trial');
  assert.equal(classify([a, { ...b, runAt: 1 }]), 'backup');
  assert.equal(classify([a, { ...b, platform: '优酷' }]), 'backup');
  assert.equal(classify([a, b]), 'core');
  assert.equal(classify([a, b, outcome('mediaError', 20, 2)]), 'trial');
  assert.equal(classify([a, outcome('black', 40, 1), b]), 'backup');
  assert.equal(classify([outcome('ok', 31 * routes.DAY, 3)]), 'trial');
  const failures = [1, 2, 3].map((i) => outcome('timeout', i, i));
  assert.equal(classify(failures), 'paused');
  assert.equal(classify([...failures, outcome('ok', 0, 4)]), 'backup');
  assert.equal(classify(failures.map((e) => ({ ...e, at: e.at - 7 * routes.DAY }))), 'trial');
});

test('新地址隔离，优先不同上游，核心优先于备用', () => {
  const row = (id, family, tier) => ({ id, family, tier, valid: true, feedback: { score: 0.5 } });
  const list = [
    row('x', 'x', 'trial'),
    row('a', 'a', 'backup'),
    row('b', 'b', 'core'),
    row('c', 'b', 'core'),
  ];
  assert.deepEqual(
    routes.rank(list).map((x) => x.id),
    ['b', 'c', 'a']
  );
  assert.deepEqual(
    routes.rank(list, ['b']).map((x) => x.id),
    ['a', 'c']
  );
  assert.equal(routes.automatic(routes.rank([list[0]])), undefined);
});
test('HLS 备用播放器不接收有查询参数的链接及常见本机地址', () => {
  assert.equal(routes.publicHls('https://cdn.example.org/live.m3u8'), true);
  for (const url of [
    'https://cdn.example.org/live.m3u8?key=q',
    'https://cdn.example.org/a.m3u8#token',
    'https://127.0.0.1/test.m3u8',
    'https://lan.local/a.m3u8',
    'http://cdn.example.org/demo.m3u8',
    'https://user@example.org/demo.m3u8',
  ])
    assert.equal(routes.publicHls(url), false);
});

test('样片连败只标记不禁用，缺测不连算，最新通过恢复', () => {
  const now = Date.parse('2026-12-30T12:00:00Z');
  const samples = Object.fromEntries([27, 28, 29].map((n) => ['2026-12-' + n, { yutu: 'failure' }]));
  const status = () => routes.sampleStatus(samples, 'yutu', now);
  assert.equal(status(), '连续未通过');
  samples['2026-12-30'] = { yutu: 'success' };
  assert.equal(status(), '样片通过');
  delete samples['2026-12-29'];
  samples['2026-12-30'] = { yutu: 'failure' };
  assert.equal(status(), '样片未通过');
  assert.equal(routes.sampleStatus(samples, 'yutu', now + 2 * routes.DAY), '暂无样片记录');
});

test('同平台同一会话中断覆盖确认，未知、未确认与未测不计失败', () => {
  const at = 100 * routes.DAY;
  const ev = (runAt, kind, stable, platform = '腾讯视频') => ({
    id: 'a',
    platform,
    at: at - 100 + runAt,
    runAt,
    kind,
    stable,
  });
  const log = {
    events: [
      ev(1, 'ok', 'frames'),
      ev(1, 'mediaError'),
      ev(2, 'ok'),
      ev(3, 'ok', 'manual'),
      ev(4, 'skip'),
      ev(5, 'ok', 'frames', '优酷'),
      { ...ev(6, 'black'), at: 0 },
    ],
    runs: [],
  };
  const q = routes.qualityIndex(log, at);
  const qq = q('a', '腾讯视频');
  assert.deepEqual(
    [qq.judged, qq.unverified, qq.observed, qq.manual, qq.failed, qq.rate],
    [2, 1, 0, 1, 1, 0.5]
  );
  assert.equal(q('a', '优酷').rate, 1);
  assert.equal(q('a', '爱奇艺'), null);
});

test('加载与画面中位数取各自线路的独立尝试，长卡顿按时长加权', () => {
  const at = Date.now(),
    id = 'a',
    platform = '优酷';
  const q = routes.qualityIndex(
    {
      events: [],
      runs: [
        {
          at,
          platform,
          samples: [
            { id, loadMs: 1000, firstMs: 3000, watch: 30000, stall: 0, longest: 30000 },
            { id, loadMs: 2000, firstMs: 8000, watch: 15000, stall: 5000, longest: 12000 },
            { id: 'b', firstMs: 19000 },
          ],
        },
      ],
    },
    at
  );
  const a = q(id, platform);
  assert.deepEqual(
    [a.loadMs, a.firstMs, a.longest, a.stallRatio, a.tries, a.rate],
    [1500, 5500, 30000, 0.1, 2, null]
  );
  assert.equal(q('b', platform).loadMs, null);
  assert.equal(q('b', platform).stallRatio, null);
});
test('稳定实测优先，弱线路与待验证线路不能靠历史高分绕过筛选', () => {
  const row = (id, adjustment, more = {}) => ({
    id,
    valid: true,
    family: id,
    feedback: { score: 0.5 },
    quality: { adjustment },
    ...more,
  });
  const ranked = routes.rank([
    row('a', 0),
    row('b', 0.15),
    row('c', 0.3, { state: 'down' }),
    row('d', 0.3, { trialOnly: true }),
  ]);
  assert.equal(routes.automatic(ranked).id, 'b');
  assert.deepEqual(
    ranked.map((r) => r.id),
    ['b', 'a', 'c']
  );
});
test('多订阅上游按主机和声明合并，展示分组不充当上游', () => {
  const list = [
    { id: 'a', prefix: 'https://video.test/play?url=', upstream: 'group1' },
    { id: 'b', prefix: 'https://video.test/other?url=', upstream: 'group2' },
    { id: 'c', prefix: 'https://other.test/?url=', upstream: 'group2' },
    { id: 'd', prefix: 'https://last.test/?url=', group: 'group2' },
  ];
  const ids = directory.families(list);
  assert.equal(ids.get('a'), ids.get('b'));
  assert.equal(ids.get('a'), ids.get('c'));
  assert.notEqual(ids.get('a'), ids.get('d'));
  assert.equal(
    directory.identity('https://VIDEO.test/play?opt=1&url='),
    directory.identity('https://video.test/play?url={url}&opt=1')
  );
  assert.notEqual(
    directory.identity('https://video.test/play?opt=1&url='),
    directory.identity('https://video.test/play?opt=2&url=')
  );
});
test('导入范围不随意扩大，变更后重新验证，导出保留平台及上游', () => {
  const candidate = { ...remote, upstream: 'Studio-A', platforms: ['优酷', '腾讯视频', '优酷'] };
  const parsed = parseFeed([candidate])[0];
  assert.equal(parsed.upstream, 'studio-a');
  assert.equal(directory.supports(parsed, '优酷'), true);
  assert.equal(directory.supports(parsed, '爱奇艺'), false);
  assert.equal(directory.supports(parsed, null), false);
  assert.throws(() => parseFeed([{ ...remote, upstream: 'https://secret.invalid' }]));
  assert.throws(() => parseFeed([{ ...remote, platforms: '优酷' }]));
  const data = planFeed(initial, [candidate]).state;
  const record = directory.snapshot(data).lines.at(-1);
  assert.deepEqual(record.platforms, parsed.platforms);
  assert.equal(record.upstream, 'studio-a');
  data.lines.at(-1).trial = false;
  const edited = planFeed(data, [{ ...candidate, platforms: ['爱奇艺'] }]).state.lines.at(-1);
  assert.equal(edited.trial, true);
  assert.deepEqual(edited.platforms, ['爱奇艺']);
});

/* ---------- catalog.js(云搜索请求与缓存) ----------
 * 模块经 window.VVPRO_CORE / VideoLibrary / CLOUD 取依赖,这里搭最小的浏览器环境。
 * 模块只加载一次,所以带着 1.x 的旧缓存键加载,后面的用例顺带验证它们会被清掉。 */
const makeStorage = (initial = {}) => {
  const map = new Map(Object.entries(initial));
  const writes = [];
  return {
    writes,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      writes.push(k);
      map.set(k, String(v));
    },
    removeItem: (k) => map.delete(k),
  };
};
const bytesOf = (obj) => new TextEncoder().encode(JSON.stringify(obj));
const respond = (chunks) => ({
  ok: true,
  headers: { get: () => null },
  body: {
    getReader() {
      let i = 0;
      return {
        read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }),
        cancel: async () => {},
      };
    },
  },
});
const legacy = makeStorage({ 'vvpro.cloudCache': JSON.stringify({ 狂飙: { t: 1, v: [] } }) });
global.localStorage = legacy;
global.window = {
  VVPRO_CORE: core,
  VideoLibrary: library,
  CLOUD: {
    SOURCES: [
      { id: 's1', name: '源一', protocol: 'cms', search: 'https://s1.test/api?wd=', detail: 'https://s1.test/api?ids=' },
    ],
    PROXIES: [(u) => u],
    TIMEOUT: 4000,
    CACHE_TTL: 6 * 3600e3,
  },
};
require('../VIP视频解析Pro/js/lib/catalog.js');
const catalog = global.window.Catalog;
const runSearch = async (q) => {
  let last;
  await new Promise((resolve) =>
    catalog.search(q, (state) => {
      last = state;
      if (!state.pending) resolve();
    })
  );
  // 搜索收尾时的 flush 在微任务里,等一拍再看落盘结果
  await new Promise((resolve) => setImmediate(resolve));
  return last;
};

test('catalog: 超过体积上限的响应按来源失败处理,不写缓存', async () => {
  const big = new Uint8Array(1.5 * 1024 * 1024);
  global.fetch = async () => respond([big, big]);
  const state = await runSearch('某片');
  assert.equal(state.failed, state.total);
  assert.equal(state.items.length, 0);
  assert.equal(legacy.writes.length, 0);
});

test('catalog: 一次搜索只在收尾时落盘,旧版扁平缓存键被清掉', async () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({
    vod_id: String(i + 1),
    vod_name: '剧 ' + (i + 1),
    vod_pic: '',
    vod_play_url: '第1集$https://cdn.test/' + (i + 1) + '/1.m3u8#第2集$https://cdn.test/' + (i + 1) + '/2.m3u8',
  }));
  global.fetch = async () => respond([bytesOf({ list: rows })]);
  const state = await runSearch('剧');
  assert.equal(state.failed, 0);
  // 30 条结果:详情只缓存前 24 条,展示列表排序后截到 12 条(既有行为)
  assert.ok(state.items.length > 0 && state.items.length <= 12);
  // 24 条详情 + 1 份搜索结果:以前是 25 次整份重写,现在每条来源收尾一次
  const cacheWrites = legacy.writes.filter((k) => k === 'vvpro.cloudCache');
  assert.equal(cacheWrites.length, 2);
  const stored = JSON.parse(legacy.getItem('vvpro.cloudCache'));
  assert.deepEqual(Object.keys(stored).sort(), ['detail', 'search']);
  assert.equal(Object.keys(stored.detail).length, 24);
  assert.equal(Object.keys(stored.search).length, 1);
  // 命中缓存后不再发请求
  let hits = 0;
  global.fetch = async () => {
    hits++;
    return respond([bytesOf({ list: rows })]);
  };
  const cached = await runSearch('剧');
  assert.equal(cached.cached, true);
  assert.equal(hits, 0);
});

require('../VIP视频解析Pro/js/config.js');
test('平台表: 每个平台都有 https 官网入口,入口域名落在识别规则内(首页入口与链接识别同源)', () => {
  const platforms = global.window.PLATFORMS;
  assert.ok(platforms.length >= 9);
  const names = new Set();
  for (const p of platforms) {
    assert.ok(!names.has(p.name), '平台名重复: ' + p.name);
    names.add(p.name);
    const u = new URL(p.home);
    assert.equal(u.protocol, 'https:', p.name);
    assert.equal(u.username + u.password, '', p.name + ' 的入口不应带凭据');
    // 从入口复制回来的播放页链接要能被本站认成该平台
    assert.ok(
      p.hosts.some((h) => u.hostname === h || u.hostname.endsWith('.' + h)),
      p.name + ' 的入口 ' + u.hostname + ' 不在识别规则 ' + p.hosts + ' 内'
    );
    assert.match(p.color, /^#[0-9a-f]{6}$/i);
  }
});
