const CATEGORY_ORDER = ["entertainment", "sports", "economy", "benchmark", "keywordBlog"];

function normalizeCounts(inputCounts) {
  return CATEGORY_ORDER.reduce((accumulator, category) => {
    const value = Number(inputCounts?.[category] || 0);
    accumulator[category] = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    return accumulator;
  }, {});
}

function buildGroupedCategories(counts) {
  const queue = [];

  for (const category of CATEGORY_ORDER) {
    const count = Number(counts?.[category] || 0);
    for (let i = 0; i < count; i += 1) {
      queue.push(category);
    }
  }

  return queue;
}

function buildQueue({ categoryCounts, accountLabels }) {
  const counts = normalizeCounts(categoryCounts);
  const categories = buildGroupedCategories(counts);
  const accountPool = (accountLabels || []).filter(Boolean);

  return categories.map((category, index) => {
    return {
      id: `job-${index + 1}`,
      index,
      category,
      publishMode: "immediate",
      accountLabel: accountPool.length ? accountPool[index % accountPool.length] : null
    };
  });
}

module.exports = {
  CATEGORY_ORDER,
  buildQueue
};
