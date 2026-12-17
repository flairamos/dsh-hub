/**
 * 兼容阶段：判断一个仓库是不是「能在 DSH 上直接装」的 bundle。
 *
 * DSH 的 bundle 契约（见 dsh-doc / host-plugin）：
 *   package.json 必须声明  dsh.bundle.patch  →  指向一个 cordis.patch.yml
 *   patch 里用  - insert:  - {id, name, config}  往 profile 插入插件行
 *   Host 插件 index.js 导出 apply(ctx, config) 或一个 service class
 *   UI 插件额外声明 dsh.client
 *
 * 策略：先用 jsDelivr 的文件树（1 次请求）看这个仓库到底有没有 package.json /
 * cordis.patch.yml，绝大多数「只打了 topic 的市场/桌面壳」在第一步就被否掉，
 * 不再浪费请求。本模块只读文件、不执行任何代码。
 */

import { KIND } from './config.mjs';
import { getJson, getRepoFile } from './lib/http.mjs';

/** 从 cordis.patch.yml 里提取装配信息（不引 YAML 依赖，按行保守解析）。 */
export function parsePatch(text) {
  if (!text) return { entries: 0, ids: [], names: [], hasInsert: false };
  const ids = [];
  const names = [];
  let hasInsert = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*-\s*insert\s*:/.test(line)) hasInsert = true;
    const id = line.match(/^\s*-\s*id:\s*['"]?([\w@/.-]+)['"]?\s*$/);
    if (id) ids.push(id[1]);
    const name = line.match(/^\s*name:\s*['"]?(@?[\w@/.-]+)['"]?\s*$/);
    if (name) names.push(name[1]);
  }
  return { entries: ids.length, ids, names, hasInsert };
}

/** 从 package.json 的 exports 里找出 Host 入口。 */
export function findEntry(pkg) {
  const exp = pkg.exports;
  if (typeof exp === 'string') return exp;
  if (exp && typeof exp === 'object') {
    const dot = exp['.'];
    if (typeof dot === 'string') return dot;
    if (dot && typeof dot === 'object') return dot.import || dot.default || dot.require || null;
  }
  return typeof pkg.main === 'string' ? pkg.main : null;
}

/** dsh.compatibility.dshReleases 里挑一个最高且标记为 compatible 的版本。 */
export function pickCompatibility(pkg) {
  const rel = pkg?.dsh?.compatibility?.dshReleases;
  if (!rel || typeof rel !== 'object') return null;
  const ok = Object.entries(rel).filter(([, v]) => String(v).toLowerCase() === 'compatible');
  if (ok.length === 0) return null;
  const cmp = (a, b) => {
    const pa = String(a).split(/[.-]/);
    const pb = String(b).split(/[.-]/);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const x = pa[i] ?? '0';
      const y = pb[i] ?? '0';
      const nx = Number(x);
      const ny = Number(y);
      if (Number.isFinite(nx) && Number.isFinite(ny)) {
        if (nx !== ny) return nx - ny;
      } else if (x !== y) {
        return x.localeCompare(y);
      }
    }
    return 0;
  };
  ok.sort((a, b) => cmp(a[0], b[0]));
  return { version: ok[ok.length - 1][0], count: ok.length };
}

/** 列仓库文件树（jsDelivr）。超过 50MB 的仓库会 403，返回 null。 */
export async function listTree(repo, branch) {
  const url = `https://data.jsdelivr.com/v1/packages/gh/${repo}@${branch}?structure=flat`;
  try {
    const data = await getJson(url, { timeout: 25000, retries: 1 });
    if (!data || !Array.isArray(data.files)) return null;
    return data.files.map((f) => String(f.name).replace(/^\//, ''));
  } catch {
    return null;
  }
}

function isPatch(p) {
  return /(^|\/)cordis\.patch\.yml$/.test(p);
}

/** 从一棵文件树里挑出「目录里有 package.json」的候选包目录。 */
function packageDirs(tree) {
  const dirs = [];
  for (const p of tree) {
    if (!/(^|\/)package\.json$/.test(p)) continue;
    const dir = p.replace(/\/?package\.json$/, '');
    const depth = dir === '' ? 0 : dir.split('/').length;
    if (depth > 2) continue; // 太深的不是插件主包
    dirs.push(dir);
  }
  // 根目录优先，其次深度浅的
  return dirs.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
}

function baseResult(candidate) {
  return {
    kind: KIND.NOT_PLUGIN,
    reasons: [],
    packageName: null,
    packageVersion: null,
    license: candidate.license,
    entry: null,
    patch: null,
    patchEntries: 0,
    patchIds: [],
    hasClient: false,
    compatibility: null,
    packageDir: null,
    enginesDsh: null,
    private: false,
    hasDshBundle: false,
    tree: null,
    scripts: null,
    dependencies: null,
    packageJsonText: null,
  };
}

function applyPkg(result, pkg, text, dir) {
  result.packageName = pkg.name ?? null;
  result.packageVersion = pkg.version ?? null;
  result.license = pkg.license ?? result.license;
  result.entry = findEntry(pkg);
  result.hasClient = Boolean(pkg.dsh?.client);
  result.hasDshBundle = Boolean(pkg.dsh?.bundle);
  result.enginesDsh = typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.trim() ? pkg.engines.dsh.trim() : null;
  result.private = pkg.private === true;
  result.compatibility = pickCompatibility(pkg);
  result.packageJsonText = text;
  result.scripts = pkg.scripts ?? null;
  result.dependencies = { ...(pkg.dependencies ?? {}), ...(pkg.peerDependencies ?? {}) };
  result.packageDir = dir || '.';
}

/**
 * 校验单个仓库。永远返回结果对象，不抛异常。
 */
export async function verify(candidate, { tree: preloaded = null } = {}) {
  const repo = candidate.full_name;
  const branch = candidate.default_branch || 'main';
  const result = baseResult(candidate);

  // 1. 一次请求拿到整棵树
  const tree = preloaded ?? (await listTree(repo, branch));
  result.tree = tree;

  /** 取某个目录下的 package.json 并解析 */
  async function readPkg(dir) {
    const file = dir ? `${dir}/package.json` : 'package.json';
    const got = await getRepoFile(repo, branch, file);
    if (!got) return null;
    try {
      return { pkg: JSON.parse(got.text), text: got.text };
    } catch {
      result.reasons.push(`${file} 无法解析为 JSON`);
      return null;
    }
  }

  /** 校验一个包的 dsh.bundle.patch 是否真实存在 */
  async function resolvePatch(pkg, dir) {
    const declared = pkg?.dsh?.bundle?.patch;
    if (typeof declared !== 'string' || !declared) return null;
    const clean = declared.replace(/^\.\//, '');
    const full = dir ? `${dir}/${clean}` : clean;
    // 树里有就直接信，树拿不到才去取文件
    const existsInTree = tree ? tree.includes(full) : null;
    if (existsInTree === false) {
      return { path: full, ok: false, missing: true };
    }
    const got = await getRepoFile(repo, branch, full);
    if (!got) return { path: full, ok: false, missing: true };
    const parsed = parsePatch(got.text);
    return { path: full, ok: true, text: got.text, parsed };
  }

  // 2. 没有任何树信息 → 退回逐个探测（大仓库 / jsDelivr 未收录）
  if (!tree) {
    const root = await readPkg('');
    if (root) {
      applyPkg(result, root.pkg, root.text, '');
      const patch = await resolvePatch(root.pkg, '');
      if (patch?.ok) {
        result.kind = KIND.BUNDLE;
        result.patch = { path: patch.path, ok: true };
        result.patchEntries = patch.parsed.entries || patch.parsed.names.length;
        result.patchIds = patch.parsed.ids;
        result.patchText = patch.text;
        result.reasons.push(`package.json 声明 dsh.bundle.patch = ${patch.path}`);
        return result;
      }
      result.reasons.push(
        patch?.missing ? `dsh.bundle.patch 指向 ${patch.path}，但文件不存在` : 'package.json 没有声明 dsh.bundle.patch',
      );
    } else {
      result.reasons.push('取不到根目录 package.json');
    }
    const rootPatch = await getRepoFile(repo, branch, 'cordis.patch.yml');
    if (rootPatch) {
      const parsed = parsePatch(rootPatch.text);
      result.kind = KIND.BUNDLE_LITE;
      result.patch = { path: 'cordis.patch.yml', ok: true };
      result.patchEntries = parsed.entries || parsed.names.length;
      result.patchIds = parsed.ids;
      result.reasons = ['根目录有 cordis.patch.yml，但 package.json 未声明 dsh.bundle.patch'];
    }
    return result;
  }

  // 3. 树里根本没有 cordis.patch.yml → 不可能是 DSH bundle，直接否掉
  const patches = tree.filter(isPatch);
  if (patches.length === 0) {
    result.reasons.push('仓库里没有 cordis.patch.yml，不符合 DSH bundle 结构');
    return result;
  }

  // 4. 根目录 package.json 优先
  const dirs = packageDirs(tree);
  const rootPkgDir = dirs.find((d) => d === '');
  if (rootPkgDir !== undefined) {
    const root = await readPkg('');
    if (root) {
      applyPkg(result, root.pkg, root.text, '');
      const patch = await resolvePatch(root.pkg, '');
      if (patch?.ok) {
        result.kind = KIND.BUNDLE;
        result.patch = { path: patch.path, ok: true };
        result.patchEntries = patch.parsed.entries || patch.parsed.names.length;
        result.patchIds = patch.parsed.ids;
        result.patchText = patch.text;
        result.reasons = [`package.json 声明 dsh.bundle.patch = ${patch.path}`];
        return result;
      }
      result.reasons.push(
        patch?.missing ? `dsh.bundle.patch 指向 ${patch.path}，但文件不存在` : 'package.json 没有声明 dsh.bundle.patch',
      );
    }
  } else {
    result.reasons.push('根目录没有 package.json');
  }

  // 5. 根目录有 patch 但没有 dsh 字段 → 可手动装配
  if (patches.includes('cordis.patch.yml')) {
    const got = await getRepoFile(repo, branch, 'cordis.patch.yml');
    if (got) {
      const parsed = parsePatch(got.text);
      result.kind = KIND.BUNDLE_LITE;
      result.patch = { path: 'cordis.patch.yml', ok: true };
      result.patchEntries = parsed.entries || parsed.names.length;
      result.patchIds = parsed.ids;
      result.patchText = got.text;
      result.reasons = ['根目录有 cordis.patch.yml，但 package.json 未声明 dsh.bundle.patch'];
      return result;
    }
  }

  // 6. monorepo：找同时含 package.json + cordis.patch.yml 的子目录
  const patchDirs = patches.filter((p) => p.includes('/')).map((p) => p.replace(/\/?cordis\.patch\.yml$/, ''));
  for (const dir of patchDirs.slice(0, 4)) {
    if (!dirs.includes(dir)) continue;
    const sub = await readPkg(dir);
    if (!sub) continue;
    const patch = await resolvePatch(sub.pkg, dir);
    if (patch?.ok) {
      applyPkg(result, sub.pkg, sub.text, dir);
      result.kind = KIND.ADJACENT;
      result.patch = { path: patch.path, ok: true };
      result.patchEntries = patch.parsed.entries || patch.parsed.names.length;
      result.patchIds = patch.parsed.ids;
      result.patchText = patch.text;
      result.reasons = [`monorepo 子包 ${dir} 是 DSH bundle（根目录不是）`];
      return result;
    }
  }

  if (result.reasons.length === 0) result.reasons.push('没有找到可用的 DSH bundle 结构');
  return result;
}

/**
 * 取一段代码文本用于安全扫描：入口文件 + client 入口。
 *
 * 很多插件把 lib/、dist/ 设为构建输出且不进仓库，入口文件在源码仓库里根本不存在。
 * 这种情况下退回到读 src/ 下的源码——README 里说的「看代码」就是看这些。
 */
export async function fetchScannable(candidate, verified) {
  const repo = candidate.full_name;
  const branch = candidate.default_branch || 'main';
  const dir = verified.packageDir && verified.packageDir !== '.' ? `${verified.packageDir}/` : '';
  const tree = verified.tree;

  const wanted = [];
  const push = (p) => {
    if (p && !wanted.includes(p)) wanted.push(p);
  };

  if (verified.entry) push(`${dir}${String(verified.entry).replace(/^\.\//, '')}`);
  push(`${dir}index.js`);

  if (tree) {
    for (const p of tree) {
      if (!p.startsWith(dir)) continue;
      const rest = p.slice(dir.length);
      if (/^(client|lib\/client|src\/client|dist\/client)\.(js|mjs|cjs)$/.test(rest)) push(p);
    }
  } else {
    for (const g of ['client.js', 'lib/client.js', 'dist/client.js', 'src/client.js']) push(`${dir}${g}`);
  }

  const out = [];
  for (const p of wanted.slice(0, 5)) {
    const got = await getRepoFile(repo, branch, p);
    if (got) out.push({ path: p, text: got.text });
  }

  // 入口全都不存在（只发构建产物）→ 读源码
  if (out.length === 0 && tree) {
    const sources = tree
      .filter((p) => p.startsWith(dir))
      .map((p) => p.slice(dir.length))
      .filter((p) => /\.(ts|tsx|js|mjs|cjs)$/.test(p))
      .filter((p) => !/\.d\.ts$/.test(p))
      .filter((p) => !/\.(test|spec)\./.test(p))
      .filter((p) => !/^(node_modules|vendor)\//.test(p))
      .sort((a, b) => {
        const score = (p) => (p.startsWith('src/') ? 0 : 1) * 100 + p.split('/').length;
        return score(a) - score(b) || a.localeCompare(b);
      })
      .slice(0, 3);

    for (const p of sources) {
      const got = await getRepoFile(repo, branch, `${dir}${p}`);
      if (got && got.text.length <= 600_000) out.push({ path: `${dir}${p}`, text: got.text });
    }
  }

  return out;
}

/** 探测仓库 README，作为 GitHub about 为空时的描述兜底。 */
export async function fetchReadmeFirstLine(candidate) {
  const repo = candidate.full_name;
  const branch = candidate.default_branch || 'main';
  for (const name of ['README.md', 'readme.md', 'README.MD', 'README.zh-CN.md', 'Readme.md']) {
    const got = await getRepoFile(repo, branch, name);
    if (!got) continue;
    for (const raw of got.text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      if (/^#+\s/.test(line)) continue;
      if (/^[![]/.test(line)) continue;
      if (/^```/.test(line)) break;
      if (/^[-=]{3,}$/.test(line)) continue;
      const plain = line.replace(/[*_`>#]/g, '').trim();
      if (plain.length >= 8) return plain.slice(0, 200);
    }
  }
  return null;
}
