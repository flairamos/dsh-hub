/**
 * 数据校验：npm run check
 * 在 CI 里跑，避免一次坏写入把线上页面搞挂。
 */

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const REQUIRED = ['id', 'full_name', 'owner', 'name', 'url', 'category', 'tags', 'kind', 'security'];
const KINDS = new Set(['bundle', 'bundle-lite', 'adjacent']);
const LEVELS = new Set(['clean', 'review', 'risky']);
const CATS = new Set(['ui', 'integration', 'model', 'memory', 'workflow', 'dev', 'media', 'tool', 'other']);

const errors = [];
const warnings = [];

const raw = await readFile('data/plugins.json', 'utf8');
let data;
try {
  data = JSON.parse(raw);
} catch (err) {
  console.error('data/plugins.json 不是合法 JSON：', err.message);
  process.exit(1);
}

const plugins = data.plugins;
if (!Array.isArray(plugins)) errors.push('plugins 不是数组');

const ids = new Set();
for (const [i, p] of (plugins || []).entries()) {
  const where = `#${i} ${p.full_name || p.id || '?'}`;
  for (const key of REQUIRED) {
    if (p[key] === undefined || p[key] === null || p[key] === '') errors.push(`${where}: 缺字段 ${key}`);
  }
  if (!KINDS.has(p.kind)) errors.push(`${where}: kind 非法 → ${p.kind}`);
  if (!LEVELS.has(p.security?.level)) errors.push(`${where}: security.level 非法 → ${p.security?.level}`);
  if (!CATS.has(p.category)) errors.push(`${where}: category 非法 → ${p.category}`);
  if (!Array.isArray(p.tags) || p.tags.length === 0) errors.push(`${where}: tags 为空`);
  if (Array.isArray(p.tags) && p.repoTag && p.tags[0] !== p.repoTag) errors.push(`${where}: 第一个 tag 应为仓库名`);
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(p.url || '')) errors.push(`${where}: url 不是 GitHub 仓库地址`);
  if (ids.has(p.id)) errors.push(`${where}: id 重复`);
  ids.add(p.id);
  if (p.kind === 'bundle' && !p.patch) errors.push(`${where}: 标了可直装却没有 patch 信息`);
  if (!p.description) warnings.push(`${where}: 作者没填仓库简介（About），页面上会显示占位文案`);
  if (p.security && !['source', 'artifact', 'none'].includes(p.security.coverage)) {
    errors.push(`${where}: security.coverage 非法 → ${p.security.coverage}`);
  }
  if (p.archived) warnings.push(`${where}: 仓库已归档`);
}

const stats = data.stats || {};
if (stats.total !== (plugins || []).length) {
  errors.push(`stats.total=${stats.total} 与 plugins.length=${(plugins || []).length} 不符`);
}

if (errors.length) {
  console.error(`校验失败：${errors.length} 个错误`);
  for (const e of errors.slice(0, 40)) console.error('  ✗', e);
  process.exit(1);
}

console.log(`校验通过：${plugins.length} 条插件，${warnings.length} 条提示`);
for (const w of warnings.slice(0, 15)) console.log('  ·', w);
if (warnings.length > 15) console.log(`  …另有 ${warnings.length - 15} 条`);
if (!existsSync('index.html')) console.warn('警告：index.html 不存在');
