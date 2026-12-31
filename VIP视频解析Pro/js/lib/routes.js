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

    function rank(rows, tried = [], previous) {
      const seen = new Set(tried);
      const families = new Set(rows.filter((r) => seen.has(r.id)).map((r) => r.family));
      return rows
        .filter((r) => !seen.has(r.id) && !r.paused && r.valid)
        .map((r) => {
          const localSpeed =
            r.state === 'up' && r.localMs > 0 ? 0.05 * Math.max(0, 1 - r.localMs / 2000) : 0;
          const health = { up: 0.12, unknown: 0, blocked: -0.2, down: -0.35 }[r.state] || 0;
          const score = r.feedback.score + health + localSpeed + (r.id === previous ? 0.04 : 0);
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
    return { trend, feedback, rank, metrics, DAY, health, fresh, automatic, coverage };
  })()
);
