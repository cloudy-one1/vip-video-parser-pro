/* Persistent data only. Never import executable markup or local file references. */
(function (api) {
  if (typeof module === 'object') module.exports = api;
  else window.VideoLibrary = api;
})(
  (function () {
    const valid = (url) => {
      if (typeof url !== 'string' || url.length > 8192) return false;
      try {
        const u = new URL(url);
        return /^https?:$/.test(u.protocol) && !u.username && !u.password;
      } catch {
        return false;
      }
    };
    const direct = (url) => valid(url) && /\.(m3u8|mp4|webm|m4v|ogv|mov)$/i.test(new URL(url).pathname);
    const short = (x) => (typeof x === 'string' ? x.slice(0, 240) : '');
    const number = (x) => (Number.isFinite(x) && x > 0 ? x : 0);
    function clean(x) {
      if (!x || !valid(x.url)) return null;
      const duration = number(x.duration);
      return {
        url: x.url,
        title: short(x.title),
        time: number(x.time),
        duration,
        position: Math.min(number(x.position), duration),
        ended: x.ended === true,
        platform: short(x.platform),
        lineId: short(x.lineId),
        pic: valid(x.pic) ? x.pic : '',
        series: short(x.series),
        name: short(x.name),
      };
    }
    function merge(current, incoming, key = 'url', limit = Infinity) {
      const map = new Map();
      for (const raw of [...current, ...incoming]) {
        const x = clean(raw);
        if (!x || !x[key]) continue;
        const old = map.get(x[key]);
        if (!old || old.time < x.time) map.set(x[key], x);
      }
      return [...map.values()].sort((a, b) => b.time - a.time).slice(0, limit);
    }
    function read(raw, legacy = []) {
      const old = Array.isArray(legacy) ? legacy : [];
      const data = raw || { history: old, favorites: old.filter((x) => x && x.fav), following: [] };
      if (![data.history, data.favorites, data.following].every(Array.isArray)) throw Error('片库格式错误');
      return {
        history: merge([], data.history, 'url', 50),
        favorites: merge([], data.favorites),
        following: merge([], data.following, 'series'),
      };
    }
    const clock = (seconds) => {
      const n = Math.floor(number(seconds));
      return (
        (n >= 3600 ? Math.floor(n / 3600) + ':' : '') +
        [Math.floor(n / 60) % 60, n % 60].map((v) => String(v).padStart(2, '0')).join(':')
      );
    };
    return { valid, direct, clean, merge, read, clock };
  })()
);
