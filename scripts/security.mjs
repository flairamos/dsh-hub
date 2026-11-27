/**
 * 安全阶段：只做静态检查，不执行仓库里的任何代码。
 *
 * 说清楚边界：这是「初步筛查」，不是代码审计。能挡掉明显的坑（安装脚本偷偷下载
 * 二进制、混淆代码、把环境变量外发、硬编码令牌），挡不住精心伪装的恶意插件。
 *
 * 一个关键设计：判断「扫描覆盖度」。压缩/构建产物（单行几 MB 的 bundle）用正则
 * 扫只会产生一堆误报，所以对这类文件只查强特征（混淆、远程二进制下载），并明确
 * 标注「只能看构建产物，没法逐行核查源码」，而不是假装扫过。
 */

import { SECURITY } from './config.mjs';

const LEVEL_ORDER = { clean: 0, review: 1, risky: 2 };
/** 单条发现的风险权重 → 整体等级。low 只记录，不升级等级。 */
const WEIGHT_TO_LEVEL = { low: 'clean', medium: 'review', high: 'risky' };

/** 构建产物只查这两个强特征，其余正则在这类文件上全是误报。 */
const ARTIFACT_RULES = new Set(['obfuscator', 'remote-download']);

/**
 * 判断一个文件是不是「读不出源码」的构建产物。
 * 手写代码几乎不会有单行 2 万字符；打包产物往往几行巨长行，或者整份文件就一行。
 */
const ARTIFACT_LONGEST_CHARS = 20000;
const ARTIFACT_ONE_LINE_CHARS = 50000;

function isArtifact(text) {
  if (text.length < ARTIFACT_ONE_LINE_CHARS) return false;
  const lines = text.split(/\r?\n/);
  return lines.some((l) => l.length >= ARTIFACT_LONGEST_CHARS);
}

function add(findings, item) {
  findings.push({ weight: 'low', ...item });
}

/** 检查 package.json 的安装期脚本：这些会在 npm install / DSH 安装时直接执行。 */
function scanScripts(pkgScripts, findings) {
  if (!pkgScripts || typeof pkgScripts !== 'object') return;
  for (const hook of SECURITY.installHooks) {
    const cmd = pkgScripts[hook];
    if (typeof cmd !== 'string' || !cmd.trim()) continue;
    const downloads = /(curl|wget|Invoke-WebRequest|chmod \+x|\.sh\b|\.ps1\b|node\s+-e)/i.test(cmd);
    // 复合命令按段判断：每段都只是构建，才算正常
    const segments = cmd
      .split(/&&|\|\||;/)
      .map((s) => s.trim())
      .filter(Boolean);
    const benign = segments.length > 0 && segments.every((s) => SECURITY.benignInstall.test(s));
    add(findings, {
      id: `install-hook:${hook}`,
      weight: downloads ? 'high' : benign ? 'low' : 'medium',
      note: downloads
        ? `安装脚本 ${hook} 里下载/执行远程内容：${cmd.slice(0, 120)}`
        : benign
          ? `安装脚本 ${hook} 只是构建产物（正常）：${cmd.slice(0, 100)}`
          : `声明了安装脚本 ${hook}，安装时会执行命令：${cmd.slice(0, 120)}`,
    });
  }
}

/** 检查依赖里奇怪的来源。 */
function scanDependencySources(verified, findings) {
  const deps = verified.dependencies && typeof verified.dependencies === 'object' ? verified.dependencies : {};
  for (const [name, spec] of Object.entries(deps)) {
    const v = String(spec);
    if (/^(git\+|git:|https?:\/\/|file:)/.test(v)) {
      add(findings, {
        id: 'dep-nonregistry',
        weight: 'medium',
        note: `依赖 ${name} 不走 npm 注册表（${v.slice(0, 80)}），装的时候会拉任意远端代码`,
      });
    }
  }
}

