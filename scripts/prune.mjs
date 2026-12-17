/**
 * 清理 data/plugins.json 中已删除或无法访问的仓库记录。
 *
 * 用法：
 *   node scripts/prune.mjs            # 检查并清理，重写 data/plugins.json 与 docs/INDEX.md
 *   node scripts/prune.mjs --dry-run  # 只报告将删除哪些记录
 *
 * 规则：
 *   - 明确 404/410/451 或变为私有 → 立即删除
 *   - 限流/超时/5xx 等临时失败 → 仅在 lastSeenAt 距今 7 天内保留，超过则删除
 *   - 仓库仍可访问只是本轮没出现在搜索结果里 → 保留（原有 45 天策略由 build.mjs 负责）
 */

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { writeIndex } from './markdown.mjs';
import { summarize } from './lib/summary.mjs';
import { limiter } from './lib/http.mjs';
import { CATEGORIES } from './classifier.mjs';
import { MARKET } from './config.mjs';
import { checkGitHubRepo, TRANSIENT_GRACE_DAYS, TRANSIENT_GRACE_MS } from './availability.mjs';

const DATA = 'data/plugins.json';
const MARKET_FILE = MARKET.output;
const STATE_FILE = 'data/market-state.json';
const dryRun = process.argv.includes('--dry-run');

if (!existsSync(DATA)) {
  console.error(`${DATA} 不存在，先运行 node scripts/build.mjs`);
  process.exit(1);
}

const data = JSON.parse(await readFile(DATA, 'utf8'));
const plugins = Array.isArray(data.plugins) ? data.plugins : [];
const now = Date.now();
const gate = limiter(8);
let done = 0;
const removed = [];
const kept = [];

await Promise.all(
  plugins.map((p) =>
    gate(async () => {
      let avail;
      try {
        avail = await checkGitHubRepo(p.full_name);
      } catch (err) {
        avail = { status: 'transient', reason: String(err?.message || err) };
      }
      done++;
      if (done % 50 === 0 || done === plugins.length) {
        console.log(`  检查进度 ${done}/${plugins.length}`);
      }

      if (avail.status === 'gone') {
        removed.push({ record: p, reason: avail.reason || '仓库不可访问' });
        return;
      }
      if (avail.status === 'transient') {
        const lastSeen = new Date(p.lastSeenAt || p.pushed_at || 0).getTime();
        if (now - lastSeen > TRANSIENT_GRACE_MS) {
          removed.push({
            record: p,
            reason: `临时失败超过 ${TRANSIENT_GRACE_DAYS} 天（${avail.reason || 'unknown'}）`,
          });
          return;
        }
        console.log(`  ~ 临时检查失败，暂保留：${p.full_name}（${avail.reason || 'unknown'}）`);
      }
      kept.push(p);
    }),
  ),
);

// Promise.all 内按完成顺序 push，这里按原顺序恢复
const keptSet = new Set(kept.map((p) => p.id));
const ordered = plugins.filter((p) => keptSet.has(p.id));

console.log(`\n检查 ${plugins.length} 条：保留 ${ordered.length} 条，清理 ${removed.length} 条`);
for (const r of removed) console.log(`  - ${r.record.full_name}：${r.reason}`);

if (dryRun) {
  console.log('dry-run：未写入文件');
  process.exit(0);
}

if (removed.length === 0) {
  console.log('没有需要清理的记录');
  process.exit(0);
}

data.plugins = ordered;
data.generatedAt = new Date().toISOString();
const summary = summarize(ordered, CATEGORIES);
data.stats = summary.stats;
data.categories = summary.categories;
await writeFile(DATA, JSON.stringify(data, null, 2));
await writeIndex(data);

// 同步清理 DSH 索引和可用性状态文件
const removedIds = new Set(removed.map((r) => r.record.id).filter(Boolean));
const removedNames = new Set(
  removed
    .flatMap((r) => [r.record.packageName, r.record.market?.name])
    .map((name) => String(name || '').toLowerCase())
    .filter(Boolean),
);

if (existsSync(MARKET_FILE)) {
  try {
    const market = JSON.parse(await readFile(MARKET_FILE, 'utf8'));
    const before = Array.isArray(market.plugins) ? market.plugins.length : 0;
    if (Array.isArray(market.plugins)) {
      market.plugins = market.plugins.filter((p) => !removedNames.has(String(p?.name || '').toLowerCase()));
      await writeFile(MARKET_FILE, `${JSON.stringify(market, null, 2)}\n`);
      console.log(`已更新 ${MARKET_FILE}：移除 ${before - market.plugins.length} 个插件`);
    }
  } catch (err) {
    console.warn(`警告：无法更新 ${MARKET_FILE}：${err.message}`);
  }
}

if (existsSync(STATE_FILE)) {
  try {
    const state = JSON.parse(await readFile(STATE_FILE, 'utf8'));
    if (state?.plugins && typeof state.plugins === 'object') {
      for (const [key, value] of Object.entries(state.plugins)) {
        if (removedIds.has(key) || removedNames.has(String(value?.name || '').toLowerCase())) {
          delete state.plugins[key];
        }
      }
      state.updatedAt = new Date().toISOString();
      await writeFile(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
    }
  } catch {
    // 状态文件损坏时不阻塞清理
  }
}

console.log(`已更新 ${DATA} 与 docs/INDEX.md`);
