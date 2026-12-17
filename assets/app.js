/**
 * DSH Hub 前端：读 data/plugins.json，渲染卡片、筛选、详情弹窗。
 * 无框架、无依赖，纯静态。
 */

const $ = (sel) => document.querySelector(sel);

const state = {
  data: null,
  plugins: [],
  query: '',
  category: 'all',
  sort: 'score',
  kind: 'all',
  tag: null,
};

const levelMeta = {
  clean: { cls: 'badge-ok', label: '静态检查通过' },
  review: { cls: 'badge-warn', label: '需复核' },
  risky: { cls: 'badge-danger', label: '高风险' },
};

const kindLabel = { bundle: '可直装', 'bundle-lite': '需手动装配', adjacent: '子包' };

const coverageLabel = {
  source: '已读入口源码',
  artifact: '仅构建产物（无法逐行核查）',
  none: '未取到入口文件',
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function fmtNum(n) {
  if (!n) return '0';
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(n);
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

function relTime(iso) {
  if (!iso) return '未知';
  const diff = Date.now() - new Date(iso).getTime();
  const day = 86_400_000;
  if (diff < day) return '今天';
  if (diff < 7 * day) return `${Math.floor(diff / day)} 天前`;
  if (diff < 30 * day) return `${Math.floor(diff / (7 * day))} 周前`;
  if (diff < 365 * day) return `${Math.floor(diff / (30 * day))} 个月前`;
  return `${Math.floor(diff / (365 * day))} 年前`;
}

/* ---------------- 渲染 ---------------- */

function renderStats() {
  const s = state.data.stats || {};
  const items = [
    ['收录插件', s.total ?? state.plugins.length],
    ['可直装', s.installable ?? 0],
    ['静态检查通过', s.clean ?? 0],
    ['需复核', s.review ?? 0],
  ];
  $('#hero-stats').innerHTML = items
    .map(([label, value]) => `<div class="stat"><b>${fmtNum(value)}</b><span>${esc(label)}</span></div>`)
    .join('');
}

function renderTabs() {
  const cats = state.data.categories || [];
  const total = state.plugins.length;
  const parts = [`<button class="tab" data-cat="all" aria-selected="${state.category === 'all'}">全部 <span>${total}</span></button>`];
  for (const c of cats) {
    if (!c.count) continue;
    parts.push(
      `<button class="tab" data-cat="${esc(c.id)}" aria-selected="${state.category === c.id}" title="${esc(c.desc || '')}">${esc(c.name)} <span>${c.count}</span></button>`,
    );
  }
  $('#tabs').innerHTML = parts.join('');
}

function renderActiveFilters() {
  const box = $('#active-filters');
  const bits = [];
  if (state.tag) bits.push(`<button class="chip-clear" data-clear="tag">标签：${esc(state.tag)} ×</button>`);
  if (state.query) bits.push(`<button class="chip-clear" data-clear="query">搜索：${esc(state.query)} ×</button>`);
  box.innerHTML = bits.join('');
}

function filtered() {
  const q = state.query.trim().toLowerCase();
  let list = state.plugins.slice();

  if (state.category !== 'all') list = list.filter((p) => p.category === state.category);
  if (state.kind === 'bundle') list = list.filter((p) => p.kind === 'bundle');
  if (state.kind === 'manual') list = list.filter((p) => p.kind !== 'bundle');
  if (state.tag) list = list.filter((p) => (p.tags || []).includes(state.tag));

  if (q) {
    list = list.filter((p) =>
      [p.name, p.owner, p.full_name, p.description, p.packageName, (p.tags || []).join(' '), (p.topics || []).join(' ')]
        .join(' ')
        .toLowerCase()
        .includes(q),
    );
  }

  const by = {
    score: (a, b) => (b.score ?? 0) - (a.score ?? 0) || (b.stars ?? 0) - (a.stars ?? 0),
    stars: (a, b) => (b.stars ?? 0) - (a.stars ?? 0),
    updated: (a, b) => new Date(b.pushed_at || 0) - new Date(a.pushed_at || 0),
    name: (a, b) => String(a.name).localeCompare(String(b.name)),
  };
  return list.sort(by[state.sort] || by.score);
}

function cardHtml(p) {
  const sec = levelMeta[p.security?.level] || levelMeta.review;
  const topics = (p.topics || []).slice(0, 4);
  return `
  <article class="card" data-id="${esc(p.id)}">
    ${p.isNew ? '<span class="badge-new">NEW</span>' : ''}
    <div class="card-head">
      <div>
        <div class="card-title">${esc(p.name)}</div>
        <div class="card-owner">${esc(p.owner)}</div>
      </div>
      <div class="card-stars" title="GitHub 星标">★ ${fmtNum(p.stars)}</div>
    </div>
    <p class="card-desc">${esc(p.description || '（仓库没有填写简介）')}</p>
    <div class="tags">
      <span class="tag tag-repo">${esc(p.repoTag || p.name)}</span>
      ${topics.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}
    </div>
    <div class="card-foot">
      <span class="badge ${p.kind === 'bundle' ? 'badge-ok' : 'badge-muted'}">${esc(kindLabel[p.kind] || p.kind)}</span>
      <span class="badge ${sec.cls}">${esc(sec.label)}</span>
      ${p.language ? `<span>${esc(p.language)}</span>` : ''}
      <span class="dot">·</span>
      <span>${relTime(p.pushed_at)}更新</span>
    </div>
  </article>`;
}

function renderGrid() {
  const list = filtered();
  $('#grid').innerHTML = list.map(cardHtml).join('');
  $('#empty').hidden = list.length > 0;
}

function render() {
  renderTabs();
  renderActiveFilters();
  renderGrid();
}

/* ---------------- 详情弹窗 ---------------- */

function modalHtml(p) {
  const sec = p.security || { level: 'review', findings: [] };
  const secMeta = levelMeta[sec.level] || levelMeta.review;
  const findings = (sec.findings || [])
    .map((f) => `<li data-w="${esc(f.weight)}">${esc(f.note)}</li>`)
    .join('');
  const compat = p.compatibility
    ? `${esc(p.compatibility.version)}（另 ${p.compatibility.count} 个版本标记兼容）`
    : '未声明兼容的 DSH 版本';

  return `
  <h3 id="modal-title">${esc(p.name)}</h3>
  <div class="owner">${esc(p.full_name)}${p.archived ? ' · 已归档' : ''}</div>
  <p>${esc(p.description || '（仓库没有填写简介）')}</p>

  <section>
    <h4>安装方式</h4>
    <div class="install-box">${esc(p.install)}</div>
    <dl class="kv" style="margin-top:12px">
      <dt>类型</dt><dd>${esc(kindLabel[p.kind] || p.kind)}</dd>
      <dt>包名</dt><dd>${p.packageName ? `<code>${esc(p.packageName)}</code>` : '—'}</dd>
      <dt>装配清单</dt><dd>${p.patch ? `<code>${esc(p.packageDir && p.packageDir !== '.' ? `${p.packageDir}/` : '')}${esc(p.patch.path)}</code>（${p.patch.entries || 0} 条 insert）` : '—'}</dd>
      <dt>兼容版本</dt><dd>${compat}</dd>
      <dt>许可证</dt><dd>${esc(p.license || '未声明')}</dd>
      <dt>更新时间</dt><dd>${fmtDate(p.pushed_at)}</dd>
      <dt>扫描覆盖</dt><dd>${esc(coverageLabel[sec.coverage] || '—')}</dd>
    </dl>
  </section>

  <section>
    <h4>安全筛查 · <span class="badge ${secMeta.cls}">${esc(secMeta.label)}</span></h4>
    ${findings ? `<ul class="findings">${findings}</ul>` : '<p style="color:var(--muted);font-size:13.5px;margin:0">未发现明显风险项。静态检查不等于安全审计。</p>'}
    ${sec.scannedFiles?.length ? `<p style="color:var(--muted);font-size:12.5px;margin-top:8px">已扫描：${sec.scannedFiles.map((f) => `<code>${esc(f)}</code>`).join(' ')}</p>` : ''}
  </section>

  <div class="modal-actions">
    <a class="btn btn-primary" href="${esc(p.url)}" target="_blank" rel="noopener">打开 GitHub 仓库</a>
    ${p.homepage ? `<a class="btn" href="${esc(p.homepage)}" target="_blank" rel="noopener">项目主页</a>` : ''}
  </div>`;
}

function openModal(p) {
  $('#modal-body').innerHTML = modalHtml(p);
  $('#modal').hidden = false;
  document.body.style.overflow = 'hidden';
}

function closeModal() {
  $('#modal').hidden = true;
  document.body.style.overflow = '';
}

/* ---------------- 事件 ---------------- */

function bind() {
  let timer;
  $('#q').addEventListener('input', (e) => {
    clearTimeout(timer);
    const v = e.target.value;
    timer = setTimeout(() => {
      state.query = v;
      renderActiveFilters();
      renderGrid();
    }, 120);
  });

  $('#sort').addEventListener('change', (e) => {
    state.sort = e.target.value;
    renderGrid();
  });

  $('#kind').addEventListener('change', (e) => {
    state.kind = e.target.value;
    renderGrid();
  });

  $('#tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.tab');
    if (!btn) return;
    state.category = btn.dataset.cat;
    render();
  });

  $('#active-filters').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-clear]');
    if (!btn) return;
    if (btn.dataset.clear === 'tag') state.tag = null;
    if (btn.dataset.clear === 'query') {
      state.query = '';
      $('#q').value = '';
    }
    render();
  });

  $('#grid').addEventListener('click', (e) => {
    const tag = e.target.closest('.tag:not(.tag-repo)');
    if (tag) {
      e.stopPropagation();
      state.tag = tag.textContent.trim();
      render();
      return;
    }
    const card = e.target.closest('.card');
    if (!card) return;
    const p = state.plugins.find((x) => x.id === card.dataset.id);
    if (p) openModal(p);
  });

  $('#modal').addEventListener('click', (e) => {
    if (e.target.dataset.close !== undefined) closeModal();
  });

  const indexUrl = 'https://flairamos.github.io/dsh-hub/market/index.json';
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-copy-index]');
    if (!btn) return;
    try {
      await navigator.clipboard.writeText(indexUrl);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = indexUrl;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    const old = btn.textContent;
    btn.textContent = '已复制';
    setTimeout(() => {
      btn.textContent = old;
    }, 1400);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#modal').hidden) closeModal();
  });
}

/* ---------------- 启动 ---------------- */

async function main() {
  try {
    const res = await fetch('data/plugins.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.data = await res.json();
  } catch (err) {
    $('#grid').innerHTML = `<p class="empty">数据加载失败：${esc(err.message)}。请先运行 <code>npm run crawl</code> 生成 data/plugins.json。</p>`;
    return;
  }

  state.plugins = state.data.plugins || [];
  renderStats();
  bind();
  render();

  const gen = state.data.generatedAt ? new Date(state.data.generatedAt) : null;
  $('#generated').textContent = gen
    ? `数据更新于 ${gen.toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })}`
    : '';
}

main();
