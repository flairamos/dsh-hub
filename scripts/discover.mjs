/**
 * 发现阶段：从 GitHub 搜索 API 找候选 DSH 插件仓库。
 *
 * - 搜索 API 未认证限额 10 次/分钟，这里逐条串行 + 间隔，并把原始结果缓存到
 *   data/cache/search/，同一天重复运行不再打 API。
 * - 配了 GITHUB_TOKEN 时限额更高，`npm run crawl` 在 Actions 里默认会带。
 */

import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { DISCOVERY, SITE } from './config.mjs';
import { getJson, sleep } from './lib/http.mjs';

const CACHE_DIR = path.join('data', 'cache', 'search');
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

function token() {
  return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
}

function cacheKey(query, sort, page) {
  return `${query.replace(/[^a-z0-9]+/gi, '_')}__${sort}__p${page}.json`;
}

async function readCache(file) {
  try {
    const info = await stat(file);
    if (Date.now() - info.mtimeMs > CACHE_TTL_MS) return null;
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function searchOne({ query, sort, page, log }) {
  const file = path.join(CACHE_DIR, cacheKey(query, sort, page));
  const cached = await readCache(file);
  if (cached) {
    log(`  cache  ${query} · ${sort} · p${page} → ${cached.items?.length ?? 0}`);
    return cached;
  }

  const params = new URLSearchParams({
    q: query,
    sort,
    order: 'desc',
    per_page: '100',
    page: String(page),
  });
  const url = `https://api.github.com/search/repositories?${params}`;
  const headers = { Accept: 'application/vnd.github+json' };
  const t = token();
  if (t) headers.Authorization = `Bearer ${t}`;

  let data;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      data = await getJson(url, { headers, timeout: 30000, retries: 0 });
      break;
    } catch (err) {
      const msg = String(err.message || err);
      if (/HTTP 403|HTTP 429/.test(msg)) {
        const wait = 65_000;
        log(`  rate-limited, waiting ${Math.round(wait / 1000)}s…`);
        await sleep(wait);
        continue;
      }
      log(`  fail   ${query} · ${sort} · p${page} :: ${msg}`);
      return null;
    }
  }
  if (!data) return null;

  await mkdir(CACHE_DIR, { recursive: true });
  await writeFile(file, JSON.stringify(data, null, 2));
  log(`  fetch  ${query} · ${sort} · p${page} → ${data.items?.length ?? 0} / ${data.total_count ?? '?'}`);
  // 未认证 10 次/分钟：留足余量
  await sleep(token() ? 2200 : 6800);
  return data;
}

/**
 * 返回 Map<full_name, candidateRecord>。
 * candidateRecord 直接复用搜索响应里的元数据，省一轮 API 调用：
 * description(about) / topics / stars / license / archived / fork / default_branch / pushed_at
 */
export async function discover({ log = console.log } = {}) {
  const found = new Map();

  for (const query of DISCOVERY.queries) {
    for (const sort of DISCOVERY.sorts) {
      for (let page = 1; page <= DISCOVERY.pagesPerQuery; page++) {
        const data = await searchOne({ query, sort, page, log });
        if (!data || !Array.isArray(data.items) || data.items.length === 0) break;
        for (const item of data.items) {
          const full = item.full_name;
          if (!full || found.has(full)) continue;
          found.set(full, {
            full_name: full,
            owner: item.owner?.login ?? full.split('/')[0],
            name: item.name ?? full.split('/')[1],
            html_url: item.html_url,
            description: (item.description ?? '').trim(),
            topics: Array.isArray(item.topics) ? item.topics : [],
            stars: item.stargazers_count ?? 0,
            forks: item.forks_count ?? 0,
            openIssues: item.open_issues_count ?? 0,
            language: item.language ?? null,
            license: item.license?.spdx_id ?? null,
            archived: Boolean(item.archived),
            fork: Boolean(item.fork),
            default_branch: item.default_branch || 'main',
            pushed_at: item.pushed_at,
            created_at: item.created_at,
            homepage: item.homepage || '',
            // 记录来源查询，便于排查
            sources: [`${query}#${sort}`],
          });
        }
        if (data.items.length < 100) break;
        if (found.size >= DISCOVERY.maxCandidates) break;
      }
      if (found.size >= DISCOVERY.maxCandidates) break;
    }
    if (found.size >= DISCOVERY.maxCandidates) break;
  }

  log(`\n发现 ${found.size} 个候选仓库（去重后）`);
  return found;
}
