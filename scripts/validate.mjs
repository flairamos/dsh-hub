/**
 * 数据校验：npm run check
 * 在 CI 里跑，避免一次坏写入把线上页面搞挂。
 */

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { validateMarketIndex } from './market.mjs';
import { MARKET } from './config.mjs';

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

/* ---------------- DSH format 1 插件索引 ---------------- */

let marketCount = 0;
let marketVersions = 0;
if (!existsSync(MARKET.output)) {
  errors.push(`${MARKET.output} 不存在，先运行 node scripts/market.mjs`);
} else {
  const marketRaw = await readFile(MARKET.output);
  if (marketRaw.byteLength > 128 * 1024 * 1024) {
    errors.push(`${MARKET.output} 超过 128 MiB`);
  }
  try {
    const market = JSON.parse(marketRaw.toString('utf8'));
    const marketErrors = validateMarketIndex(market);
    for (const e of marketErrors) errors.push(`market: ${e}`);
    marketCount = Array.isArray(market.plugins) ? market.plugins.length : 0;
    marketVersions = Array.isArray(market.plugins)
      ? market.plugins.reduce((n, p) => n + (Array.isArray(p.versions) ? p.versions.length : 0), 0)
      : 0;

    // 使用官方 @deepseek-ai/dsh-plugin-market-index 校验器与安装参数生成器，
    // 避免自研校验与 DSH 实际规则出现偏差。
    try {
      const { parseMarketIndex, marketInstallTarget } = await import('@deepseek-ai/dsh-plugin-market-index');
      try {
        const parsed = parseMarketIndex(market, MARKET.indexUrl);
        let installTargets = 0;
        for (const p of parsed.plugins) {
          for (const v of p.versions) {
            const target = marketInstallTarget(p.name, v);
            if (!target || typeof target.spec !== 'string' || !target.spec) {
              errors.push(`market 官方安装参数生成失败：${p.name}@${v.version}`);
            }
            installTargets++;
          }
        }
        console.log(`DSH 官方校验器通过：${parsed.plugins.length} 个插件 / ${installTargets} 个可安装版本`);
      } catch (err) {
        errors.push(
          `market 官方校验失败：${err?.path || '?'} ${err?.reason || err?.message || err}`,
        );
      }
    } catch (err) {
      errors.push(
        `缺少官方校验器 @deepseek-ai/dsh-plugin-market-index，请先运行 npm install（${err.message}）`,
      );
    }

    // 网页数据与 DSH 索引的一致性检查
    const marked = new Map();
    for (const p of plugins || []) {
      if (p.market?.included) {
        if (!p.market.name) errors.push(`${p.full_name}: market 标记缺少包名`);
        else marked.set(String(p.market.name).toLowerCase(), p);
        if (p.security?.level === 'risky') errors.push(`${p.full_name}: 高风险插件不应进入 DSH 索引`);
        if (p.archived) errors.push(`${p.full_name}: 已归档仓库不应进入 DSH 索引`);
        if (!['bundle', 'adjacent'].includes(p.kind)) {
          errors.push(`${p.full_name}: kind=${p.kind} 不应进入 DSH 索引`);
        }
        if (p.private) errors.push(`${p.full_name}: private 包不应进入 DSH 索引`);
      }
    }
    if (Array.isArray(market.plugins)) {
      const marketNames = new Set(market.plugins.map((p) => String(p?.name || '').toLowerCase()));
      for (const name of marketNames) {
        if (!marked.has(name)) errors.push(`market: ${name} 没有对应的网页数据收录标记`);
      }
      for (const [name, p] of marked) {
        if (!marketNames.has(name)) errors.push(`market: ${p.full_name} 标记为已收录但索引中缺失`);
      }
    }
  } catch (err) {
    errors.push(`${MARKET.output} 不是合法 JSON：${err.message}`);
  }
}

if (errors.length) {
  console.error(`校验失败：${errors.length} 个错误`);
  for (const e of errors.slice(0, 40)) console.error('  ✗', e);
  process.exit(1);
}

console.log(`校验通过：${plugins.length} 条插件，${warnings.length} 条提示`);
console.log(`DSH 索引校验通过：${marketCount} 个插件 / ${marketVersions} 个版本（${MARKET.output}）`);
for (const w of warnings.slice(0, 15)) console.log('  ·', w);
if (warnings.length > 15) console.log(`  …另有 ${warnings.length - 15} 条`);
if (!existsSync('index.html')) console.warn('警告：index.html 不存在');
