// This view only reads local measurements. Opening it never probes a provider.
window.mountQualityMatrix = function ({ $, el, button, engine, openData }) {
  const matrix = $('#matrix'),
    scope = $('#matrixScope'),
    table = $('#matrixTable');
  let data, selected;
  const nameOf = (p) => p || '其他平台';
  const time = (v) => (Number.isFinite(v) ? (v / 1000).toFixed(1) + ' 秒' : '—');
  const percent = (v) => (Number.isFinite(v) ? Math.round(v * 100) + '%' : '—');
  function inspect(btn, row, platform) {
    if (selected) selected.setAttribute('aria-pressed', 'false');
    selected = btn;
    btn.setAttribute('aria-pressed', 'true');
    const box = $('#matrixInspector'),
      q = row.quality;
    const header = el('div', null, 'row');
    header.append(
      el('strong', row.name + ' · ' + nameOf(platform)),
      el('span', engine.tierNames[row.tier], 'tier-' + row.tier)
    );
    const details = el('div', null, 'matrix-stats');
    for (const [label, value] of [
      ['稳定率', percent(q?.rate)],
      ['页面加载', time(q?.loadMs)],
      ['首次画面', time(q?.firstMs)],
      ['长卡顿占比', percent(q?.stallRatio)],
      ['最长连续画面', time(q?.longest || null)],
    ]) {
      const stat = el('div');
      stat.append(el('small', label), el('strong', value));
      details.append(stat);
    }
    const notes = el('div', null, 'hint');
    notes.textContent = q
      ? '稳定 ' +
        q.observed +
        ' 次来自连续画面、' +
        q.manual +
        ' 次来自手动确认 · 明确失败 ' +
        q.failed +
        ' 次 · 仅确认能播 ' +
        q.unverified +
        ' 次。加载和首次画面取中位数。'
      : '还没有本机播放记录。';
    box.replaceChildren(header, details, notes);
    const valid = data.currentPlatform === platform && data.canPlay(row.id);
    if (valid) box.append(button('试播当前链接', () => data.start(row.id), 'primary'));
    else box.append(el('span', '在首页粘贴该平台的授权链接，退出播放后可试播。', 'hint'));
  }
  function render() {
    const rows = new Map(),
      columns = data.columns;
    for (const [ci, col] of columns.entries()) {
      for (const row of col.rows) {
        if (!rows.has(row.id)) rows.set(row.id, { name: row.name, cells: new Map() });
        rows.get(row.id).cells.set(ci, row);
      }
    }
    const head = el('thead'),
      h = el('tr'),
      body = el('tbody');
    const label = el('th', '线路 / 平台');
    h.append(label);
    for (const col of columns) {
      const th = el('th', nameOf(col.platform));
      const groups = new Set(
        col.rows
          .filter(
            (r) =>
              !r.paused &&
              !r.recent &&
              r.valid &&
              ['backup', 'core'].includes(r.tier) &&
              r.evidence.wins > 0
          )
          .map((r) => r.family)
      );
      th.append(el('small', '稳定 ' + groups.size + ' 组', groups.size >= 2 ? 'tier-core' : 'tier-trial'));
      h.append(th);
    }
    head.append(h);
    let initial, first;
    for (const { name, cells } of rows.values()) {
      const line = [...cells.values()];
      if (scope.value === 'trial' && !line.some((r) => r.trialOnly)) continue;
      if (scope.value === 'tested' && !line.some((r) => r.quality)) continue;
      const tr = el('tr'),
        th = el('th', name);
      th.scope = 'row';
      tr.append(th);
      for (const [ci, { platform }] of columns.entries()) {
        const td = el('td'),
          r = cells.get(ci);
        if (!r) td.textContent = '—';
        else {
          const q = r.quality;
          const status = q?.judged ? q.stable + '/' + q.judged : q ? '未确认' : '未测';
          const btn = button(status, () => inspect(btn, r, platform), 'cell-' + r.tier);
          btn.append(el('small', engine.tierNames[r.tier]));
          btn.setAttribute(
            'aria-label',
            [name, nameOf(platform), status, engine.tierNames[r.tier]].join(' · ')
          );
          btn.setAttribute('aria-pressed', 'false');
          td.append(btn);
          first ??= btn;
          if (!initial && platform === data.currentPlatform && data.canPlay(r.id)) initial = btn;
        }
        tr.append(td);
      }
      body.append(tr);
    }
    table.replaceChildren(head, body);
    $('#matrixIntro').textContent = body.rows.length
      ? '显示 ' + body.rows.length + ' 条线路 · 选择一格查看证据或试播当前链接。'
      : '没有符合筛选条件的线路。';
    selected = null;
    $('#matrixInspector').hidden = !first;
    if (first) (initial || first).click();
    table.parentElement.scrollTop = table.parentElement.scrollLeft = 0;
  }
  $('#matrixBtn').onclick = () => {
    data = openData();
    scope.value = 'all';
    render();
    matrix.showModal();
  };
  matrix.addEventListener('close', () => {
    data = null;
    selected = null;
    table.replaceChildren();
    $('#matrixInspector').replaceChildren();
  });
  scope.onchange = render;
  $('#exportMatrix').onclick = () => {
    const entries = [];
    for (const { rows, platform } of data.columns)
      for (const r of rows) {
        const { adjustment, ...stats } = r.quality || {};
        entries.push({
          id: r.id,
          platform: nameOf(platform),
          tier: r.tier,
          stats: r.quality ? stats : null,
        });
      }
    const a = el('a');
    a.href = URL.createObjectURL(
      new Blob([JSON.stringify({ days: 30, exportedAt: new Date().toISOString(), entries }, null, 2)], {
        type: 'application/json',
      })
    );
    a.download = 'playback-matrix.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
};
