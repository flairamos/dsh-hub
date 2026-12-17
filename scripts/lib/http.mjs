/**
 * 极简 HTTP 工具：带超时、重试、并发闸门，零依赖（Node 20+ fetch）。
 *
 * 重要：本机 Node 的 fetch 访问 raw.githubusercontent.com 会 ENOENT，
 * 但 cdn.jsdelivr.net 正常。所以取文件优先走 jsDelivr，再退回 GitHub raw。
 * 在 GitHub Actions 里两条链路都通，顺序不影响结果。
 */

const UA = 'dsh-hub/1.0 (+https://github.com/flairamos/dsh-hub)';

/** 简单并发闸门：同时最多 n 个请求。 */
export function limiter(n) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= n || queue.length === 0) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn()
      .then(resolve, reject)
      .finally(() => {
        active--;
        next();
      });
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      next();
    });
}

export async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export class HttpError extends Error {
  constructor(status, url, body) {
    super(`HTTP ${status} ${url}`);
    this.status = status;
    this.url = url;
    this.body = body;
  }
}

/**
 * 取文本。404 返回 null（文件不存在是常态，不该当异常）。
 * 其它 4xx 直接放弃，5xx/网络错误重试。
 */
export async function getText(url, { timeout = 20000, retries = 2, headers = {} } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeout);
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, ...headers },
        signal: ac.signal,
        redirect: 'follow',
      });
      if (res.status === 404) return null;
      if (res.status === 429 || res.status >= 500) {
        if (attempt === retries) throw new HttpError(res.status, url);
        await sleep(1200 * (attempt + 1));
        continue;
      }
      if (!res.ok) throw new HttpError(res.status, url);
      return await res.text();
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (attempt === retries) throw new Error(`${(err && err.message) || err} :: ${url}`);
      await sleep(600 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

export async function getJson(url, opts) {
  const txt = await getText(url, opts);
  if (txt === null) return null;
  try {
    return JSON.parse(txt);
  } catch {
    return null;
  }
}

/** raw.githubusercontent.com 是否可用。本机 Node 有时解析不了这个域名，探一次记住。 */
let rawProbe = null;

async function rawAvailable() {
  if (rawProbe !== null) return rawProbe;
  try {
    const txt = await getText('https://raw.githubusercontent.com/nodejs/node/main/package.json', {
      timeout: 8000,
      retries: 0,
    });
    rawProbe = txt !== null;
  } catch {
    rawProbe = false;
  }
  return rawProbe;
}

/** 用 GitHub Contents API 兜底读文件（仅在配置了 GITHUB_TOKEN 时），解决 jsDelivr 缓存滞后和 raw 不可用。 */
async function githubContentsFile(repo, ref, safePath) {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
  if (!token) return null;
  try {
    const data = await getJson(
      `https://api.github.com/repos/${repo}/contents/${safePath}?ref=${encodeURIComponent(ref)}`,
      {
        timeout: 15000,
        retries: 1,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
        },
      },
    );
    if (!data || Array.isArray(data) || data.type !== 'file' || typeof data.content !== 'string') return null;
    // GitHub Contents API 的 content 是带换行的 base64
    const text = Buffer.from(data.content, 'base64').toString('utf8');
    return { text, via: 'api' };
  } catch {
    return null;
  }
}

/**
 * 取仓库里的一个文件，返回 { text, via } 或 null。
 *
 * jsDelivr 优先：它是 GitHub 的镜像，返回 404 就说明文件确实不存在，不必再问 raw。
 * 只有 jsDelivr 出错（限流/超大文件）时才退回 raw；两者都失败且配置了 token 时用 GitHub API 兜底。
 */
export async function getRepoFile(repo, branch, path) {
  const safe = path.split('/').map(encodeURIComponent).join('/');

  try {
    const text = await getText(`https://cdn.jsdelivr.net/gh/${repo}@${branch}/${safe}`, {
      timeout: 15000,
      retries: 1,
    });
    if (text !== null) return { text, via: 'jsdelivr' };
    // 404：文件不存在。只有 raw 可用时再多问一次，防止 jsDelivr 缓存滞后误判新仓库。
    if (!(await rawAvailable())) return await githubContentsFile(repo, branch, safe);
  } catch {
    // jsDelivr 出错，继续尝试 raw
  }

  if (await rawAvailable()) {
    try {
      const text = await getText(`https://raw.githubusercontent.com/${repo}/${branch}/${safe}`, {
        timeout: 15000,
        retries: 1,
      });
      if (text !== null) return { text, via: 'raw' };
    } catch {
      // raw 也不通，继续用 API 兜底
    }
  }
  return await githubContentsFile(repo, branch, safe);
}
