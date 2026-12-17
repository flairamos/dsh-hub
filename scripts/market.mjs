/**
 * 生成 DSH 插件索引（format 1）：market/index.json
 *
 * 数据来源是 data/plugins.json，再向两个来源补齐 format 1 需要的精确版本信息：
 *   - npm：读取 registry packument，列出声明了 dsh.bundle 的未弃用版本、发布时间与 engines.dsh
 *   - Git：用 git ls-remote 枚举 tag（以及 HEAD），固定到 40 位 commit，
 *          并读取该 commit 下的 package.json 确认 bundle 结构、版本与 engines.dsh
 *
 * 收录前会检查 GitHub 仓库是否仍可访问：
 *   - 明确 404/私有/删除 → 立即从索引和网页数据中清理
 *   - 限流/超时等临时失败 → 最多沿用上一版 7 天，超过后清理
 *
 * 单独运行：node scripts/market.mjs [--limit=20]
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { KIND, MARKET } from './config.mjs';
import { CATEGORIES } from './classifier.mjs';
import { getJson, getRepoFile, limiter, sleep } from './lib/http.mjs';
import { summarize } from './lib/summary.mjs';
import { writeIndex } from './markdown.mjs';
import {
  checkGitHubRepo,
  TRANSIENT_GRACE_DAYS,
  TRANSIENT_GRACE_MS,
} from './availability.mjs';

const execFileAsync = promisify(execFile);
const DATA = path.join('data', 'plugins.json');
const OUT = MARKET.output;
const PREV = OUT;
const STATE = path.join('data', 'market-state.json');
const MAX_INDEX_BYTES = 128 * 1024 * 1024;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const GITHUB_REPO_RE = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/;

const token = () => process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';

export function isValidSemver(v) {
  if (typeof v !== 'string' || !SEMVER_RE.test(v)) return false;
  const [core] = v.split(/[-+]/);
  return core.split('.').every((n) => Number.isSafeInteger(Number(n)));
}

export function isValidNpmName(name) {
  if (typeof name !== 'string' || !name || name.length > 214) return false;
  if (name !== name.toLowerCase() || /\s/.test(name)) return false;
  if (name.startsWith('.') || name.startsWith('_')) return false;
  if (name.startsWith('@')) {
    return /^@[a-z0-9][a-z0-9._~-]*\/[a-z0-9][a-z0-9._~-]*$/.test(name);
  }
  return /^[a-z0-9][a-z0-9._~-]*$/.test(name);
}

function compareSemver(a, b) {
  const parse = (v) => {
    const [core, pre] = v.split('+')[0].split(/-(.*)/s);
    const nums = core.split('.').map(Number);
    return { nums, pre: pre || '' };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    if (x.nums[i] !== y.nums[i]) return x.nums[i] - y.nums[i];
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre.localeCompare(y.pre, 'en', { numeric: true });
}

function normalizeTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value > 1e12 ? value / 1000 : value);
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > 0) return Math.floor(ms / 1000);
  }
  return null;
}

function validEnginesDsh(pkg) {
  const raw = pkg?.engines?.dsh;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

/* ---------------- npm ---------------- */

async function resolveNpm(record) {
  const name = record.packageName;
  if (!isValidNpmName(name)) return null;
  const url = `https://registry.npmjs.org/${name.replace('/', '%2F')}`;
  let packument;
  try {
    packument = await getJson(url, { timeout: 20000, retries: 1 });
  } catch {
    return null;
  }
  if (!packument || typeof packument !== 'object' || !packument.versions) return null;

  const versions = [];
  for (const [ver, meta] of Object.entries(packument.versions)) {
    if (!isValidSemver(ver) || !meta || typeof meta !== 'object') continue;
    if (meta.deprecated) continue;
    if (!meta.dsh?.bundle) continue;
    const publishTimestamp = normalizeTimestamp(packument.time?.[ver]);
    if (!publishTimestamp) continue;
    const entry = { version: ver, publishTimestamp, source: { type: 'npm' } };
    const engines = validEnginesDsh(meta);
    if (engines) entry.engines = { dsh: engines };
    versions.push(entry);
  }
  if (versions.length === 0) return null;
  versions.sort((a, b) => compareSemver(b.version, a.version));
  return { name, versions };
}

/**
 * npm downloads API 受 Cloudflare 限流（突发请求很快 429，retry-after 常为 0）。
 * 因此：
 *   - 非 scoped 包走 bulk 接口，每次最多 128 个包，几百个包只需十几次请求；
 *   - scoped 包不支持 bulk，逐个请求并控制节奏，遇到 429/5xx 退避重试。
 * 任何失败都返回 null，由调用方回退到上一版索引里的下载量。
 */
const NPM_DOWNLOADS_BULK_SIZE = 120;
const NPM_DOWNLOADS_GAP_MS = 200;

