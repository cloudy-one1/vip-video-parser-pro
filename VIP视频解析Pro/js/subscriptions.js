/* This UI only stages data. The app saves a complete directory on explicit apply. */
window.mountSubscriptions = function ({ $, el, button, getState, commit, manage, toast, playing }) {
  const api = window.LineDirectory,
    origin = location.origin;
  const uid = () =>
    'local-' + Array.from(crypto.getRandomValues(new Uint32Array(3)), (x) => x.toString(16)).join('-');
  const dialog = $('#sources'),
    form = $('#addSource'),
    status = $('#sourceStatus');
  const names = {
    add: '新增',
    update: '更新',
    remove: '移除',
    duplicate: '跳过重复',
    keep: '保留本机',
    ignored: '已在本机删除',
    detach: '转为本地',
  };
  let pending, task;
  function message(text, error = false) {
    status.textContent = text;
    status.classList.toggle('bad', error);
    if (error) status.scrollIntoView({ block: 'nearest' });
  }
  function reset() {
    task?.abort();
    task = null;
    pending = null;
    $('#sourceMain').inert = false;
    $('#sourceMain').hidden = false;
    $('#sourcePreview').hidden = true;
    $('#planList').replaceChildren();
    message('');
    dialog.scrollTop = 0;
  }
  function render() {
    const state = getState();
    $('#refreshFeeds').hidden = state.feeds.length < 2;
    $('#editDirectory').textContent = playing() ? '退出播放并管理 →' : '管理线路 →';
    $('#sourceCount').textContent =
      state.feeds.length +
      ' 个订阅 · ' +
      api.enabled(state).length +
      ' / ' +
      state.lines.length +
      ' 条已启用';
    const list = $('#sourceList');
    list.replaceChildren();
    for (const feed of state.feeds) {
      const entries = state.lines.filter((x) => x.source === feed.id);
      const row = el('div', null, 'feed-row'),
        info = el('div'),
        actions = el('div', null, 'row');
      info.append(
        el('strong', feed.name),
        el(
          'small',
          new URL(feed.url).host + ' · ' + entries.length + ' 条 · ' + new Date(feed.at).toLocaleString()
        )
      );
      actions.append(
        button('检查更新', () => load(feed)),
        button('退订', () => unsubscribe(feed, entries))
      );
      row.append(info, actions);
      list.append(row);
    }
    if (!state.feeds.length) list.append(el('div', '还没有订阅。也可以直接导入本地清单。', 'empty-feeds'));
  }
  function open() {
    $('#settings').close();
    reset();
    render();
    dialog.showModal();
  }
  $('#subscriptionsBtn').onclick = $('#settingsSources').onclick = open;
  $('#editDirectory').onclick = () => {
    dialog.close();
    manage();
  };
  dialog.addEventListener('close', () => {
    reset();
    form.reset();
  });
  $('#discardPlan').onclick = () => {
    reset();
    render();
  };

  function showPlan(title, plan) {
    pending = plan;
    $('#trialImport').hidden = !plan.changes.some((x) => ['add', 'update'].includes(x.kind));
    message('');
    $('#sourceMain').hidden = true;
    $('#sourcePreview').hidden = false;
    $('#planTitle').textContent = title;
    const totals = {};
    const afterLines = api.enabled(plan.state);
    const groups = api.families(afterLines, window.DEFAULT_LINES);
    const reviews = afterLines.filter((l) => l.trial).length;
    $('#sourceReview').textContent =
      '应用后启用 ' +
      afterLines.length +
      ' 条，按上游合并为 ' +
      new Set(groups.values()).size +
      ' 组，其中 ' +
      reviews +
      ' 条需按平台验证。' +
      (plan.notice || '');
    const list = $('#planList');
    list.replaceChildren();
    for (const { kind, before, after } of plan.changes) {
      totals[kind] = (totals[kind] || 0) + 1;
      const row = el('li'),
        info = el('div');
      const describe = (label, x) => {
        if (x)
          info.append(
            el(
              'strong',
              label +
                x.name +
                (x.group ? ' · ' + x.group : '') +
                (x.upstream ? ' · 上游 ' + x.upstream : '') +
                (x.platforms?.length ? ' · ' + x.platforms.join('、') : '') +
                (x.disabled ? ' · 停用' : '') +
                (x.pinned ? ' · 置顶' : '')
            ),
            el('code', x.prefix)
          );
      };
      describe(after ? '本机 · ' : '', before);
      describe(before ? '清单 · ' : '', after);
      if (after && groups.has(after.id)) {
        const peer = afterLines.find((x) => x.id !== after.id && groups.get(x.id) === groups.get(after.id));
        if (peer) info.append(el('small', '同组 · ' + peer.name));
      }
      row.append(el('span', names[kind], 'change-' + kind), info);
      list.append(row);
    }
    $('#planSummary').replaceChildren(
      ...Object.entries(totals).map(([k, v]) => el('span', names[k] + ' ' + v))
    );
    if (!plan.changes.length) $('#planSummary').textContent = '线路内容没有变化，确认后仅保存订阅信息。';
    $('#planNote').textContent =
      (playing() ? '本次播放继续沿用原线路，退出后生效。' : '') +
      '请核对每个接口的目标地址。取消不会改变本机线路。';
    $('#applyPlan').textContent = '确认应用';
    dialog.scrollTop = 0;
    $('#discardPlan').focus({ preventScroll: true });
  }
  function unsubscribe(feed, entries) {
    const make = (keep) => {
      const state = api.unsubscribe(getState(), feed.id, keep);
      const changes = entries.map((before) => ({
        kind: before.local || keep ? 'detach' : 'remove',
        before,
      }));
      showPlan('退订 · ' + feed.name, { state, changes });
      $('#planNote').textContent = '手动修改的线路始终保留。' + (playing() ? '退出当前播放后生效。' : '');
      if (!entries.length) $('#planSummary').textContent = '仅移除订阅信息。';
      const toggle = button(keep ? '同时移除未修改的线路' : '保留全部为本地线路', () => {
        try {
          make(!keep);
        } catch (e) {
          message(e.message, true);
        }
      });
      if (entries.some((x) => !x.local)) $('#planNote').append(toggle);
      $('#applyPlan').textContent = '确认退订';
    };
    make(true);
  }
  $('#applyPlan').onclick = () => {
    if (!pending) return;
    try {
      commit(pending.state);
      reset();
      form.reset();
      render();
      message(playing() ? '已保存，本次播放结束后生效。' : '已保存。可在「管理线路」中编辑或停用。');
    } catch (e) {
      message(e.message, true);
    }
  };

  async function readRemote(url, signal) {
    const response = await fetch(url, {
      signal,
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
    });
    if (!response.ok) throw Error('订阅服务返回 HTTP ' + response.status);
    if (Number(response.headers.get('content-length')) > api.MAX_BYTES) throw Error('订阅超过 256 KB');
    if (!response.body) throw Error('订阅内容为空');
    const reader = response.body.getReader(),
      decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0,
      text = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > api.MAX_BYTES) {
        await reader.cancel();
        throw Error('订阅超过 256 KB');
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  }
  async function load(feed, file) {
    const controller = (task = new AbortController());
    $('#sourceMain').inert = true;
    message(feed ? '正在读取订阅…' : '正在读取清单…');
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      if (file && file.size > api.MAX_BYTES) throw Error('线路文件不能超过 256 KB');
      const text = file
        ? new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
        : await readRemote(feed.url, controller.signal);
      if (task !== controller) return;
      const items = api.parse(text, origin, !!feed);
      const plan = api.plan(getState(), items, feed, uid, Date.now());
      showPlan(feed ? '订阅预览 · ' + feed.name : '导入预览 · ' + file.name, plan);
    } catch (e) {
      if (task !== controller) return;
      message(
        controller.signal.aborted
          ? '读取超时，请重试'
          : e instanceof TypeError
            ? '读取失败。请检查网络、UTF-8 编码和跨域权限，使用无重定向的 JSON 直链。'
            : e.message,
        true
      );
    } finally {
      clearTimeout(timer);
      if (task === controller) {
        task = null;
        $('#sourceMain').inert = false;
      }
    }
  }
  $('#refreshFeeds').onclick = async () => {
    if (task) return;
    const original = getState(),
      controller = (task = new AbortController());
    $('#sourceMain').inert = true;
    message('正在核对全部订阅…');
    const results = [],
      skipped = [];
    let cursor = 0;
    // Bound requests, apply in directory order so a slower source never loses priority.
    async function worker() {
      while (cursor < original.feeds.length && !controller.signal.aborted) {
        const index = cursor++,
          feed = original.feeds[index];
        const timer = new AbortController();
        const stop = () => timer.abort();
        controller.signal.addEventListener('abort', stop, { once: true });
        const deadline = setTimeout(stop, 12000);
        try {
          results[index] = api.parse(await readRemote(feed.url, timer.signal), origin, true);
        } catch {
          skipped.push(feed.name);
        } finally {
          clearTimeout(deadline);
          controller.signal.removeEventListener('abort', stop);
        }
      }
    }
    try {
      await Promise.all([worker(), worker(), worker()]);
      if (task !== controller) return;
      if (original !== getState()) throw Error('线路已更改，请重新预览');
      let state = original;
      const changes = [];
      for (const [index, feed] of original.feeds.entries()) {
        if (!results[index]) continue;
        try {
          const plan = api.plan(state, results[index], feed, uid, Date.now());
          state = plan.state;
          changes.push(...plan.changes);
        } catch {
          skipped.push(feed.name);
        }
      }
      if (state === original) throw Error('所有订阅均未更新，原有线路已保留。');
      state.feeds = original.feeds.map((feed) => state.feeds.find((x) => x.id === feed.id));
      showPlan(
        '批量核对 · ' +
          (original.feeds.length - skipped.length) +
          ' / ' +
          original.feeds.length +
          ' 个订阅',
        { state, changes, notice: skipped.length ? '未更新，保留原清单 · ' + skipped.join('、') : '' }
      );
    } catch (e) {
      if (task === controller) message(e.message, true);
    } finally {
      if (task === controller) {
        task = null;
        $('#sourceMain').inert = false;
      }
    }
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    try {
      const name = $('#sourceName').value.trim();
      if (!name) throw Error('请填写订阅名称');
      const url = api.address($('#sourceUrl').value, origin, true);
      if (getState().feeds.some((x) => x.url === url)) throw Error('此地址已订阅，请点击检查更新');
      load({ id: uid(), name, url, ignored: [] });
    } catch (err) {
      message(err.message, true);
    }
  };
  $('#importLines').onclick = () => $('#lineFile').click();
  $('#lineFile').onchange = (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) load(null, file);
  };
  $('#exportLines').onclick = () => {
    const blob = new Blob([JSON.stringify(api.snapshot(getState()), null, 2)], {
      type: 'application/json',
    });
    const a = el('a');
    a.download = 'vip-lines.json';
    a.href = URL.createObjectURL(blob);
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  function change(next) {
    try {
      commit(next);
    } catch (e) {
      toast(e.message, 'error');
    }
  }
  function editLine(line) {
    $('#editTitle').textContent = line ? '编辑线路' : '添加线路';
    $('#newLineName').value = line?.name || '';
    $('#newLinePrefix').value = line?.prefix || '';
    $('#newLineGroup').value = line?.group || '';
    $('#newLineTrial').checked = !line || !!line.trial;
    $('#upstreamKey').value = line?.upstream || '';
    $('#linePlatforms').value = (line?.platforms || []).join('、');
    $('#newLinePrefix').oninput = () => {
      if (line && $('#newLinePrefix').value !== line.prefix) $('#newLineTrial').checked = true;
    };
    $('#editHint').textContent =
      (line?.source ? '保存修改后，订阅更新将保留本机版本。' : '') +
      '用 {url} 指定链接位置，省略时会追加在接口末尾。';
    $('#editError').textContent = '';
    $('#addLineForm').onsubmit = (e) => {
      e.preventDefault();
      try {
        const state = getState();
        const name = $('#newLineName').value.trim(),
          group = $('#newLineGroup').value.trim();
        const prefix = api.address($('#newLinePrefix').value, origin, false, true);
        if (!name) throw Error('请填写线路名称');
        if (state.lines.some((x) => x !== line && api.identity(x.prefix) === api.identity(prefix)))
          throw Error('接口已存在，请修改地址');
        const scope = api.metadata(
          $('#upstreamKey').value.trim(),
          $('#linePlatforms')
            .value.split(/[、,，]/)
            .map((s) => s.trim())
            .filter(Boolean)
        );
        const trial = $('#newLineTrial').checked;
        if (
          line &&
          line.name === name &&
          line.prefix === prefix &&
          (line.group || '') === group &&
          (line.upstream || '') === scope.upstream &&
          JSON.stringify(line.platforms || []) === JSON.stringify(scope.platforms) &&
          !!line.trial === trial
        )
          return $('#lineEdit').close();
        const item = { ...(line || { id: uid() }), name, group, prefix, trial, ...scope };
        if (line?.source) item.local = true;
        const lines = line ? state.lines.map((x) => (x === line ? item : x)) : [...state.lines, item];
        $('#groupFilter').value = '';
        commit({ ...state, lines });
        $('#lineEdit').close();
      } catch (err) {
        $('#editError').textContent = err.message;
      }
    };
    $('#lineEdit').showModal();
  }
  $('#addLocalBtn').onclick = () => editLine(null);
  $('#resetLinesBtn').onclick = () => {
    if (!confirm('恢复内置线路的默认地址、顺序和启用状态？订阅和新增的本地线路会保留。')) return;
    const state = getState();
    const extras = state.lines.filter((x) => !window.DEFAULT_LINES.some((d) => d.id === x.id));
    const defaults = window.DEFAULT_LINES.filter(
      (d) => !extras.some((x) => api.identity(x.prefix) === api.identity(d.prefix))
    );
    change({ ...state, lines: [...defaults, ...extras] });
  };

  function renderEditor() {
    const state = getState(),
      filter = $('#groupFilter'),
      last = filter.value;
    const builtin = (line) => window.DEFAULT_LINES.some((d) => d.id === line.id);
    const groupOf = (line) => line.source || (builtin(line) ? 'default' : 'local');
    const feeds = new Map([
      ['default', '内置'],
      ['local', '本地'],
      ...state.feeds.map((x) => [x.id, x.name]),
    ]);
    const groups = new Set(state.lines.map((x) => x.group).filter(Boolean));
    const options = [
      ['', '全部线路'],
      ['off', '已停用'],
      ...[...feeds].map(([id, name]) => [id, '来源 · ' + name]),
      ...[...groups].map((g) => ['group:' + g, '分组 · ' + g]),
    ];
    filter.replaceChildren(...options.map(([key, name]) => new Option(name, key, false, key === last)));
    filter.onchange = renderEditor;
    const selected = filter.value;
    const list = $('#lineEditorList');
    list.replaceChildren();
    const ordered = [...state.lines].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
    for (const line of ordered) {
      if (
        selected &&
        !(selected === 'off'
          ? line.disabled
          : selected.startsWith('group:')
            ? line.group === selected.slice(6)
            : groupOf(line) === selected)
      )
        continue;
      const row = el('li', null, 'dir-row');
      row.dataset.id = line.id;
      const text = el('div');
      const meta = [
        feeds.get(groupOf(line)),
        line.local ? '本机修改' : '',
        line.group,
        line.disabled ? '已停用' : '',
        line.trial ? '需稳定验证' : '',
        line.upstream ? '上游 ' + line.upstream : '',
        line.platforms?.join('、'),
      ].filter(Boolean);
      text.append(el('strong', line.name), el('small', meta.join(' · ')), el('code', line.prefix));
      const actions = el('div', null, 'row');
      const patch = (props) =>
        change({ ...state, lines: state.lines.map((x) => (x === line ? { ...x, ...props } : x)) });
      const move = (dir) => {
        const lines = state.lines.slice();
        const i = lines.indexOf(line);
        let j = i + dir;
        while (lines[j] && !!lines[j].pinned !== !!line.pinned) j += dir;
        if (!lines[j]) return;
        [lines[i], lines[j]] = [lines[j], lines[i]];
        change({ ...state, lines });
      };
      const del = () => {
        if (!confirm('删除「' + line.name + '」？' + (line.source ? '后续订阅更新将忽略这条线路。' : '')))
          return;
        try {
          change(api.remove(state, line));
        } catch (e) {
          toast(e.message, 'error');
        }
      };
      const pin = button(line.pinned ? '取消置顶' : '置顶', () => patch({ pinned: !line.pinned }));
      const enable = button(line.disabled ? '启用' : '停用', () => patch({ disabled: !line.disabled }));
      pin.classList.toggle('on', !!line.pinned);
      const up = button('↑', () => move(-1)),
        down = button('↓', () => move(1));
      up.title = '上移';
      down.title = '下移';
      const peers = ordered.filter((x) => !!x.pinned === !!line.pinned);
      up.disabled = peers[0] === line;
      down.disabled = peers.at(-1) === line;
      if (!selected) actions.append(up, down);
      actions.append(
        pin,
        enable,
        button('编辑', () => editLine(line)),
        button('删除', del)
      );
      row.append(text, actions);
      list.append(row);
    }
    if (!list.children.length) list.append(el('li', '当前筛选下没有线路', 'empty-feeds'));
  }
  return renderEditor;
};
