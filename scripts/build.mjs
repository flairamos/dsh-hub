/**
 * 主流程：发现 → 校验 → 安全扫描 → 分类打分 → 合并写 data/plugins.json
 *
 * 用法：
 *   node scripts/build.mjs               完整跑一遍
 *   node scripts/build.mjs --from-cache  复用 data/cache/candidates.json（不打搜索 API）
 *   node scripts/build.mjs --limit=20    只处理前 20 个候选（调试用）
 *   node scripts/build.mjs --fresh       不合并旧数据，完全重建
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { discover } from './discover.mjs';
import { verify, fetchScannable, fetchReadmeFirstLine } from './verify.mjs';
import { scan } from './security.mjs';
import { classify, CATEGORIES } from './classifier.mjs';
import { computeScore } from './score.mjs';
import { writeIndex } from './markdown.mjs';
import { ACCEPTED_KINDS, EXCLUDE_PATTERNS, SITE, KIND } from './config.mjs';
import { limiter } from './lib/http.mjs';
import { summarize } from './lib/summary.mjs';
import { checkGitHubRepo, TRANSIENT_GRACE_MS } from './availability.mjs';

const OUT = path.join('data', 'plugins.json');
const CANDIDATES = path.join('data', 'cache', 'candidates.json');
const STALE_DAYS = 45;

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n) => {
  const hit = args.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.split('=')[1] : null;
};

const log = (...a) => console.log(...a);
const limit = opt('limit') ? Number(opt('limit')) : Infinity;

async function loadCandidates() {
  if (flag('from-cache')) {
    if (!existsSync(CANDIDATES)) throw new Error(`${CANDIDATES} 不存在，先跑一次不带 --from-cache 的构建`);
    const list = JSON.parse(await readFile(CANDIDATES, 'utf8'));
    log(`从缓存载入 ${list.length} 个候选`);
    return list;
  }
  const found = await discover({ log });
  await mkdir(path.dirname(CANDIDATES), { recursive: true });
  await writeFile(CANDIDATES, JSON.stringify([...found.values()], null, 2));
  return [...found.values()];
}

function excluded(c) {
  const hay = `${c.full_name} ${c.description || ''}`;
  return EXCLUDE_PATTERNS.some((re) => re.test(hay));
}

/** 组装一条索引记录。 */
async function buildRecord(candidate) {
  const verified = await verify(candidate);
  if (!ACCEPTED_KINDS.includes(verified.kind)) return null;

  const codeFiles = await fetchScannable(candidate, verified);
  const security = scan(candidate, verified, codeFiles);

  let description = (candidate.description || '').trim();
  if (!description) description = (await fetchReadmeFirstLine(candidate)) || '';

  const repoTag = candidate.name;
  const topics = (candidate.topics || []).filter((t) => t && t !== 'dsh-plugin').slice(0, 6);

  const patch = verified.patch;
  const record = {
    id: `github:${candidate.full_name.toLowerCase()}`,
    full_name: candidate.full_name,
    owner: candidate.owner,
    name: candidate.name,
    url: candidate.html_url,
    homepage: candidate.homepage || '',
    description: description.slice(0, 400),
    category: 'other',
    tags: [repoTag, ...topics],
    repoTag,
    topics,
    kind: verified.kind,
    packageName: verified.packageName,
    packageVersion: verified.packageVersion,
    packageDir: verified.packageDir,
    enginesDsh: verified.enginesDsh || null,
    private: Boolean(verified.private),
    hasDshBundle: Boolean(verified.hasDshBundle),
    defaultBranch: candidate.default_branch || null,
    license: verified.license || candidate.license,
    language: candidate.language,
    stars: candidate.stars,
    forks: candidate.forks,
    archived: candidate.archived,
    fork: candidate.fork,
    hasClient: verified.hasClient,
    entry: verified.entry,
    patch: patch ? { path: patch.path, entries: verified.patchEntries, ids: verified.patchIds || [] } : null,
    compatibility: verified.compatibility,
    install:
      verified.kind === KIND.BUNDLE
        ? 'DSH → 插件 → 添加插件 → 填本地目录或仓库地址'
        : '需要手动把 patch 合并进 profile 的 cordis.patch.yml',
    security,
    pushed_at: candidate.pushed_at,
    created_at: candidate.created_at,
  };
  record.category = classify(record);
  record.isNew = false;
  return record;
}

function scoreAll(records) {
  const now = Date.now();
  for (const r of records) {
    r.score = computeScore(r, now);
  }
}

/**
 * 合并上一版数据：
 *  - 本轮重新校验到的 → 用新数据，但保留 firstSeenAt，刷新 lastSeenAt
 *  - 本轮没出现但上次见过且未过期的 → 原样保留（爬虫漏抓不该让插件从索引里消失）
 *  - 超过 STALE_DAYS 没再出现的 → 丢弃
 */