/** 同一行里同时出现环境变量和网络请求 → 可能外发。逐行判断，避免跨语句误报。 */
const ENV_RE = /process\.env|os\.environ/;
const NET_RE = /fetch\s*\(|axios|https?\.request|requests\.post|\.post\s*\(|XMLHttpRequest/;
const LINE_LIMIT = 2000;

/**
 * 扫描入口代码文本。
 * 返回 coverage：'source' 表示入口是可读源码，'artifact' 表示入口是构建产物，
 * 'none' 表示根本没取到文件。
 */
function scanCode(files, findings) {
  const scanned = files.filter((f) => typeof f.text === 'string' && f.text.length > 0);
  if (scanned.length === 0) return 'none';

  // fetchScannable 把入口排在第一个
  const entryIsArtifact = isArtifact(scanned[0].text);
  let sawSource = false;
  const seen = new Set();

  for (const file of scanned) {
    const lines = file.text.split(/\r?\n/);
    const longest = lines.reduce((m, l) => Math.max(m, l.length), 0);
    const artifact = isArtifact(file.text);

    if (artifact) {
      add(findings, {
        id: 'artifact-entry',
        weight: 'low',
        note: `${file.path} 是构建产物（单行最长 ${longest} 字符），只能查强特征，没法逐行核查`,
      });
    } else {
      sawSource = true;
    }

    for (const rule of SECURITY.codePatterns) {
      if (rule.id === 'exfil') continue; // 单独逐行判断
      if (artifact && !ARTIFACT_RULES.has(rule.id)) continue;
      if (seen.has(rule.id)) continue;
      if (rule.re.test(file.text)) {
        seen.add(rule.id);
        add(findings, {
          id: rule.id,
          weight: rule.weight,
          note: `${rule.note}（${file.path}）`,
        });
      }
    }

    if (!artifact) {
      for (const line of lines) {
        if (line.length === 0 || line.length > LINE_LIMIT) continue;
        if (ENV_RE.test(line) && NET_RE.test(line)) {
          if (!seen.has('exfil')) {
            seen.add('exfil');
            add(findings, {
              id: 'exfil',
              weight: 'high',
              note: `同一行里读取环境变量并发出网络请求，可能把凭据外发（${file.path}）`,
            });
          }
          break;
        }
      }
    }
  }

  return entryIsArtifact ? 'artifact' : sawSource ? 'source' : 'none';
}

/**
 * @param candidate  搜索元数据
 * @param verified   兼容校验结果（含 packageJsonText / scripts / dependencies）
 * @param codeFiles  扫描用的代码文件 [{path, text}]
 */
export function scan(candidate, verified, codeFiles = []) {
  const findings = [];

  scanScripts(verified.scripts, findings);
  scanDependencySources(verified, findings);
  const coverage = scanCode(codeFiles, findings);

  // package.json 文本里也可能藏着远程二进制（这里只查强特征）
  if (typeof verified.packageJsonText === 'string') {
    for (const rule of SECURITY.codePatterns) {
      if (!ARTIFACT_RULES.has(rule.id) && rule.id !== 'hardcoded-secret') continue;
      if (rule.re.test(verified.packageJsonText)) {
        add(findings, { id: rule.id, weight: rule.weight, note: `${rule.note}（package.json）` });
      }
    }
  }

  if (!verified.license) {
    add(findings, { id: 'no-license', weight: 'low', note: '仓库没有声明开源许可证，使用和再分发有法律风险' });
  }
  if (candidate.archived) {
    add(findings, { id: 'archived', weight: 'medium', note: '仓库已归档，不会再收到修复' });
  }
  if (candidate.fork) {
    add(findings, { id: 'fork', weight: 'low', note: '这是 fork，代码可能落后于上游' });
  }

  const level = findings.reduce((worst, f) => {
    const mapped = WEIGHT_TO_LEVEL[f.weight] || 'clean';
    return LEVEL_ORDER[mapped] > LEVEL_ORDER[worst] ? mapped : worst;
  }, 'clean');

  // 去重（同一 id 只留第一条）
  const seen = new Set();
  const unique = findings.filter((f) => (seen.has(f.id) ? false : (seen.add(f.id), true)));

  const noteByLevel = {
    clean: '静态扫描未发现中高风险项',
    review: '静态扫描发现需要人工确认的地方',
    risky: '静态扫描发现高风险项，不建议直接安装',
  };
  const noteByCoverage = {
    source: '，并已阅读入口源码',
    artifact: '，但入口是构建产物，无法逐行核查',
    none: '，但没取到入口文件，实际未扫描',
  };

  return {
    level,
    coverage,
    findings: unique,
    scannedFiles: codeFiles.map((f) => f.path),
    note: noteByLevel[level] + noteByCoverage[coverage] + '；这不等于代码审计',
  };
}
