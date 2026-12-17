/**
 * 生成 docs/INDEX.md：把索引同步成仓库里可读的 Markdown 清单。
 *
 * 页面（index.html）是给人逛的，这份 Markdown 是给人 diff 和 grep 的：
 * 每天自动更新时，PR 的 diff 就是「今天新增/移除了哪些插件」。
 *
 * 单独运行：node scripts/markdown.mjs
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const KIND_LABEL = {
  bundle: '可直装',
  'bundle-lite': '需手动装配',
  adjacent: '子包',
};

const LEVEL_LABEL = {
  clean: '✅ 通过',
  review: '⚠️ 需复核',
  risky: '⛔️ 高风险',
};

const CATEGORY_ORDER = [
  'ui',
  'integration',
  'model',
  'memory',
  'workflow',
  'dev',
  'media',
  'tool',
  'other',
];

function escapeCell(s) {
  return String(s ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim();
}

function shortDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toISOString().slice(0, 10);
}

export function renderIndex(data) {
  const plugins = data.plugins || [];
  const stats = data.stats || {};
  const byCat = new Map();
  for (const p of plugins) {
    if (!byCat.has(p.category)) byCat.set(p.category, []);
    byCat.get(p.category).push(p);
  }

  const cats = (data.categories || []).slice().sort(
    (a, b) => CATEGORY_ORDER.indexOf(a.id) - CATEGORY_ORDER.indexOf(b.id),
  );

  const lines = [];
  lines.push('# 插件索引清单');
  lines.push('');
  lines.push('> 本文件由 `node scripts/markdown.mjs` 自动生成，**不要手改**。');
  lines.push(`> 数据更新于 ${data.generatedAt ? new Date(data.generatedAt).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '未知'}。`);
  lines.push('');
  lines.push(
    `共 **${stats.total ?? plugins.length}** 个插件：可直装 ${stats.installable ?? 0} 个、需手动装配 ${stats.needsManual ?? 0} 个；` +
      `静态检查通过 ${stats.clean ?? 0} 个、需复核 ${stats.review ?? 0} 个、高风险 ${stats.risky ?? 0} 个。`,
  );
  lines.push('');
  lines.push('安全列只是**静态扫描**结果，不是代码审计；安装第三方插件前请自己看代码。');
  lines.push('');
  lines.push('[← 回到 README](../README.md) · [在线索引](https://flairamos.github.io/dsh-hub/)');
  lines.push('');
  lines.push('DSH format 1 索引源：<https://flairamos.github.io/dsh-hub/market/index.json>（插件页启用「自定义插件索引」→ 发现 → 添加索引源）');
  lines.push('');

  for (const cat of cats) {
    const list = byCat.get(cat.id) || [];
    if (list.length === 0) continue;
    lines.push(`## ${cat.name}（${list.length}）`);
    lines.push('');
    if (cat.desc) {
      lines.push(`*${cat.desc}*`);
      lines.push('');
    }
    lines.push('| 仓库 | 简介 | 标签 | 安装 | 安全 | 更新 |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const p of list) {
      const repo = `[${escapeCell(p.full_name)}](${p.url})`;
      const desc = escapeCell(p.description || '（无简介）');
      const tags = (p.tags || [])
        .slice(0, 4)
        .map((t) => `\`${t}\``)
        .join(' ');
      const kind = KIND_LABEL[p.kind] || p.kind;
      const sec = LEVEL_LABEL[p.security?.level] || p.security?.level || '—';
      lines.push(`| ${repo} | ${desc} | ${tags} | ${kind} | ${sec} | ${shortDate(p.pushed_at)} |`);
    }
    lines.push('');
  }

  const otherCats = [...byCat.keys()].filter((c) => !cats.some((x) => x.id === c));
  for (const c of otherCats) {
    const list = byCat.get(c) || [];
    if (!list.length) continue;
    lines.push(`## ${c}（${list.length}）`);
    lines.push('');
    lines.push('| 仓库 | 简介 | 标签 | 安装 | 安全 | 更新 |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const p of list) {
      lines.push(
        `| [${escapeCell(p.full_name)}](${p.url}) | ${escapeCell(p.description || '（无简介）')} | ${(p.tags || [])
          .slice(0, 4)
          .map((t) => `\`${t}\``)
          .join(' ')} | ${KIND_LABEL[p.kind] || p.kind} | ${LEVEL_LABEL[p.security?.level] || '—'} | ${shortDate(p.pushed_at)} |`,
      );
    }
    lines.push('');
  }

  lines.push('---');
  lines.push('');
  lines.push('收录规则：DSH bundle 必须在 `package.json` 里声明 `dsh.bundle.patch`，且指向的 `cordis.patch.yml` 真实存在。');
  lines.push('详细判定见 [README](../README.md#收录标准)。');
  lines.push('');
  return lines.join('\n');
}

export async function writeIndex(data) {
  await mkdir('docs', { recursive: true });
  await writeFile('docs/INDEX.md', renderIndex(data));
}

// 直接运行：读现有 data/plugins.json 重新生成 Markdown
if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('markdown.mjs')) {
  if (!existsSync('data/plugins.json')) {
    console.error('data/plugins.json 不存在，先跑 npm run crawl');
    process.exit(1);
  }
  const data = JSON.parse(await readFile('data/plugins.json', 'utf8'));
  await writeIndex(data);
  console.log(`已生成 docs/INDEX.md（${data.plugins?.length ?? 0} 条）`);
}