async function mergePrevious(fresh) {
  const nowIso = new Date().toISOString();
  if (flag('fresh') || !existsSync(OUT)) {
    for (const r of fresh) {
      r.firstSeenAt = r.firstSeenAt || nowIso;
      r.lastSeenAt = nowIso;
    }
    return fresh;
  }

  const prev = JSON.parse(await readFile(OUT, 'utf8'));
  const prevMap = new Map((prev.plugins || []).map((r) => [r.id, r]));
  const now = Date.now();

  for (const r of fresh) {
    const old = prevMap.get(r.id);
    r.firstSeenAt = old?.firstSeenAt || nowIso;
    r.lastSeenAt = nowIso;
  }

  const freshIds = new Set(fresh.map((r) => r.id));
  const retainedCandidates = [];
  let dropped = 0;
  for (const old of prev.plugins || []) {
    if (freshIds.has(old.id)) continue;
    const seenAt = new Date(old.lastSeenAt || old.pushed_at || 0).getTime();
    if (now - seenAt > STALE_DAYS * 86_400_000) {
      dropped++;
      continue;
    }
    retainedCandidates.push(old);
  }

  // 对「上一版有、本轮没重新校验到」的记录查一次仓库可用性：
  // 明确 404/私有/删除 → 立即清理；临时失败只保留 7 天；仓库可访问但没被抓到按原 45 天策略保留。
  const checkGate = limiter(8);
  let kept = 0;
  let gone = 0;
  const keptOld = await Promise.all(
    retainedCandidates.map((old) =>
      checkGate(async () => {
        // 调试用的 --limit 构建不触发清理，避免只检查一小部分时误删数据
        if (Number.isFinite(limit)) {
          kept++;
          return old;
        }
        try {
          const avail = await checkGitHubRepo(old.full_name);
          if (avail.status === 'gone') {
            gone++;
            log(`  ! 清理不可访问仓库：${old.full_name}（${avail.reason || avail.status}）`);
            return null;
          }
          if (avail.status === 'transient') {
            const lastSeen = new Date(old.lastSeenAt || old.pushed_at || 0).getTime();
            if (now - lastSeen > TRANSIENT_GRACE_MS) {
              gone++;
              log(`  ! 临时检查失败超过 ${TRANSIENT_GRACE_MS / 86_400_000} 天，清理：${old.full_name}（${avail.reason}）`);
              return null;
            }
          }
          kept++;
          return old;
        } catch {
          // 可用性检查本身异常时不贸然删除
          kept++;
          return old;
        }
      }),
    ),
  );
  const out = fresh.concat(keptOld.filter(Boolean));

  log(
    `合并旧数据：新增 ${fresh.length - fresh.filter((r) => prevMap.has(r.id)).length} 条、保留旧 ${kept} 条、清理不可访问 ${gone} 条、丢弃过旧 ${dropped} 条`,
  );
  return out;
}

async function main() {
  log(`\n=== ${SITE.name} 构建开始 ===`);
  let candidates = await loadCandidates();
  const before = candidates.length;
  candidates = candidates.filter((c) => !excluded(c)).slice(0, limit);
  log(`候选 ${before} 个 → 排除聚合站/市场后 ${candidates.length} 个，开始校验…\n`);

  const gate = limiter(10);
  let done = 0;
  const results = await Promise.all(
    candidates.map((c) =>
      gate(async () => {
        try {
          const rec = await buildRecord(c).catch(() => null);
          done++;
          if (done % 25 === 0) log(`  校验进度 ${done}/${candidates.length}`);
          return rec;
        } catch (err) {
          log(`  ! ${c.full_name}: ${err.message}`);
          return null;
        }
      }),
    ),
  );

  let records = results.filter(Boolean);
  log(`\n通过兼容校验：${records.length} 个`);
  const byKind = records.reduce((m, r) => ((m[r.kind] = (m[r.kind] || 0) + 1), m), {});
  log(`  ${JSON.stringify(byKind)}`);

  records = await mergePrevious(records);
  scoreAll(records);

  // 「NEW」表示「本次才进索引」，不是「仓库很新」。第一次构建时不该全页都标 NEW。
  const hadPrev = !flag('fresh') && existsSync(OUT);
  const nowIso = new Date().toISOString();
  for (const r of records) {
    r.isNew = Boolean(hadPrev && r.firstSeenAt === nowIso);
  }

  records.sort((a, b) => b.score - a.score || b.stars - a.stars);

  const { stats, categories: categoryCounts } = summarize(records, CATEGORIES);

  const data = {
    generatedAt: nowIso,
    site: SITE,
    stats,
    categories: categoryCounts,
    note: '索引只做静态检查与结构校验，不代表代码安全审计；安装前请自行复核。',
    plugins: records,
  };

  await mkdir('data', { recursive: true });
  await writeFile(OUT, JSON.stringify(data, null, 2));
  await writeIndex(data);
  log(`\n写入 ${OUT} 与 docs/INDEX.md：${records.length} 条`);
  log(`  可直装 ${stats.installable} · 需手动 ${stats.needsManual} · clean ${stats.clean} / review ${stats.review} / risky ${stats.risky}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
