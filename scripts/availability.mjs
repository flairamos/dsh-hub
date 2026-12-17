/**
 * 仓库可用性检查：区分「明确没了」和「临时失败」。
 *
 * 有 GITHUB_TOKEN 时优先问 GitHub REST API（顺带拿到 archived/private/改名）；
 * 没有 token 时退回对 github.com 仓库页面做 HEAD，避免未认证 API 60 次/小时限额。
 * 只有明确的 404/410/451 才算 gone；限流、超时、5xx 一律算 transient。
 */

import { sleep } from './lib/http.mjs';

const UA = 'dsh-hub/1.0 (+https://github.com/flairamos/dsh-hub)';
export const TRANSIENT_GRACE_DAYS = 7;
export const TRANSIENT_GRACE_MS = TRANSIENT_GRACE_DAYS * 86_400_000;

const token = () => process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
/** 一旦 API 明确限流或 token 失效，本次运行后续改用页面 HEAD，避免每次都白打两次 API。 */
let apiUnavailable = false;

async function requestWithTimeout(url, opts, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function headCheck(fullName) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await requestWithTimeout(
        `https://github.com/${fullName}`,
        {
          method: 'HEAD',
          redirect: 'follow',
          headers: { 'User-Agent': UA },
        },
        15000,
      );
      if (res.status === 200) return { status: 'ok', source: 'head' };
      if ([404, 410, 451].includes(res.status)) {
        return { status: 'gone', reason: `GitHub HTTP ${res.status}`, source: 'head' };
      }
      if (attempt === 0 && (res.status === 429 || res.status >= 500)) {
        await sleep(1200);
        continue;
      }
      return { status: 'transient', reason: `GitHub HTTP ${res.status}`, source: 'head' };
    } catch (err) {
      if (attempt === 0) {
        await sleep(700);
        continue;
      }
      return { status: 'transient', reason: String(err?.message || err), source: 'head' };
    }
  }
  return { status: 'transient', reason: 'HEAD retries exhausted', source: 'head' };
}

async function apiCheck(fullName) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await requestWithTimeout(
        `https://api.github.com/repos/${fullName}`,
        {
          headers: {
            'User-Agent': UA,
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${token()}`,
          },
        },
        15000,
      );
      if (res.status === 200) {
        const data = await res.json();
        return {
          status: 'ok',
          source: 'api',
          archived: Boolean(data.archived),
          private: Boolean(data.private),
          fullName: data.full_name || fullName,
        };
      }
      if ([404, 410, 451].includes(res.status)) {
        return { status: 'gone', reason: `GitHub API HTTP ${res.status}`, source: 'api' };
      }
      if (res.status === 401) {
        // token 失效时不阻塞：后续直接用公开页面 HEAD
        apiUnavailable = true;
        return headCheck(fullName);
      }
      if (attempt === 0 && (res.status === 403 || res.status === 429 || res.status >= 500)) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 5000) : 1200;
        await sleep(waitMs);
        continue;
      }
      if (res.status === 403 || res.status === 429) apiUnavailable = true;
      return headCheck(fullName);
    } catch {
      if (attempt === 0) {
        await sleep(700);
        continue;
      }
      return headCheck(fullName);
    }
  }
  return { status: 'transient', reason: 'API retries exhausted', source: 'api' };
}

export async function checkGitHubRepo(fullName) {
  if (typeof fullName !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(fullName)) {
    return { status: 'gone', reason: '非法仓库名' };
  }
  if (token() && !apiUnavailable) {
    const result = await apiCheck(fullName);
    if (result.status === 'gone') return result;
    if (result.status === 'ok' && result.private) {
      return { status: 'gone', reason: '仓库已变为私有', source: result.source };
    }
    return result;
  }
  const result = await headCheck(fullName);
  if (result.status === 'ok') return { status: 'ok', source: 'head' };
  return result;
}
