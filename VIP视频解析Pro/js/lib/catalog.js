/* Independent search sessions. Stop outstanding requests when leaving a search. */
(function () {
  const config = window.CLOUD;
  const { parseEpisodes, rankCloudResults } = window.VVPRO_CORE;
  const { valid } = window.VideoLibrary;
  const cacheKey = 'vvpro.cloudCache';
  const put = (key, val) => {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch {
      /* optional cache */
    }
  };
  const get = (key, fallback) => {
    try {
      return JSON.parse(localStorage.getItem(key)) || fallback;
    } catch {
      return fallback;
    }
  };
  let cache = get(cacheKey, {});
  let preferred = get('vvpro.proxyIdx', 0) | 0;
  let session;
  function cancel() {
    session?.abort();
  }
  function reset() {
    cancel();
    session = new AbortController();
    return session.signal;
  }
  function prune() {
    if (typeof cache !== 'object' || Array.isArray(cache)) cache = {};
    for (const kind of ['search', 'detail']) {
      cache[kind] = Object.fromEntries(
        Object.entries(cache[kind] || {})
          .filter(([, v]) => v && Date.now() - v.t < config.CACHE_TTL)
          .sort((a, b) => b[1].t - a[1].t)
          .slice(0, 80)
      );
    }
  }
  prune();
  function lookup(kind, key) {
    const hit = cache[kind][key];
    return hit && Date.now() - hit.t < config.CACHE_TTL ? hit.v : null;
  }
  function save(kind, key, v) {
    cache[kind] = { ...cache[kind], [key]: { t: Date.now(), v } };
    prune();
    put(cacheKey, cache);
  }
  function clear() {
    cancel();
    cache = { search: {}, detail: {} };
    put(cacheKey, cache);
  }
  const keyOf = (c) => c.src + ':' + c.id;
  async function request(url, signal) {
    const start = preferred;
    const deadline = Date.now() + 15000;
    const routes = config.PROXIES;
    for (let k = 0; k < routes.length && !signal.aborted && Date.now() < deadline; k++) {
      const i = (Math.abs(start) + k) % routes.length;
      const ctrl = new AbortController();
      const stop = () => ctrl.abort();
      const timer = setTimeout(stop, Math.min(config.TIMEOUT, 4800, deadline - Date.now()));
      signal.addEventListener('abort', stop, { once: true });
      try {
        const r = await fetch(routes[i](url), {
          signal: ctrl.signal,
          cache: 'no-store',
          referrerPolicy: 'no-referrer',
        });
        if (!r.ok) continue;
        const data = await r.json();
        if (!Array.isArray(data?.list)) continue;
        preferred = i;
        put('vvpro.proxyIdx', i);
        return data.list;
      } catch {
        /* try next route within the same deadline */
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
      }
    }
    throw Error('服务连接失败');
  }
  function info(x) {
    return {
      name: x.vod_name || '',
      episodes: parseEpisodes(x.vod_play_url || '').filter((ep) => valid(ep.url)),
    };
  }
  async function source(src, q, signal) {
    const rows = await request(src.search + encodeURIComponent(q), signal);
    if (signal.aborted) return [];
    return rows
      .filter(Boolean)
      .slice(0, 24)
      .flatMap((x) => {
        const suggest = src.protocol === 'suggest';
        const name = suggest ? x.name : x.vod_name;
        const id = suggest ? x.id : x.vod_id;
        if (!name || !id) return [];
        const item = {
          id: String(id),
          name: String(name),
          pic: (suggest ? x.pic : x.vod_pic) || '',
          src: src.id,
        };
        if (!suggest) {
          const detail = info(x);
          if (detail.episodes.length) save('detail', keyOf(item), detail);
        }
        return [item];
      });
  }
  async function search(q, update, refresh = false) {
    const signal = reset();
    const hit = !refresh && lookup('search', q);
    if (hit?.length)
      return update({ items: rankCloudResults(hit, q), cached: true, pending: 0, failed: 0 });
    const batches = [];
    let pending = config.SOURCES.length,
      failed = 0;
    await Promise.all(
      config.SOURCES.map(async (src, index) => {
        try {
          batches[index] = await source(src, q, signal);
        } catch {
          failed++;
        }
        if (signal.aborted) return;
        pending--;
        const seen = new Set();
        const list = batches.flat().filter((x) => {
          const key = x.name.replace(/\s+/g, '');
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        if (!pending && !failed && list.length) save('search', q, list);
        update({ items: rankCloudResults(list, q), pending, failed, total: config.SOURCES.length });
      })
    );
  }
  async function detail(cand, refresh = false) {
    const signal = reset();
    const key = keyOf(cand);
    const hit = !refresh && lookup('detail', key);
    if (hit?.episodes?.length) return hit;
    const src = config.SOURCES.find((s) => s.id === cand.src);
    if (!src) throw Error('来源已更改，请重新搜索');
    const rows = await request(src.detail + encodeURIComponent(cand.id), signal);
    if (!rows[0]) throw Error('未找到剧集信息');
    const out = info(rows[0]);
    if (out.episodes.length && !signal.aborted) save('detail', key, out);
    return out;
  }
  window.Catalog = { search, detail, cancel, clear, keyOf };
})();
