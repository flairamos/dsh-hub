/** 评分：热度 + 新鲜度 + 校验完整度 − 风险惩罚。用于默认排序和「推荐」榜单。 */

import { SCORE } from './config.mjs';

const DAY = 86_400_000;

function starScore(stars) {
  const { cap, weight } = SCORE.stars;
  if (!stars || stars <= 0) return 0;
  return Math.min(1, Math.log10(1 + stars) / Math.log10(1 + cap)) * weight;
}

function freshnessScore(pushedAt, now = Date.now()) {
  if (!pushedAt) return 0;
  const age = (now - new Date(pushedAt).getTime()) / DAY;
  if (!Number.isFinite(age) || age < 0) return SCORE.freshness.weight;
  const half = SCORE.freshness.halfLifeDays;
  return Math.pow(0.5, age / half) * SCORE.freshness.weight;
}

function riskPenalty(level) {
  return SCORE.riskPenalty[level] ?? 0;
}

export function computeScore(record, now = Date.now()) {
  let score = 0;
  score += starScore(record.stars);
  score += freshnessScore(record.pushed_at, now);
  if (record.kind === 'bundle') score += SCORE.verifiedBundle;
  if (record.license) score += SCORE.hasLicense;
  if ((record.topics ?? []).length >= 3) score += SCORE.hasTags;
  score -= riskPenalty(record.security?.level);
  return Math.max(0, Math.round(score));
}

/** 是否算「最近更新」：30 天内推过代码。 */
export function isFresh(pushedAt, now = Date.now()) {
  if (!pushedAt) return false;
  return now - new Date(pushedAt).getTime() < 30 * DAY;
}
