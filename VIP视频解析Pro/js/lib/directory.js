// Subscription documents contain data only. IDs used by the player are always local.
(function (api) {
  if (typeof module === 'object') module.exports = api;
  else window.LineDirectory = api;
})(
  (function () {
    const MAX_BYTES = 256 * 1024;
    function required(value, max, label) {
      if (
        typeof value !== 'string' ||
        !value.trim() ||
        value.length > max ||
        /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value)
      )
        throw Error(label + '无效或过长');
      return value.trim();
    }
    function address(value, origin, feed = false, allowHttp = false) {
      const raw = required(value, 2048, feed ? '订阅地址' : '接口地址');
      const invalid = () => {
        throw Error(
          feed
            ? '请填写有效的 HTTPS 订阅地址'
            : '接口须使用有效的外部 ' + (allowHttp ? 'HTTP(S)' : 'HTTPS') + ' 地址，且不能携带账号密码'
        );
      };
      if (!/^https?:\/\/[^/?#\\{}]+(?:[/?#]|$)/i.test(raw) || /[\s\\]/.test(raw)) invalid();
      let u;
      try {
        u = new URL(raw);
      } catch {
        invalid();
      }
      if (
        (u.protocol !== 'https:' && !allowHttp) ||
        u.username ||
        u.password ||
        (!feed && u.origin === origin)
      )
        invalid();
      if (feed) {
        if (raw.includes('{url}')) invalid();
        u.hash = '';
        return u.href;
      }
      if ((raw.match(/\{url\}/g) || []).length > 1 || /[{}]/.test(raw.replace('{url}', '')))
        throw Error('接口只能使用一个 {url} 占位符');
      // A link must never be substituted into the authority (host, user info or port).
      if (new URL(raw.replace('{url}', 'sample')).origin !== u.origin) invalid();
      if (!raw.includes('{url}') && !/^https?:\/\/[^/?#]+[/?#]/i.test(raw)) return raw + '/';
      return raw;
    }
    function identity(prefix) {
      try {
        // Compare normalized endpoints without rewriting the submitted address.
        const key = prefix.includes('{url}') ? prefix : prefix + '{url}';
        const u = new URL(key);
        u.hostname = u.hostname.replace(/\.$/, '');
        u.searchParams.sort();
        return u.href;
      } catch {
        return prefix;
      } // malformed legacy entries must remain editable
    }
    function metadata(upstream, platforms) {
      const upstreamKey =
        upstream === undefined || upstream === '' ? '' : required(upstream, 60, '上游标识').toLowerCase();
      if (upstreamKey && !/^[a-z0-9][a-z0-9._-]*$/.test(upstreamKey))
        throw Error('上游标识只支持字母、数字、点、短横线和下划线');
      if (platforms === undefined) platforms = [];
      if (!Array.isArray(platforms) || platforms.length > 20) throw Error('平台须为最多 20 项的数组');
      return {
        upstream: upstreamKey,
        platforms: [...new Set(platforms.map((s) => required(s, 30, '平台')))].sort(),
      };
    }
    // Host equality and declared upstream are both evidence for grouping.
    // A feed cannot split one host by inventing many provider identifiers.
    function families(lines, defaults = []) {
      const roots = new Map();
      const find = (key) => {
        let root = key;
        while (roots.has(root)) root = roots.get(root);
        while (roots.has(key)) {
          const parent = roots.get(key);
          roots.set(key, root);
          key = parent;
        }
        return root;
      };
      const host = (l) => {
        try {
          return 'host:' + new URL(l.prefix).hostname.replace(/\.$/, '');
        } catch {
          return 'bad:' + l.id;
        }
      };
      const links = new Map();
      for (const line of [...defaults, ...lines]) {
        const h = host(line),
          declared = defaults.includes(line) ? line.up : line.upstream;
        if (!declared) continue;
        const id = 'up:' + String(declared).toLowerCase();
        const a = find(h),
          b = find(id);
        if (a !== b) roots.set(a, b);
      }
      for (const line of lines) links.set(line.id, find(host(line)));
      return links;
    }
    function supports(line, platform) {
      return !line.platforms?.length || line.platforms.includes(platform);
    }
    function parse(text, origin, remote) {
      if (typeof text !== 'string' || new TextEncoder().encode(text).length > MAX_BYTES)
        throw Error('线路文件不能超过 256 KB');
      let doc;
      try {
        doc = JSON.parse(text.replace(/^\uFEFF/, ''));
      } catch {
        throw Error('无法读取 JSON，请检查文件或订阅内容');
      }
      const rows = Array.isArray(doc) ? doc : doc?.lines;
      if (
        !Array.isArray(rows) ||
        !rows.length ||
        rows.length > 200 ||
        (!Array.isArray(doc) && doc.version !== undefined && doc.version !== 1)
      )
        throw Error('请使用版本 1 的线路清单，包含 1 至 200 条线路');
      const ids = new Set(),
        urls = new Set();
      return rows.map((x, i) => {
        try {
          const key = required(x?.id ?? (remote ? '' : 'item-' + i), 80, '线路 ID');
          if (!/^[a-zA-Z0-9_.-]+$/.test(key) || ids.has(key)) throw Error('线路 ID 无效或重复');
          ids.add(key);
          const prefix = address(x.prefix, origin, false, !remote);
          const canonical = identity(prefix);
          if (urls.has(canonical)) throw Error('清单内的接口地址重复');
          urls.add(canonical);
          return {
            key,
            ...metadata(x.upstream, x.platforms),
            name: required(x.name, 60, '线路名'),
            prefix,
            group: x.group ? required(x.group, 30, '分组') : '',
            disabled: !remote && x.disabled === true,
            pinned: !remote && x.pinned === true,
          };
        } catch (e) {
          throw Error('第 ' + (i + 1) + ' 条 · ' + e.message);
        }
      });
    }
    function enabled(state) {
      return state.lines.filter((x) => !x.disabled).sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
    }
    function validate(state) {
      if (!enabled(state).length) throw Error('请至少保留一条启用的线路');
      if (state.lines.length > 200) throw Error('最多保留 200 条线路，请先精简清单');
      if (state.feeds.length > 20) throw Error('最多保留 20 个订阅');
      if (new TextEncoder().encode(JSON.stringify(snapshot(state), null, 2)).length > MAX_BYTES)
        throw Error('合并后线路配置超过 256 KB，请精简清单');
      return state;
    }
    function detach(line) {
      const { source, key, local, ...rest } = line;
      return rest;
    }
    // Build a complete candidate without mutating the active directory. An edited
    // subscription row remains local even if its owner removes it from the feed.
    function plan(state, items, feed, newId, at) {
      const changes = [];
      const lines = state.lines.map((x) => ({ ...x }));
      const feeds = state.feeds.filter((x) => x.id !== feed?.id);
      const report = (kind, before, after) => changes.push({ kind, before, after });
      if (feed) {
        feeds.push({ ...feed, at });
        const incoming = new Set(items.map((x) => x.key));
        for (let i = lines.length - 1; i >= 0; i--) {
          const old = lines[i];
          if (old.source !== feed.id || incoming.has(old.key)) continue;
          if (old.local) {
            report('keep', old);
            continue;
          }
          report('remove', old);
          lines.splice(i, 1);
        }
      }
      for (const item of items) {
        const i = feed ? lines.findIndex((x) => x.source === feed.id && x.key === item.key) : -1;
        const old = lines[i];
        if (feed?.ignored?.includes(item.key)) {
          report('ignored', null, item);
          continue;
        }
        if (old?.local) {
          report('keep', old, item);
          continue;
        }
        const conflict = lines.find((x) => x !== old && identity(x.prefix) === identity(item.prefix));
        if (conflict) {
          report('duplicate', conflict, item);
          continue;
        }
        const { key, ...values } = item;
        if (old) {
          const sameScope =
            (old.upstream || '') === item.upstream &&
            JSON.stringify(old.platforms || []) === JSON.stringify(item.platforms);
          if (
            sameScope &&
            old.prefix === item.prefix &&
            old.name === item.name &&
            (old.group || '') === item.group
          )
            continue;
          const next = {
            ...old,
            name: item.name,
            prefix: item.prefix,
            group: item.group,
            upstream: item.upstream,
            platforms: item.platforms,
            trial: !sameScope || old.prefix !== item.prefix || !!old.trial,
          };
          lines[i] = next;
          report('update', old, next);
        } else {
          const next = { ...values, trial: true, id: newId(), ...(feed ? { source: feed.id, key } : {}) };
          lines.push(next);
          report('add', null, next);
        }
      }
      return { state: validate({ lines, feeds }), changes };
    }
    function unsubscribe(state, id, keep) {
      return validate({
        feeds: state.feeds.filter((x) => x.id !== id),
        lines: state.lines
          .filter((x) => x.source !== id || keep || x.local)
          .map((x) => (x.source === id ? detach(x) : x)),
      });
    }
    function remove(state, line) {
      return validate({
        lines: state.lines.filter((x) => x.id !== line.id),
        feeds: state.feeds.map((feed) =>
          feed.id === line.source ? { ...feed, ignored: [...(feed.ignored || []), line.key] } : feed
        ),
      });
    }
    function snapshot(state) {
      return {
        version: 1,
        lines: state.lines.map(({ id, name, prefix, disabled, pinned, group, upstream, platforms }) => ({
          ...(upstream ? { upstream } : {}),
          ...(platforms?.length ? { platforms } : {}),
          id,
          name,
          prefix,
          disabled: !!disabled,
          pinned: !!pinned,
          group: group || '',
        })),
      };
    }
    return {
      MAX_BYTES,
      parse,
      address,
      identity,
      enabled,
      validate,
      plan,
      unsubscribe,
      remove,
      snapshot,
      families,
      metadata,
      supports,
    };
  })()
);