async function requestNpmDownloads(url, { retries = 5 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 15000);
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'dsh-hub/1.0 (+https://github.com/flairamos/dsh-hub)' },
        signal: ac.signal,
        redirect: 'follow',
      });
      if (res.ok) return await res.json();
      if (res.status === 404) return null;
      if (res.status === 429 || res.status >= 500) {
        if (attempt === retries) return null;
        const retryAfter = Number(res.headers.get('retry-after'));
        const waitMs =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 15000)
            : Math.min(1500 * (attempt + 1), 8000);
        await sleep(waitMs);
        continue;
      }
      return null;
    } catch {
      if (attempt === retries) return null;
      await sleep(1200 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function readDownloads(data) {
  const n = data?.downloads;
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

/** 预先批量拉取候选 npm 包的周下载量，返回 packageName -> downloads 的 Map。 */
async function prefetchNpmDownloads(records, log) {
  const result = new Map();
  const names = [];
  const seen = new Set();
  for (const record of records) {
    const name = record?.packageName;
    if (!isValidNpmName(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  const unscoped = names.filter((n) => !n.startsWith('@'));
  const scoped = names.filter((n) => n.startsWith('@'));

  for (let i = 0; i < unscoped.length; i += NPM_DOWNLOADS_BULK_SIZE) {
    const batch = unscoped.slice(i, i + NPM_DOWNLOADS_BULK_SIZE);
    const url = `https://api.npmjs.org/downloads/point/last-week/${batch.join(',')}`;
    const data = await requestNpmDownloads(url);
    if (!data || typeof data !== 'object') continue;
    for (const name of batch) {
      const n = readDownloads(data[name]);
      if (n !== null) result.set(name, n);
    }
    await sleep(NPM_DOWNLOADS_GAP_MS);
  }

  for (let i = 0; i < scoped.length; i++) {
    const name = scoped[i];
    const url = `https://api.npmjs.org/downloads/point/last-week/${name.replace('/', '%2F')}`;
    const n = readDownloads(await requestNpmDownloads(url));
    if (n !== null) result.set(name, n);
    if ((i + 1) % 50 === 0) {
      log(`  npm 周下载量进度 ${unscoped.length ? '非 scoped 已完成，' : ''}scoped ${i + 1}/${scoped.length}`);
    }
    if (i + 1 < scoped.length) await sleep(NPM_DOWNLOADS_GAP_MS);
  }

  return result;
}

/* ---------------- Git ---------------- */

/**
 * 每次运行给 GitHub commit 时间查询设上限（默认 4500 小时配额，给仓库检查和其它请求留余量），
 * 避免一次全量枚举 tag 把 API 配额打满；触发限流后剩余版本回退到 pushed_at。
 */
const GITHUB_API_HOURLY_LIMIT = 4500;
let commitTimeBudget = GITHUB_API_HOURLY_LIMIT;

async function githubCommitTime(fullName, sha) {
  if (!token() || commitTimeBudget <= 0) return null;
  commitTimeBudget--;
  try {
    const data = await getJson(`https://api.github.com/repos/${fullName}/commits/${sha}`, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token()}` },
      timeout: 15000,
      retries: 1,
    });
    const iso = data?.commit?.committer?.date || data?.commit?.author?.date;
    return normalizeTimestamp(iso);
  } catch (err) {
    if (err?.status === 403 || err?.status === 429) commitTimeBudget = 0;
    return null;
  }
}

/** 拉取 HEAD 和所有 tag 引用；失败时区分仓库不可访问与临时错误。 */
async function lsRemoteAll(fullName) {
  const repo = `https://github.com/${fullName}.git`;
  let stdout = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await execFileAsync('git', ['ls-remote', repo, 'HEAD', 'refs/tags/*'], {
        timeout: 45000,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
      });
      stdout = res.stdout || '';
      break;
    } catch (err) {
      const text = `${err?.stderr || ''} ${err?.stdout || ''} ${err?.message || ''}`;
      if (
        /Repository not found|does not appear to be a git repository|Authentication failed|could not read Username|terminal prompts disabled|HTTP Basic: Access denied/i.test(
          text,
        )
      ) {
        return { status: 'gone', reason: 'git ls-remote: 仓库不存在或不可访问' };
      }
      if (attempt < 2) {
        await sleep(1200 * (attempt + 1));
        continue;
      }
      return { status: 'transient', reason: `git ls-remote: ${text.trim().slice(0, 180)}` };
    }
  }
  if (!stdout) return { status: 'transient', reason: 'git ls-remote: 无输出' };

  let head = null;
  const tags = new Map();
  for (const line of stdout.split(/\r?\n/)) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (!sha || !ref || !/^[0-9a-f]{40}$/i.test(sha)) continue;
    const s = sha.toLowerCase();
    if (ref === 'HEAD') {
      head ||= s;
      continue;
    }
    if (!ref.startsWith('refs/tags/')) continue;
    const raw = ref.slice('refs/tags/'.length);
    const peeled = raw.endsWith('^{}');
    const tag = peeled ? raw.slice(0, -3) : raw;
    const entry = tags.get(tag) || {};
    if (peeled) entry.peeled = s;
    else entry.commit = s;
    tags.set(tag, entry);
  }
  return { status: 'ok', head, tags };
}

function tagVersion(tag, names) {
  for (const name of names) {
    if (!name) continue;
    if (tag.startsWith(`${name}@`)) {
      const v = tag.slice(name.length + 1);
      if (isValidSemver(v)) return v;
    }
  }
  if (tag.startsWith('v')) {
    const v = tag.slice(1);
    if (isValidSemver(v)) return v;
  }
  return isValidSemver(tag) ? tag : null;
}

async function resolveGit(record) {
  const match = String(record.url || '').match(GITHUB_REPO_RE);
  if (!match) return { status: 'invalid', reason: '不是 GitHub 仓库地址' };
  const fullName = `${match[1]}/${match[2]}`;
  if (!isValidSemver(record.packageVersion)) return { status: 'invalid', reason: '版本不是合法 SemVer' };

  const refs = await lsRemoteAll(fullName);
  if (refs.status !== 'ok') return refs;

  const pkgFile = record.packageDir && record.packageDir !== '.' ? `${record.packageDir}/package.json` : 'package.json';
  const pkgCache = new Map();
  async function readPkg(commit) {
    if (pkgCache.has(commit)) return pkgCache.get(commit);
    let pkg = null;
    try {
      const got = await getRepoFile(fullName, commit, pkgFile);
      if (got) {
        const parsed = JSON.parse(got.text);
        if (parsed && typeof parsed === 'object') pkg = parsed;
      }
    } catch {
      pkg = null;
    }
    pkgCache.set(commit, pkg);
    return pkg;
  }

  const headPkg = refs.head ? await readPkg(refs.head) : null;
  if (headPkg) {
    if (headPkg.private === true) return { status: 'private', reason: 'package.json 标记 private' };
    if (!headPkg.dsh?.bundle) return { status: 'no-bundle', reason: '当前 package.json 未声明 dsh.bundle' };
  }

  const name = headPkg && isValidNpmName(headPkg.name) ? headPkg.name : record.packageName;
  if (!isValidNpmName(name)) return { status: 'invalid', reason: '包名不是合法 npm 包名' };
  const namesToTry = [...new Set([name, record.packageName, record.name, name.split('/').pop()].filter(Boolean))];

  const tagVersions = new Map();
  for (const [tag, info] of refs.tags) {
    const v = tagVersion(tag, namesToTry);
    if (!v) continue;
    const commit = info.peeled || info.commit;
    if (!commit || !/^[0-9a-f]{40}$/.test(commit)) continue;
    if (!tagVersions.has(v)) tagVersions.set(v, commit);
  }
  const sortedTags = [...tagVersions.entries()]
    .sort((a, b) => compareSemver(b[0], a[0]))
    .slice(0, MARKET.maxGitVersions || 100);

  const timeCache = new Map();
  async function timestampFor(commit) {
    if (timeCache.has(commit)) return timeCache.get(commit);
    const ts =
      (await githubCommitTime(fullName, commit)) ||
      normalizeTimestamp(record.pushed_at) ||
      Math.floor(Date.now() / 1000);
    timeCache.set(commit, ts);
    return ts;
  }

  const versions = new Map();
  for (const [v, commit] of sortedTags) {
    const pkg = commit === refs.head && headPkg ? headPkg : await readPkg(commit);
    if (!pkg || pkg.private === true) continue;
    if (pkg.name !== name) continue;
    if (!pkg.dsh?.bundle) continue;
    if (!isValidSemver(pkg.version) || pkg.version !== v) continue;
    const entry = {
      version: pkg.version,
      publishTimestamp: await timestampFor(commit),
      source: { type: 'git', url: `https://github.com/${fullName}`, commit },
    };
    if (record.packageDir && record.packageDir !== '.') entry.source.path = record.packageDir;
    const engines = validEnginesDsh(pkg);
    if (engines) entry.engines = { dsh: engines };
    versions.set(pkg.version, entry);
  }

  // 默认分支上的当前版本（没有对应 tag 时补充为一个版本）
  if (
    headPkg &&
    refs.head &&
    headPkg.name === name &&
    headPkg.private !== true &&
    headPkg.dsh?.bundle &&
    isValidSemver(headPkg.version) &&
    !versions.has(headPkg.version)
  ) {
    const entry = {
      version: headPkg.version,
      publishTimestamp: await timestampFor(refs.head),
      source: { type: 'git', url: `https://github.com/${fullName}`, commit: refs.head },
    };
    if (record.packageDir && record.packageDir !== '.') entry.source.path = record.packageDir;
    const engines = validEnginesDsh(headPkg);
    if (engines) entry.engines = { dsh: engines };
    versions.set(headPkg.version, entry);
  }

  if (versions.size === 0) {
    if (!headPkg) return { status: 'transient', reason: '无法读取 package.json' };
    return { status: 'no-bundle', reason: '没有可用的 DSH bundle 版本' };
  }
  return {
    status: 'ok',
    name,
    versions: [...versions.values()].sort((a, b) => compareSemver(b.version, a.version)),
  };
}

/* ---------------- 组装 ---------------- */

function metadataFor(record, extraSortKeys = {}) {
  const category = MARKET.categoryEn[record.category] ? record.category : 'other';
  const labels = new Set();
  if (record.security?.level === 'review') labels.add('security-review');
  if (record.kind === KIND.ADJACENT) labels.add('subpackage');
  for (const topic of record.topics || []) {
    const mapped = MARKET.topicLabels?.[String(topic).toLowerCase()];
    if (mapped) labels.add(mapped);
  }
  const sortKeys = {};
  if (Number.isFinite(record.stars) && record.stars >= 0) {
    sortKeys.github_stars = Math.floor(record.stars);
  }
  for (const [key, value] of Object.entries(extraSortKeys || {})) {
    if (!(key in MARKET.sortKeys)) continue;
    if (Number.isFinite(value) && value >= 0) sortKeys[key] = Math.floor(value);
  }
  const metadata = { category, sortKeys };
  const declaredLabels = Object.keys(MARKET.labels).filter((id) => labels.has(id));
  if (declaredLabels.length) metadata.labels = declaredLabels;
  return metadata;
}

function iconFor(record) {
  const owner = record.owner || String(record.full_name || '').split('/')[0];
  if (!owner || !/^[\w.-]+$/.test(owner)) return null;
  return `https://avatars.githubusercontent.com/${owner}?size=96`;
}

function mergeVersions(fresh, prevVersions) {
  const map = new Map();
  for (const v of prevVersions || []) {
    if (v && typeof v === 'object' && typeof v.version === 'string') map.set(v.version, v);
  }
  for (const v of fresh) map.set(v.version, v);
  return [...map.values()].sort((a, b) => compareSemver(b.version, a.version));
}

function buildPlugin(record, resolved, prevPlugin, extraSortKeys) {
  const name = resolved.name;
  const versions = mergeVersions(resolved.versions, prevPlugin?.versions);
  if (versions.length === 0) return null;

  const plugin = { name };
  plugin.title = record.name || name;
  if (record.description) plugin.description = String(record.description).trim().slice(0, 800);
  const icon = iconFor(record);
  if (icon) plugin.icon = icon;
  if (record.owner) plugin.author = String(record.owner);
  if (/^https?:\/\//i.test(record.homepage || '')) plugin.homepage = record.homepage;
  if (/^https?:\/\//i.test(record.url || '')) {
    plugin.repository = { url: record.url };
    if (record.packageDir && record.packageDir !== '.') plugin.repository.directory = record.packageDir;
  }
  plugin.metadata = metadataFor(record, extraSortKeys);
  plugin.versions = versions;
  return plugin;
}

function fallbackFromPrevious(record, prevPlugin) {
  if (!prevPlugin || !Array.isArray(prevPlugin.versions) || prevPlugin.versions.length === 0) return null;
  const prevSortKeys = prevPlugin.metadata?.sortKeys || {};
  return {
    ...prevPlugin,
    metadata: metadataFor(record, {
      npm_weekly_downloads: prevSortKeys.npm_weekly_downloads,
    }),
  };
}

function selectEligible(data, limit) {
  const skipped = { kind: 0, risky: 0, archived: 0, private: 0, invalidName: 0, invalidVersion: 0, duplicate: 0 };
  const ordered = (data.plugins || [])
    .slice()
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || (b.stars ?? 0) - (a.stars ?? 0));
  const seen = new Set();
  const eligible = [];
  for (const r of ordered) {
    if (![KIND.BUNDLE, KIND.ADJACENT].includes(r.kind)) {
      skipped.kind++;
      continue;
    }
    if (r.security?.level === 'risky') {
      skipped.risky++;
      continue;
    }
    if (r.archived) {
      skipped.archived++;
      continue;
    }
    if (r.private) {
      skipped.private++;
      continue;
    }
    if (!isValidNpmName(r.packageName)) {
      skipped.invalidName++;
      continue;
    }
    if (!isValidSemver(r.packageVersion)) {
      skipped.invalidVersion++;
      continue;
    }
    const key = r.packageName.toLowerCase();
    if (seen.has(key)) {
      skipped.duplicate++;
      continue;
    }
    seen.add(key);
    eligible.push(r);
  }
  return { eligible: Number.isFinite(limit) ? eligible.slice(0, limit) : eligible, skipped };
}

async function loadPrevious() {
  if (!existsSync(PREV)) return new Map();
  try {
    const doc = JSON.parse(await readFile(PREV, 'utf8'));
    return new Map(
      (doc.plugins || [])
        .filter((p) => p && p.name)
        .map((p) => [String(p.name).toLowerCase(), p]),
    );
  } catch {
    return new Map();
  }
}

function previousFor(prevPlugins, record, resolvedName) {
  return (
    (resolvedName && prevPlugins.get(String(resolvedName).toLowerCase())) ||
    prevPlugins.get(String(record.packageName || '').toLowerCase()) ||
    null
  );
}

async function loadState(records, prevPlugins) {
  const nowIso = new Date().toISOString();
  if (existsSync(STATE)) {
    try {
      const doc = JSON.parse(await readFile(STATE, 'utf8'));
      if (doc && typeof doc === 'object' && doc.plugins && typeof doc.plugins === 'object') {
        return {
          updatedAt: doc.updatedAt || nowIso,
          seededAt: doc.seededAt || nowIso,
          plugins: { ...doc.plugins },
        };
      }
    } catch {
      // 损坏的状态文件直接重建
    }
  }
  const plugins = {};
  for (const record of records) {
    if (!record?.id) continue;
    if (previousFor(prevPlugins, record)) {
      plugins[record.id] = { lastOkAt: nowIso, lastAttemptAt: nowIso, consecutiveFailures: 0, lastError: null };
    }
  }
  return { updatedAt: nowIso, seededAt: nowIso, plugins };
}

function removeReasonLabel(reason) {
  switch (reason) {
    case 'repo-gone':
      return '仓库已删除/私有';
    case 'private':
      return 'package.json private';
    case 'no-bundle':
      return '不再是 DSH bundle';
    case 'invalid':
      return '包名/版本不合法';
    case 'transient-expired':
      return `临时失败超过 ${TRANSIENT_GRACE_DAYS} 天`;
    default:
      return reason || '不可用';
  }
}

async function main() {
  const args = process.argv.slice(2);
  const limitArg = args.find((a) => a.startsWith('--limit='));
  const limit = limitArg ? Number(limitArg.split('=')[1]) : Infinity;
  const log = (...a) => console.log(...a);

  if (!existsSync(DATA)) {
    console.error(`${DATA} 不存在，先运行 node scripts/build.mjs`);
    process.exit(1);
  }
  const data = JSON.parse(await readFile(DATA, 'utf8'));
  const prevPlugins = await loadPrevious();
  const state = await loadState(data.plugins || [], prevPlugins);
  const { eligible, skipped } = selectEligible(data, limit);
  // 给每个候选的仓库可用性检查预留配额，剩余额度才用于 commit 时间查询
  commitTimeBudget = Math.max(0, GITHUB_API_HOURLY_LIMIT - eligible.length - 100);

  log(`\n=== 生成 DSH 插件索引（format 1）===`);
  log(
    `待解析 ${eligible.length} 个（跳过：非可安装 ${skipped.kind}、高风险 ${skipped.risky}、已归档 ${skipped.archived}、private ${skipped.private}、非法包名 ${skipped.invalidName}、非法版本 ${skipped.invalidVersion}、重名 ${skipped.duplicate}）`,
  );

  const downloadsByName = await prefetchNpmDownloads(eligible, log);

  const counts = {
    npm: 0,
    git: 0,
    transientKept: 0,
    removed: {
      'repo-gone': 0,
      private: 0,
      'no-bundle': 0,
      invalid: 0,
      unresolved: 0,
      'transient-expired': 0,
    },
  };
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const gate = limiter(10);
  let done = 0;

  const results = await Promise.all(
    eligible.map((record) =>
      gate(async () => {
        const finish = (value) => {
          done++;
          if (done % 50 === 0 || done === eligible.length) {
            const removed = Object.values(counts.removed).reduce((a, b) => a + b, 0);
            log(
              `  解析进度 ${done}/${eligible.length}（npm ${counts.npm} / git ${counts.git} / 宽限保留 ${counts.transientKept} / 清理 ${removed}）`,
            );
          }
          return value;
        };

        // 1) 仓库本身必须仍然可访问；仓库没了两边都清掉
        let avail;
        try {
          avail = await checkGitHubRepo(record.full_name);
        } catch (err) {
          avail = { status: 'transient', reason: String(err?.message || err) };
        }
        if (avail.status === 'gone') {
          counts.removed['repo-gone']++;
          log(`  ! 清理 ${record.full_name}（${avail.reason || '仓库不可访问'}）`);
          return finish({ record, removed: 'repo-gone' });
        }

        // 2) 优先 npm，其次 Git 固定 commit
        let resolved = null;
        let via = 'npm';
        let resolveDetail = null;
        try {
          resolved = await resolveNpm(record);
        } catch {
          resolved = null;
        }
        if (!resolved) {
          let git;
          try {
            git = await resolveGit(record);
          } catch (err) {
            git = { status: 'transient', reason: String(err?.message || err) };
          }
          if (git?.status === 'ok') {
            resolved = { name: git.name, versions: git.versions };
            via = 'git';
          } else if (git && ['private', 'no-bundle', 'invalid'].includes(git.status)) {
            counts.removed[git.status]++;
            log(`  ! 清理 ${record.full_name}（${removeReasonLabel(git.status)}：${git.reason || ''}）`);
            return finish({ record, removed: git.status, detail: git.reason });
          } else if (git) {
            resolveDetail = `${git.status || 'transient'}${git.reason ? `：${git.reason}` : ''}`;
          }
        }

        if (resolved) {
          const prevPlugin = previousFor(prevPlugins, record, resolved.name);
          let downloads = null;
          if (via === 'npm') {
            downloads =
              downloadsByName.get(resolved.name) ??
              prevPlugin?.metadata?.sortKeys?.npm_weekly_downloads ??
              null;
          }
          const plugin = buildPlugin(record, resolved, prevPlugin, { npm_weekly_downloads: downloads });
          if (plugin) {
            if (via === 'npm') counts.npm++;
            else counts.git++;
            return finish({ record, plugin, via });
          }
        }

        // 3) 临时失败：只在 7 天宽限期内沿用上一版；从未进入过索引的按未解析处理
        const prevPlugin = previousFor(prevPlugins, record);
        const prevState = state.plugins[record.id] || state.plugins[record.packageName];
        const lastOkAt = Date.parse(prevState?.lastOkAt || state.seededAt || nowIso);
        const detail = resolveDetail || avail?.reason || '无法解析 npm/Git 来源';
        if (prevPlugin && Number.isFinite(lastOkAt) && now - lastOkAt <= TRANSIENT_GRACE_MS) {
          const plugin = fallbackFromPrevious(record, prevPlugin);
          if (plugin) {
            counts.transientKept++;
            log(
              `  ~ 临时失败，宽限期保留 ${record.full_name}（剩余 ${Math.max(
                0,
                Math.ceil((lastOkAt + TRANSIENT_GRACE_MS - now) / 86_400_000),
              )} 天）：${detail}`,
            );
            return finish({
              record,
              plugin,
              via: 'previous',
              error: detail,
              lastOkAt: prevState?.lastOkAt || state.seededAt || nowIso,
              prevFailures: prevState?.consecutiveFailures || 0,
            });
          }
        }
        if (!prevPlugin) {
          counts.removed.unresolved++;
          log(`  ~ 无法解析来源，未收录 ${record.full_name}（${detail}）`);
          return finish({ record, removed: 'unresolved', detail });
        }
        counts.removed['transient-expired']++;
        log(`  ! 清理 ${record.full_name}（${removeReasonLabel('transient-expired')}：${detail}）`);
        return finish({ record, removed: 'transient-expired', detail });
      }),
    ),
  );

  // 解析后可能发现包名变化或同名冲突：保留排序在前（评分更高）的那一个
  const finalPlugins = [];
  const finalEntries = [];
  const includedByRecordId = new Map();
  const seenNames = new Set();
  let collisions = 0;
  for (const res of results) {
    if (!res || !res.plugin) continue;
    const key = res.plugin.name.toLowerCase();
    if (seenNames.has(key)) {
      collisions++;
      continue;
    }
    seenNames.add(key);
    finalPlugins.push(res.plugin);
    finalEntries.push(res);
    if (res.record?.id) {
      const first = res.plugin.versions[0];
      includedByRecordId.set(res.record.id, {
        included: true,
        name: res.plugin.name,
        versions: res.plugin.versions.length,
        latest: first?.version || null,
        source: first?.source?.type || null,
      });
    }
  }

  const categories = Object.fromEntries(
    CATEGORIES.map((c) => [c.id, { title: { en: MARKET.categoryEn[c.id] || c.id, zh: c.name } }]),
  );
  const index = {
    format: 1,
    title: MARKET.title,
    description: MARKET.description,
    metadata: {
      categories,
      labels: MARKET.labels,
      sortKeys: MARKET.sortKeys,
    },
    plugins: finalPlugins,
  };

  const errors = validateMarketIndex(index);
  if (errors.length) {
    console.error(`生成的索引未通过自检（${errors.length} 个错误）：`);
    for (const e of errors.slice(0, 30)) console.error('  ✗', e);
    process.exit(1);
  }

  await mkdir(path.dirname(OUT), { recursive: true });
  // 索引体积直接影响 DSH 的 15 秒整包读取超时；紧凑输出可减少约一半体积
  await writeFile(OUT, `${JSON.stringify(index)}\n`);

  // 全量运行才更新状态文件和网页数据中的索引标记，--limit 调试不污染仓库数据
  if (!Number.isFinite(limit)) {
    const nextState = { updatedAt: nowIso, plugins: {} };
    for (const res of finalEntries) {
      const key = res.record?.id || res.plugin.name;
      if (res.via === 'previous') {
        nextState.plugins[key] = {
          name: res.plugin.name,
          lastOkAt: res.lastOkAt,
          lastAttemptAt: nowIso,
          consecutiveFailures: (res.prevFailures || 0) + 1,
          lastError: res.error || 'transient failure',
        };
      } else {
        nextState.plugins[key] = {
          name: res.plugin.name,
          lastOkAt: nowIso,
          lastAttemptAt: nowIso,
          consecutiveFailures: 0,
          lastError: null,
        };
      }
    }
    await writeFile(STATE, `${JSON.stringify(nextState, null, 2)}\n`);

    // 仓库已删除/不可访问：网页数据和 DSH 索引两边一起清掉
    const goneRecordIds = new Set(
      results.filter((r) => r?.removed === 'repo-gone' && r.record?.id).map((r) => r.record.id),
    );
    if (goneRecordIds.size > 0) {
      const before = (data.plugins || []).length;
      data.plugins = (data.plugins || []).filter((p) => !goneRecordIds.has(p.id));
      data.generatedAt = nowIso;
      const summary = summarize(data.plugins, CATEGORIES);
      data.stats = summary.stats;
      data.categories = summary.categories;
      log(`已从 ${DATA} 清理 ${before - data.plugins.length} 条仓库不可访问的记录`);
    }

    for (const p of data.plugins || []) {
      const info = includedByRecordId.get(p.id);
      if (info) p.market = info;
      else delete p.market;
    }
    await writeFile(DATA, JSON.stringify(data, null, 2));
    if (goneRecordIds.size > 0) await writeIndex(data);
  }

  const versionCount = finalPlugins.reduce((n, p) => n + p.versions.length, 0);
  const removed = Object.values(counts.removed).reduce((a, b) => a + b, 0);
  log(
    `\n写入 ${OUT}：${finalPlugins.length} 个插件 / ${versionCount} 个版本` +
      `（待解析 ${eligible.length}，npm ${counts.npm}、git ${counts.git}、宽限保留 ${counts.transientKept}、清理 ${removed}、重名冲突 ${collisions}）`,
  );
  log(
    `清理明细：仓库删除/私有 ${counts.removed['repo-gone']}、private ${counts.removed.private}、无 bundle ${counts.removed['no-bundle']}、非法 ${counts.removed.invalid}、未解析 ${counts.removed.unresolved}、临时失败超期 ${counts.removed['transient-expired']}`,
  );
  log(`DSH 索引源地址：${MARKET.indexUrl}`);
}

/* ---------------- 校验（也供 scripts/validate.mjs 使用） ---------------- */

function isLocalizedText(v) {
  if (typeof v === 'string') return v.trim().length > 0;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  if (typeof v.en !== 'string' || !v.en.trim()) return false;
  return Object.entries(v).every(
    ([k, val]) => /^[a-z]{2,3}(?:-[a-z0-9]+)*$/.test(k) && typeof val === 'string' && val.trim().length > 0,
  );
}

function isHttpUrl(v, { httpsOnly = false, noFragment = false } = {}) {
  if (typeof v !== 'string') return false;
  try {
    const u = new URL(v);
    if (!['http:', 'https:'].includes(u.protocol)) return false;
    if (httpsOnly && u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    if (noFragment && u.hash) return false;
    return true;
  } catch {
    return false;
  }
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function validateMarketIndex(doc) {
  const errors = [];
  const fail = (where, msg) => errors.push(`${where}: ${msg}`);

  if (!isPlainObject(doc)) return ['索引不是 JSON 对象'];
  if (doc.format !== 1) fail('format', '必须为 1');
  if (!isLocalizedText(doc.title)) fail('title', '不是合法 LocalizedText');
  if (doc.description !== undefined && !isLocalizedText(doc.description)) {
    fail('description', '不是合法 LocalizedText');
  }

  const categories = new Set();
  const labels = new Set();
  const sortKeys = new Set();
  if (doc.metadata !== undefined) {
    if (!isPlainObject(doc.metadata)) {
      fail('metadata', '必须是对象');
    } else {
      const { categories: cats, labels: labs, sortKeys: keys } = doc.metadata;
      if (cats !== undefined) {
        if (!isPlainObject(cats)) fail('metadata.categories', '必须是对象');
        else {
          for (const [id, val] of Object.entries(cats)) {
            if (!/^[a-z0-9][a-z0-9._-]*$/.test(id)) fail(`metadata.categories.${id}`, 'id 格式不合法');
            if (!isPlainObject(val) || !isLocalizedText(val.title)) {
              fail(`metadata.categories.${id}`, '缺少合法 title');
            }
            categories.add(id);
          }
        }
      }
      if (labs !== undefined) {
        if (!isPlainObject(labs)) fail('metadata.labels', '必须是对象');
        else {
          for (const [id, val] of Object.entries(labs)) {
            if (!/^[a-z0-9][a-z0-9._-]*$/.test(id)) fail(`metadata.labels.${id}`, 'id 格式不合法');
            if (!isPlainObject(val) || !isLocalizedText(val.title)) {
              fail(`metadata.labels.${id}`, '缺少合法 title');
            }
            labels.add(id);
          }
        }
      }
      if (keys !== undefined) {
        if (!isPlainObject(keys)) fail('metadata.sortKeys', '必须是对象');
        else {
          for (const [id, val] of Object.entries(keys)) {
            if (!/^[a-z0-9][a-z0-9._-]*$/.test(id)) fail(`metadata.sortKeys.${id}`, 'id 格式不合法');
            if (!isPlainObject(val) || !isLocalizedText(val.title)) {
              fail(`metadata.sortKeys.${id}`, '缺少合法 title');
            }
            if (!['asc', 'desc'].includes(val?.order)) fail(`metadata.sortKeys.${id}`, 'order 必须为 asc 或 desc');
            sortKeys.add(id);
          }
        }
      }
    }
  }

  if (!Array.isArray(doc.plugins)) {
    fail('plugins', '必须是数组');
    return errors;
  }
  if (doc.plugins.length === 0) fail('plugins', '不能为空');

  const names = new Set();
  for (const [i, p] of doc.plugins.entries()) {
    const where = `plugins[${i}] ${p?.name ?? '?'}`;
    if (!isPlainObject(p)) {
      fail(where, '不是对象');
      continue;
    }
    if (!isValidNpmName(p.name)) fail(where, 'name 不是合法 npm 包名');
    else if (names.has(p.name)) fail(where, 'name 重复');
    else names.add(p.name);

    for (const field of ['title', 'description']) {
      if (p[field] !== undefined && !isLocalizedText(p[field])) fail(where, `${field} 不是合法 LocalizedText`);
    }
    if (p.author !== undefined && typeof p.author !== 'string') fail(where, 'author 必须是字符串');
    if (p.homepage !== undefined && !isHttpUrl(p.homepage)) fail(where, 'homepage 不是合法 http(s) URL');
    if (p.repository !== undefined) {
      if (!isPlainObject(p.repository) || !isHttpUrl(p.repository.url)) {
        fail(where, 'repository.url 不是合法 URL');
      } else if (p.repository.directory !== undefined && typeof p.repository.directory !== 'string') {
        fail(where, 'repository.directory 必须是字符串');
      }
    }
    if (p.icon !== undefined && typeof p.icon !== 'string') fail(where, 'icon 必须是字符串');

    if (p.metadata !== undefined) {
      if (!isPlainObject(p.metadata)) fail(where, 'metadata 必须是对象');
      else {
        if (p.metadata.category !== undefined && !categories.has(p.metadata.category)) {
          fail(where, `metadata.category 未声明 → ${p.metadata.category}`);
        }
        if (p.metadata.labels !== undefined) {
          if (!Array.isArray(p.metadata.labels)) fail(where, 'metadata.labels 必须是数组');
          else {
            const seenLabels = new Set();
            for (const id of p.metadata.labels) {
              if (typeof id !== 'string' || !labels.has(id)) fail(where, `metadata.labels 引用了未声明标签 → ${id}`);
              if (seenLabels.has(id)) fail(where, `metadata.labels 重复 → ${id}`);
              seenLabels.add(id);
            }
          }
        }
        if (p.metadata.sortKeys !== undefined) {
          if (!isPlainObject(p.metadata.sortKeys)) fail(where, 'metadata.sortKeys 必须是对象');
          else {
            for (const [id, val] of Object.entries(p.metadata.sortKeys)) {
              if (!sortKeys.has(id)) fail(where, `metadata.sortKeys 引用了未声明键 → ${id}`);
              if (val !== null && (typeof val !== 'number' || !Number.isFinite(val))) {
                fail(where, `metadata.sortKeys.${id} 必须是有限数值或 null`);
              }
            }
          }
        }
      }
    }

    if (!Array.isArray(p.versions) || p.versions.length === 0) {
      fail(where, 'versions 必须是非空数组');
      continue;
    }
    const seenVersions = new Set();
    for (const [j, v] of p.versions.entries()) {
      const vw = `${where} versions[${j}] ${v?.version ?? '?'}`;
      if (!isPlainObject(v)) {
        fail(vw, '不是对象');
        continue;
      }
      if (!isValidSemver(v.version)) fail(vw, 'version 不是合法 SemVer');
      else if (seenVersions.has(v.version)) fail(vw, 'version 重复');
      else seenVersions.add(v.version);
      if (!Number.isInteger(v.publishTimestamp) || v.publishTimestamp < 0) {
        fail(vw, 'publishTimestamp 必须是非负整数（Unix 秒）');
      }
      if (v.engines !== undefined) {
        if (!isPlainObject(v.engines)) fail(vw, 'engines 必须是对象');
        else if (v.engines.dsh !== undefined && (typeof v.engines.dsh !== 'string' || !v.engines.dsh.trim())) {
          fail(vw, 'engines.dsh 必须是非空字符串');
        }
      }
      if (!isPlainObject(v.source)) {
        fail(vw, 'source 必须是对象');
        continue;
      }
      if (v.source.type === 'npm') {
        if (v.source.registry !== undefined && !isHttpUrl(v.source.registry, { noFragment: true })) {
          fail(vw, 'source.registry 不是合法 URL');
        }
      } else if (v.source.type === 'git') {
        if (!isHttpUrl(v.source.url, { httpsOnly: true, noFragment: true })) fail(vw, 'source.url 必须是 https URL');
        if (!/^[0-9a-f]{40}$/.test(v.source.commit || '')) fail(vw, 'source.commit 必须是 40 位小写十六进制 SHA');
        if (v.source.path !== undefined) {
          if (
            typeof v.source.path !== 'string' ||
            !v.source.path.trim() ||
            v.source.path.startsWith('/') ||
            v.source.path.includes('\\') ||
            v.source.path.split('/').some((seg) => seg === '..' || seg === '.' || seg === '')
          ) {
            fail(vw, 'source.path 必须是不含 . / .. 的相对目录');
          }
        }
      } else {
        fail(vw, `source.type 不支持 → ${v.source.type}`);
      }
    }
  }
  return errors;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
