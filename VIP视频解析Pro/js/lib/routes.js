// Shared by the browser and Node tests. Dates are UTC, like the daily job.
(function (api) {
  if (typeof module === 'object') module.exports = api;
  else window.RouteEngine = api;
})(
  (function () {
    const DAY = 86400000;
    const ttl = { tool: 72 * 3600000, gateway: 15 * 60000, browser: 10 * 60000 };
    function fresh(source, time, now) {
      const age = now - time;
      return Number.isFinite(time) && age >= 0 && age <= ttl[source];
    }

    // A no-cors response can be an error page. Keep its timing separate from HTTP evidence.
    function health(records, now) {
      const current = (key) => {
        const r = records?.[key];
        return r && fresh(key, r.at, now) ? r : null;
      };
      const local = current('browser');
      const gateway = current('gateway');
      const daily = current('tool');
      const http = [gateway, daily].find((r) => ['up', 'blocked', 'down'].includes(r?.status));
      const unreachable = local?.status === 'down';
      const best = unreachable ? local : http || local;
      return {
        ...best,
        status: unreachable ? 'down' : http?.status || 'unknown',
        localMs: !unreachable && local?.ms > 0 ? local.ms : 0,
        local,
        http,
      };
    }

    function trend(daily, id, at) {
      const end = Date.parse(at);
      const days = Array.from({ length: 30 }, (_, i) => {
        const date = new Date((Number.isFinite(end) ? end : Date.now()) - (29 - i) * DAY)
          .toISOString()
          .slice(0, 10);
        return { date, state: daily?.[date]?.[id] || 'unknown' };
      });
      const week = days.slice(-7).filter((x) => x.state !== 'unknown');
      const up = week.filter((x) => x.state === 'up').length;
      const changes = days.filter(
        (x, i) =>
          i && x.state !== 'unknown' && days[i - 1].state !== 'unknown' && x.state !== days[i - 1].state
      );
      return {
        days,
        up,
        count: week.length,
        changes,
        paused: days.slice(-3).every((x) => x.state === 'down'),
      };
    }

    // Keep only known outcomes. Neutral loads, aborted requests and skipped lines are not votes.
    function feedback(events, id, platform, now, runs = []) {
      let positive = 0,
        total = 0,
        ok = 0,
        count = 0,
        matched = 0,
        timeouts = 0;
      for (const e of events) {
        const age = now - e.at;
        if (e.id !== id || !(age >= 0 && age < 30 * DAY)) continue;
        const same = platform && e.platform === platform;
        const weight = (same ? 3 : 1) * 2 ** (-age / (7 * DAY));
        total += weight;
        if (e.kind === 'ok') {
          positive += weight;
          ok++;
        }
        if (e.kind === 'timeout') timeouts++;
        if (same) matched++;
        count++;
      }
      // One win and one loss as prior so a single old vote cannot dominate.
      // Give repeated buffering on the same platform a small, short-lived
      // influence. Never turn a network stall into a negative user vote.
      const affected = runs.filter(
        (r) =>
          platform &&
          r.platform === platform &&
          now >= r.at &&
          now - r.at < 7 * DAY &&
          Array.isArray(r.stalledLines) &&
          r.stalledLines.includes(id)
      );
      const penalty = Math.min(
        0.15,
        affected.reduce((n, r) => n + 0.06 * 2 ** (-(now - r.at) / (2 * DAY)), 0)
      );
      return { ok, count, matched, timeouts, score: Math.max(0, (positive + 1) / (total + 2) - penalty) };
    }

    // Only IDs from recognized public page formats go to a platform embed.
    // Never forward a page's query string, hash or a user-supplied host.
    const players = [
      { id: 'official-bili', platform: '哔哩哔哩', prefix: 'https://player.bilibili.com/player.html?' },
      { id: 'official-qq', platform: '腾讯视频', prefix: 'https://v.qq.com/txp/iframe/player.html?vid=' },
      { id: 'official-youku', platform: '优酷', prefix: 'https://player.youku.com/embed/' },
    ].map((p) => ({ ...p, name: p.platform + '官方播放器', candidate: true }));
    function embed(url) {
      let u;
      try {
        u = new URL(url);
      } catch {
        return null;
      }
      if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.port) return null;
      const host = u.hostname,
        path = u.pathname;
      let match;
      const make = (i, value) => ({ ...players[i], target: players[i].prefix + value });
      if (
        /^(?:www\.|m\.)?bilibili\.com$/.test(host) &&
        (match = path.match(/^\/video\/(BV[0-9A-Za-z]{10}|av[1-9]\d{0,15})\/?$/))
      ) {
        const p = u.searchParams.get('p');
        if (p !== null && !/^[1-9]\d{0,4}$/.test(p)) return null;
        const id = match[1];
        return make(
          0,
          (id.startsWith('BV') ? 'bvid=' + id : 'aid=' + id.slice(2)) + (p ? '&p=' + p : '') + '&autoplay=0'
        );
      }
      if (
        host === 'v.qq.com' &&
        (match = path.match(/^\/x\/(?:cover\/[a-zA-Z0-9]+|page)\/([a-zA-Z0-9]{11})\.html$/))
      )
        return make(1, match[1]);
      if (
        host === 'v.youku.com' &&
        (match = path.match(/^\/v_show\/id_([A-Za-z0-9_-]{6,64}={0,2})\.html$/))
      )
        return make(2, match[1]);
      return null;
    }
    const hlsPlayers = [
      { id: 'yutu', name: '玉兔', prefix: 'https://yutujx.com/?url=', encode: true },
      { id: 'xinlang', name: '新浪解析', prefix: 'https://www.xinlangjiexi.com/m3u8/?url=' },
      { id: 'jisu', name: '极速解析', prefix: 'https://jisuzyjx.com/play/?url=' },
    ];
    function sampleStatus(samples, id, now) {
      const days = Array.from(
        { length: 4 },
        (_, i) => samples?.[new Date(now - i * DAY).toISOString().slice(0, 10)]?.[id]
      );
      // The daily workflow may not have run yet today. Never bridge a missing day.
      if (!days[0]) days.shift();
      // 只作提示、不禁用:样片在海外服务器上测,未通过不代表用户本地不可用。
      if (days.slice(0, 3).every((value) => value === 'failure')) return '连续未通过';
      return days[0] === 'success' ? '样片通过' : days[0] === 'failure' ? '样片未通过' : '暂无样片记录';
    }
    function publicHls(url) {
      try {
        const u = new URL(url);
        return (
          u.protocol === 'https:' &&
          !/[?&#]/.test(url) &&
          !u.search &&
          !u.hash &&
          !u.port &&
          !u.username &&
          !u.password &&
          /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(u.hostname) &&
          !/\.(?:local|localhost|internal|lan|home|arpa)$/i.test(u.hostname) &&
          /\.m3u8$/i.test(u.pathname)
        );
      } catch {
        return false;
      }
    }
    const tierNames = { core: '核心', backup: '备用', trial: '待验证', paused: '暂停' };
    function pool(events, id, platform, now, candidate = false) {
      const outcomes = events
        .filter(
          (e) => e.id === id && (e.platform || '') === platform && e.at <= now && now - e.at < 30 * DAY
        )
        .sort((a, b) => b.at - a.at);
      const recent = outcomes.filter((e) => now - e.at < 7 * DAY);
      // A page load or a manual skip never creates an outcome.
      const failed = recent.findIndex((e) => e.kind === 'ok');
      const streak = failed < 0 ? recent.length : failed;
      const wins = new Set();
      for (const e of outcomes) {
        if (e.kind !== 'ok') break;
        if (['frames', 'manual'].includes(e.stable) && Number.isFinite(e.runAt)) wins.add(e.runAt);
      }
      const tier =
        streak >= 3 ? 'paused' : wins.size >= 2 ? 'core' : candidate && !wins.size ? 'trial' : 'backup';
      return { tier, streak, wins: wins.size };
    }
    // Final outcome per run and line. A later failure supersedes an earlier OK.
    // Neutral skips and short confirmations never become failed playback tests.
    function qualityIndex(log, now) {
      const cells = new Map();
      function cell(id, platform) {
        const key = JSON.stringify([id, platform || '']);
        if (!cells.has(key))
          cells.set(key, {
            last: new Map(),
            loads: [],
            first: [],
            watch: 0,
            stall: 0,
            stalls: 0,
            longest: 0,
            tries: 0,
          });
        return cells.get(key);
      }
      const fresh = (r) => Number.isFinite(r?.at) && now >= r.at && now - r.at < 30 * DAY;
      for (const [index, e] of log.events.entries()) {
        if (
          !fresh(e) ||
          !(
            e.kind === 'ok' ||
            [
              'timeout',
              'preflight',
              'mediaError',
              'black',
              'error',
              'wrong',
              'ads',
              'stall',
              'stuck',
            ].includes(e.kind)
          )
        )
          continue;
        const c = cell(e.id, e.platform),
          key = e.runAt ?? 'legacy' + index;
        if (!c.last.has(key) || c.last.get(key).at <= e.at) c.last.set(key, e);
      }
      for (const run of log.runs) {
        if (!fresh(run) || !Array.isArray(run.samples)) continue;
        for (const sample of run.samples) {
          if (!sample?.id) continue;
          const c = cell(sample.id, run.platform);
          c.tries++;
          for (const k of ['watch', 'stall', 'stalls'])
            if (Number.isFinite(sample[k]) && sample[k] > 0) c[k] += sample[k];
          if (Number.isFinite(sample.longest)) c.longest = Math.max(c.longest, sample.longest);
          if (Number.isFinite(sample.loadMs)) c.loads.push(sample.loadMs);
          if (Number.isFinite(sample.firstMs)) c.first.push(sample.firstMs);
        }
      }
      function median(values) {
        if (!values.length) return null;
        values.sort((a, b) => a - b);
        return (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
      }
      const summaries = new Map();
      for (const [key, c] of cells) {
        const records = [...c.last.values()];
        const good = records.filter((e) => e.kind === 'ok');
        const observed = good.filter((e) => e.stable === 'frames').length;
        const manual = good.filter((e) => e.stable === 'manual').length;
        const stable = observed + manual,
          failed = records.length - good.length,
          judged = stable + failed;
        const loadMs = median(c.loads),
          firstMs = median(c.first);
        const stallRatio = c.watch + c.stall ? c.stall / (c.watch + c.stall) : null;
        // Shrink tiny samples towards neutral. Timing penalties are bounded and
        // apply only after at least one independently confirmed stable result.
        const bonus = judged ? 0.7 * ((stable + 1) / (judged + 2) - 0.5) : 0;
        const penalty = stable
          ? (firstMs > 10000 ? 0.04 : 0) +
            (loadMs > 8000 ? 0.04 : 0) +
            (c.watch + c.stall >= 30000 && stallRatio >= 0.03 ? 0.08 : 0)
          : 0;
        summaries.set(key, {
          tries: c.tries,
          observed,
          manual,
          stable,
          failed,
          judged,
          unverified: good.length - stable,
          rate: judged ? stable / judged : null,
          loadMs,
          firstMs,
          stallRatio,
          stalls: c.stalls,
          longest: c.longest,
          adjustment: bonus - penalty,
        });
      }
      return (id, platform) => summaries.get(JSON.stringify([id, platform || ''])) || null;
    }

    function rank(rows, tried = [], previous) {
      const seen = new Set(tried);
      const families = new Set(rows.filter((r) => seen.has(r.id)).map((r) => r.family));
      return rows
        .filter((r) => !seen.has(r.id) && !r.paused && r.valid && r.tier !== 'trial' && !r.trialOnly)
        .map((r) => {
          const localSpeed =
            r.state === 'up' && r.localMs > 0 ? 0.05 * Math.max(0, 1 - r.localMs / 2000) : 0;
          const health = { up: 0.12, unknown: 0, blocked: -0.2, down: -0.35 }[r.state] || 0;
          const score =
            r.feedback.score +
            health +
            localSpeed +
            (r.id === previous ? 0.04 : 0) +
            (r.quality?.adjustment || 0);
          return {
            ...r,
            score,
            repeat: families.has(r.family),
            weak: r.state === 'down' || r.state === 'blocked',
          };
        })
        .sort(
          (a, b) =>
            Number(a.weak) - Number(b.weak) ||
            Number(a.recent) - Number(b.recent) ||
            Number(a.repeat) - Number(b.repeat) ||
            Number(b.tier === 'core') - Number(a.tier === 'core') ||
            b.score - a.score
        );
    }
    function metrics(runs) {
      const confirmed = runs.filter((r) => Number.isFinite(r.ms));
      const mean = (key) =>
        confirmed.length ? confirmed.reduce((n, r) => n + r[key], 0) / confirmed.length : null;
      return {
        total: runs.length,
        first: confirmed.filter((r) => r.attempt === 1).length,
        confirmed: confirmed.length,
        elapsed: mean('ms'),
        switches: mean('switches'),
      };
    }
    function automatic(rows) {
      return rows.find((r) => !r.weak && !r.recent);
    }
    function coverage(rows, events) {
      const candidates = rank(rows).filter((r) => !r.weak && !r.recent);
      const latest = new Map();
      for (const event of events)
        if (!latest.has(event.id) || latest.get(event.id).at <= event.at) latest.set(event.id, event);
      const count = (list) => new Set(list.map((r) => r.family)).size;
      return {
        candidates: candidates.length,
        groups: count(candidates),
        confirmed: count(candidates.filter((r) => latest.get(r.id)?.kind === 'ok')),
      };
    }
    return {
      trend,
      feedback,
      rank,
      metrics,
      DAY,
      health,
      fresh,
      automatic,
      coverage,
      embed,
      players,
      pool,
      tierNames,
      qualityIndex,
      publicHls,
      hlsPlayers,
      sampleStatus,
    };
  })()
);
