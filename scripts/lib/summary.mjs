/** 重新汇总 stats 与分类计数，供构建和清理脚本共用。 */

export function summarize(records, categories) {
  const categoryCounts = categories.map((c) => ({
    ...c,
    count: records.filter((r) => r.category === c.id).length,
  }));
  const stats = {
    total: records.length,
    installable: records.filter((r) => r.kind === 'bundle').length,
    needsManual: records.filter((r) => r.kind !== 'bundle').length,
    clean: records.filter((r) => r.security?.level === 'clean').length,
    review: records.filter((r) => r.security?.level === 'review').length,
    risky: records.filter((r) => r.security?.level === 'risky').length,
    topLanguages: Object.entries(
      records.reduce((m, r) => ((m[r.language] = (m[r.language] || 0) + 1), m), {}),
    )
      .filter(([k]) => k)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([name, count]) => ({ name, count })),
  };
  return { stats, categories: categoryCounts };
}
